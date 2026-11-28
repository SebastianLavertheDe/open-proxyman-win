import { mapLocalResponse } from './map-local'
import { scriptFlow, applyScriptStyle, scriptRequest, readScriptBody } from './script-flow'
import { processLocalResponse } from './local-response'
import { mapRemoteDestination } from '../shared/mapping'
// HTTP/2 support: ALPN-negotiated h2 termination for intercepted TLS
// connections, upstream forwarding through the shared upstream module
// (h2 preferred when the client spoke h2, HTTP/1.1 fallback), streaming
// write-back, and gRPC length-prefixed message capture over h2 streams.
//
// Streams flow through the same pipeline as HttpRelay (rules -> breakpoints
// -> scripts) via the shared RelayEnv, so capture, tools flags and notes stay
// consistent across protocols.
import * as http2 from 'node:http2'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { PassThrough } from 'node:stream'
import type { Http2Server, IncomingHttpHeaders, ServerHttp2Stream } from 'node:http2'
import type { OutgoingHttpHeaders } from 'node:http'
import type { ClientInfo, HeaderEntry, Rules, Transaction, GrpcMessageInfo } from '@shared/protocol'
import { requiresRequestBuffering, captureRequestStream, readRequestForTools, requestToolMatches } from './request-body'
import type { RelayEnv } from './http-relay'
import { appendToolHeaders, delayMapLocal, readMapLocal, makeUpstreamDeps, jitteredBandwidth, isHookRefuse, waitForDrain } from './http-relay'
import { headersToEntries, toBase64 } from './capture'
import { fullUrl, type UrlMatchInput } from './rules'
import { TimingTracker, forwardBuffered, openUpstreamStream, openCaptureBranch, WriteWatermark, writeBackBody, isHopByHop, type UpstreamDeps, type UpstreamRequest } from './upstream'

/** True when the proxy should negotiate h2 with clients (ALPN 'h2'). */
export function shouldServeH2(rules: Rules | null | undefined): boolean {
  return !!rules && rules.h2Enabled === true
}

export interface H2ConnectionMeta {
  clientProcess?: string
  clientInfo?: Promise<ClientInfo | null>
  remoteAddress?: string
}

const requestLifetimes = new WeakMap<ServerHttp2Stream, AbortController>()

function requestSignal(stream: ServerHttp2Stream): AbortSignal {
  let controller = requestLifetimes.get(stream)
  if (!controller) {
    controller = new AbortController()
    requestLifetimes.set(stream, controller)
    const abort = (): void => controller!.abort()
    stream.once('close', abort)
    stream.once('aborted', abort)
    stream.once('error', abort)
    if (stream.destroyed) abort()
  }
  return controller.signal
}

/** Shared per-process upstream deps (rebuilt per request so rule changes apply). */
function deps(env: RelayEnv): UpstreamDeps {
  return makeUpstreamDeps(env)
}

/**
 * Create an http2 server for one already-TLS'd client connection.
 * Hand the decrypted socket to it via `h2Server.emit('connection', tlsSocket)`.
 */
export function createH2ServerForConnection(env: RelayEnv, meta: H2ConnectionMeta): Http2Server {
  // Plain h2 server: the socket handed to it is already TLS-decrypted, so only
  // HTTP/2 bytes ever arrive (allowHTTP1 only exists on createSecureServer).
  const server = http2.createServer()
  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    void handleH2Stream(env, stream, headers, meta).catch(() => {
      try {
        if (!stream.destroyed) stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
      } catch {
        /* ignore */
      }
    })
  })
  server.on('sessionError', () => {
    /* per-session errors: drop silently, client sees stream reset */
  })
  server.on('error', () => {
    /* server-level errors: keep the process alive */
  })
  return server
}

/** Process one HTTP/2 request stream end-to-end (mirrors HttpRelay.handleRequest). */
export async function handleH2Stream(
  env: RelayEnv,
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  meta: H2ConnectionMeta
): Promise<void> {
  const signal = requestSignal(stream)
  let method = String(headers[':method'] ?? 'GET').toUpperCase()
  let urlPath = String(headers[':path'] ?? '/')
  const authority = String(headers[':authority'] ?? headers['host'] ?? '')
  let host = authority
  let port = 443
  if (authority.includes(':')) {
    const [h, p] = authority.split(':')
    host = h
    const parsed = parseInt(p, 10)
    if (!Number.isNaN(parsed) && parsed > 0) port = parsed
  }

  // Merge pseudo-header info into plain headers; drop h2 connection-specific ones.
  const headerEntries: HeaderEntry[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':')) continue
    if (isHopByHop(name)) continue
    if (Array.isArray(value)) for (const v of value) headerEntries.push({ name, value: v })
    else if (value !== undefined) headerEntries.push({ name, value })
  }
  if (authority && !headerEntries.some(h => h.name.toLowerCase() === 'host')) headerEntries.push({ name: 'Host', value: authority })

  // :scheme from the client (https for MITM'd TLS; http only for cleartext/local h2)
  let scheme: 'http' | 'https' = String(headers[':scheme'] ?? 'https') === 'http' ? 'http' : 'https'
  const match: UrlMatchInput = { scheme, method, host, port, path: urlPath }
  const requestContentType = headerEntries.find((h) => h.name.toLowerCase() === 'content-type')?.value
  const contentType = requestContentType
  let url = fullUrl(match)
  const timing = new TimingTracker()

  const t = env.capture.createTransaction({
    scheme,
    contentType,
    client: meta.clientProcess ? { processName: meta.clientProcess } : undefined,
    remoteAddress: meta.remoteAddress,
    request: {
      method,
      path: urlPath,
      scheme,
      host,
      port,
      httpVersion: '2.0',
      headers: headerEntries,
      bodySize: 0
    }
  })
  env.capture.update(t.id,{clientAddress:stream.session?.socket.remoteAddress ?? meta.remoteAddress,clientPort:stream.session?.socket.remotePort})
  void meta.clientInfo?.then((client) => { if (client) env.capture.update(t.id, { client }) }).catch(() => undefined)
  if (env.rules.isHidden(match)) env.capture.setHidden(t.id)
  env.capture.appendNote(t.id, `h2 stream ${stream.id}`)
  signal.addEventListener('abort', () => {
    const current = env.capture.get(t.id)
    if (current && current.state !== 'complete' && current.state !== 'failure') {
      env.capture.update(t.id, { error: 'client stream closed before completion' })
      env.capture.setState(t.id, 'failure')
    }
  }, { once: true })

  // Scripting: onConnect (earliest hook — may retarget the upstream)
  const scriptsEarly = env.scripts
  if (scriptsEarly && scriptsEarly.hasScripts()) {
    const out = await scriptsEarly.runOnConnect({ url, host, port, scheme })
    appendScriptLogs(env, t.id, out.logs, out.errors)
    if (out.ran && (out.host !== host || out.port !== port || out.scheme !== scheme)) {
      host = out.host
      port = out.port
      if (out.scheme === 'http' || out.scheme === 'https') {
        scheme = out.scheme
        match.scheme = scheme
        t.request.scheme = scheme
      }
      match.host = host
      match.port = port
      url = `${scheme}://${host}${port && !(scheme === 'https' && port === 443) && !(scheme === 'http' && port === 80) ? ':' + port : ''}${urlPath}`
      t.request.host = host
      t.request.port = port
      env.capture.appendNote(t.id, `onConnect retarget -> ${host}:${port} (${scheme})`)
      env.capture.update(t.id, {
        request: t.request,
        tools: { ...(env.capture.get(t.id)?.tools ?? { breakpoint: false, scripted: false, blocked: false, repeated: false }), scripted: true }
      })
    }
  }

  // gRPC is bidirectional streaming: the old flow buffered the ENTIRE request
  // body before contacting the upstream, so a client that keeps sending while
  // waiting for the server's first reply deadlocked both sides (the server
  // never saw the request until the client half-closed). Headers alone decide
  // — pipe the request live instead.
  if ((contentType ?? '').toLowerCase().startsWith('application/grpc')) {
    try {
      await handleGrpcBidirectional(env, t, stream, match, url, urlPath, host, port, scheme, headerEntries, timing)
    } catch (err) {
      const message = (err as Error).message ?? 'upstream error'
      env.capture.update(t.id, { error: message })
      env.capture.setState(t.id, 'failure')
      respondH2(stream, 502, [{ name: 'Content-Type', value: 'text/plain' }], Buffer.from(`OpenProxyman: upstream error - ${message}`))
    }
    return
  }

  let requestTools = requestToolMatches(env, match)
  if (!requiresRequestBuffering(env, match, url, method, requestTools)) {
    stream.pause()
    const latency = env.rules.findLatency(host, port)
    if (latency?.latencyMs) await sleep(latency.latencyMs)
    const remote = env.rules.findMapRemote(match)
    const target = remote ? mapRemoteDestination(remote, url) : null
    if (remote) env.capture.update(t.id, { edited: { requestEdited: true, responseEdited: false, mapLocal: false, mapRemote: true } })
    let outHeaders = headerEntries.filter((h) => !isHopByHop(h.name))
    if (env.rules.isNoCache(match)) outHeaders = env.rules.applyNoCache(outHeaders, 'request')
    const body = captureRequestStream(stream, env.capture, t.id)
    signal.addEventListener('abort', () => body.destroy(), { once: true })
    const upstream: UpstreamRequest = {
      method, path: target?.path ?? urlPath, scheme: target?.scheme ?? scheme, preserveHostHeader: remote?.preserveHostHeader,
      host: target?.host ?? host,
      port: target?.port ?? port,
      headers: outHeaders, body, signal, clientHttpVersion: '2.0',
      contentLength: Number(headerEntries.find((h) => h.name.toLowerCase() === 'content-length')?.value) || undefined,
      requestBandwidthBytesPerSec: latency?.requestBandwidthBytesPerSec
    }
    timing.mark('Request Processing')
    stream.resume()
    try {
      if (!env.rules.needsResponseBodyBuffering(match) && !env.breakpoint?.matchResponse(url, method) && !env.scripts?.hasResponseScripts()) {
        await streamResponse(env, t, stream, deps(env), upstream, url, env.rules.hasHeaderOnlyResponseRewrite(match), latency, timing, contentType)
      } else {
        await bufferedResponse(env, t, stream, deps(env), upstream, url, method, env.scripts, latency, timing, contentType)
      }
    } catch (error) {
      body.destroy()
      env.capture.update(t.id, { error: (error as Error).message })
      env.capture.setState(t.id, 'failure')
      respondH2(stream, 502, [{ name: 'Content-Type', value: 'text/plain' }], Buffer.from((error as Error).message))
    }
    return
  }

  // Read the full request body — forward the full bytes, capture keeps a
  // capped copy (large uploads are never truncated on the wire).
  let reqBody: Buffer
  try { reqBody = await readRequestForTools(stream, env.capture, t.id, stream) }
  catch (error) {
    env.capture.update(t.id, { error: (error as Error).message })
    env.capture.setState(t.id, 'failure')
    respondH2(stream, 413, [{ name: 'Content-Type', value: 'text/plain' }], Buffer.from((error as Error).message))
    return
  }
  const bodyLen = reqBody.length
  t.request.bodySize = bodyLen
  env.capture.setRequestBody(t.id, bodyLen > 0 ? toBase64(reqBody) : undefined, bodyLen)
  match.body = reqBody
  requestTools = requestToolMatches(env, match)
  if (env.rules.isHidden(match)) env.capture.setHidden(t.id)

  let effHeaders = headerEntries
  let effBody = reqBody
  let scriptPreserveHostHeader: boolean | undefined

  if (env.scripts?.hasScripts() && meta.clientInfo) { const client = await meta.clientInfo; if (client) env.capture.update(t.id, {client}) }
  // Scripts: onBeforeRequest
  const scripts = env.scripts
  if (scripts && scripts.hasScripts()) {
    const out = await scripts.runBeforeRequest({ method, url, headers: effHeaders, body: effBody, flow: scriptFlow(env.capture.get(t.id) ?? t) })
    applyScriptStyle(env.capture, t.id, out.style)
    appendScriptLogs(env, t.id, out.logs, out.errors)
    if (out.ran) {
      effHeaders = out.headers
      scriptPreserveHostHeader = out.preserveHostHeader
      effBody = out.bodyFilePath ? await readScriptBody(out.bodyFilePath) : out.body
      if (out.url) { const target=new URL(out.url); scheme=target.protocol==='https:'?'https':'http'; host=target.hostname;port=Number(target.port)||(scheme==='https'?443:80);urlPath=target.pathname+target.search;url=target.href;Object.assign(match,{scheme,host,port,path:urlPath});Object.assign(t.request,{scheme,host,port,path:urlPath}) }
      if (out.method) {method=out.method;match.method=method;t.request.method=method}
      env.capture.update(t.id, {
        request: {
          ...t.request,
          headers: effHeaders,
          body: effBody.length > 0 ? toBase64(effBody) : undefined,
          bodySize: effBody.length
        }
      })
      markTool(env, t.id, { scripted: true })
    }
  }

  // Abort rule
  const abort = requestTools.abort
  if (abort) {
    env.capture.appendNote(t.id, `aborted by rule (${abort.url}, mode: ${abort.mode})`)
    env.capture.update(t.id, { error: `aborted by rule (${abort.url})` })
    env.capture.setState(t.id, 'failure')
    if (abort.mode === 'refuse') {
      respondH2(stream, 502, [{ name: 'Content-Type', value: 'text/plain' }, { name: 'X-OpenProxyman-Aborted', value: 'true' }], Buffer.from('OpenProxyman: connection aborted by rule'))
    } else {
      closeStream(stream, http2.constants.NGHTTP2_CANCEL)
    }
    return
  }

  // Redirect rule
  const redirect = requestTools.redirect
  if (redirect) {
    env.capture.update(t.id, {
      response: {
        status: redirect.statusCode,
        statusMessage: 'Redirect',
        httpVersion: '2.0',
        headers: [{ name: 'Location', value: redirect.location }],
        bodySize: 0
      },
      edited: { requestEdited: false, responseEdited: true, mapLocal: false, mapRemote: false }
    })
    env.capture.appendNote(t.id, `redirected by rule -> ${redirect.location}`)
    env.capture.setState(t.id, 'complete')
    respondH2(stream, redirect.statusCode, [{ name: 'Location', value: redirect.location }, { name: 'X-OpenProxyman-Redirect', value: 'true' }], Buffer.alloc(0))
    return
  }

  // Block / Allow
  const blocked = requestTools.blocked
  if (blocked) {
    const status = blocked.statusCode ?? 403
    const body = Buffer.from(`Blocked by OpenProxyman rule (${blocked.url})`)
    env.capture.update(t.id, {
      response: {
        status,
        statusMessage: 'Blocked',
        httpVersion: '2.0',
        headers: [{ name: 'Content-Type', value: 'text/plain' }],
        body: toBase64(body),
        bodySize: body.length
      }
    })
    markTool(env, t.id, { blocked: true })
    env.capture.setState(t.id, 'complete')
    respondH2(stream, status, [
      { name: 'Content-Type', value: 'text/plain' },
      { name: 'X-OpenProxyman-Blocked', value: 'true' }
    ], body)
    return
  }

  const mock = await scripts?.runMockResponse({ method, url, flow: scriptFlow(env.capture.get(t.id) ?? t), requestBody: effBody, requestHeaders: effHeaders, headers: [], body: Buffer.alloc(0), status: 200, statusMessage: 'OK' })
  if (mock) {
    applyScriptStyle(env.capture, t.id, mock.style)
    markTool(env, t.id, { scripted: true })
    if (mock.bodyFilePath) mock.body = await readScriptBody(mock.bodyFilePath)
    const headers = appendToolHeaders(env, t.id, mock.headers)
    env.capture.update(t.id, { response: { status: mock.status, statusMessage: mock.statusMessage, httpVersion: '2.0', headers, body: toBase64(mock.body), bodySize: mock.body.length } })
    env.capture.setState(t.id, 'complete')
    respondH2(stream, mock.status, headers, mock.body)
    return
  }

  // Map Local (file or directory)
  const mapLocal = requestTools.mapLocal
  if (mapLocal) {
    await delayMapLocal(env, requestSignal(stream))
    const response = mapLocalResponse(mapLocal, urlPath, readMapLocal)
    if (!response.ok) {
      env.capture.update(t.id, { error: response.message }); env.capture.setState(t.id, 'failure')
      respondH2(stream, response.status, [{ name: 'Content-Type', value: 'text/plain' }], Buffer.from(response.message)); return
    }
    const prepared = await processLocalResponse(env,t,{status:response.status,statusMessage:response.statusMessage || 'Map Local',headers:response.headers,body:response.data},effBody,effHeaders)
    if (!prepared) {env.capture.setState(t.id,'failure');closeStream(stream,http2.constants.NGHTTP2_CANCEL);return}
    const headers = [...prepared.headers, ...(env.settings?.appendToolHeaders === false ? [] : [{ name: 'X-OpenProxyman-Map-Local', value: response.resolvedPath }])]
    env.capture.update(t.id,{response:{status:prepared.status,statusMessage:prepared.statusMessage,httpVersion:'2.0',headers,body:toBase64(prepared.body),bodySize:prepared.body.length},contentType:headers.find(h=>h.name.toLowerCase()==='content-type')?.value,edited:{requestEdited:false,responseEdited:true,mapLocal:true,mapRemote:false}})
    env.capture.setState(t.id,'complete');respondH2(stream,prepared.status,headers,prepared.body);return
  }

  // Map Remote: retarget upstream
  let upstreamHost = host
  let upstreamPort = port
  let upstreamScheme: 'http' | 'https' = scheme
  const mapRemote = env.rules.findMapRemote(match)
  if (mapRemote) {
    t.mapRemoteOriginalURL = url
    const destination = mapRemoteDestination(mapRemote, url)
    if (destination) { upstreamScheme = destination.scheme; upstreamHost = destination.host; upstreamPort = destination.port; urlPath = destination.path }
    env.capture.update(t.id, { edited: { requestEdited: true, responseEdited: false, mapLocal: false, mapRemote: true } })
  }

  // Rewrite rules: request-direction actions (query-param actions rewrite the URL)
  const rwReq = env.rules.applyRewriteRequest(url, effHeaders, effBody)
  if (rwReq.changed) {
    effHeaders = rwReq.headers
    effBody = rwReq.body
    if (rwReq.url) {
      url = rwReq.url
      const rp = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(url)
      if (rp) {
        urlPath = rp[4] || '/'
        match.path = urlPath
        match.host = rp[2]
        match.port = rp[3] ? parseInt(rp[3], 10) : match.port
        host = rp[2]
        upstreamHost = rp[2]
        upstreamPort = rp[3] ? parseInt(rp[3], 10) : upstreamPort
      }
    }
    env.capture.update(t.id, {
      request: { ...t.request, headers: effHeaders, body: effBody.length > 0 ? toBase64(effBody) : undefined, bodySize: effBody.length, path: urlPath, host },
      edited: { requestEdited: true, responseEdited: false, mapLocal: false, mapRemote: false }
    })
  }

  // Request breakpoint
  let effectiveMethod = method
  if (env.hooks.resolveBreakpointRequest) {
    const paused = await env.hooks.resolveBreakpointRequest(t, effHeaders, effBody)
    if (!paused) {
      env.capture.setState(t.id, 'failure')
      closeStream(stream, http2.constants.NGHTTP2_CANCEL)
      return
    }
    if (isHookRefuse(paused)) {
      const body = Buffer.from(paused.message)
      env.capture.update(t.id, {
        response: {
          status: paused.status,
          statusMessage: 'Refused',
          httpVersion: '2.0',
          headers: [{ name: 'Content-Type', value: 'text/plain' }],
          body: toBase64(body),
          bodySize: body.length
        }
      })
      env.capture.appendNote(t.id, `breakpoint refuse -> ${paused.status}`)
      env.capture.setState(t.id, 'complete')
      respondH2(stream, paused.status, [{ name: 'Content-Type', value: 'text/plain' }], body)
      return
    }
    effHeaders = paused.headers
    effBody = paused.body
    if (paused.url) {
      const up = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(paused.url)
      if (up) {
        upstreamScheme = up[1] as 'http' | 'https'
        upstreamHost = up[2]
        upstreamPort = up[3] ? parseInt(up[3], 10) : upstreamScheme === 'https' ? 443 : 80
        urlPath = up[4] || '/'
        url = paused.url
        match.host = upstreamHost
        match.port = upstreamPort
        match.path = urlPath
        match.scheme = upstreamScheme
        t.request.path = urlPath
        t.request.host = upstreamHost
        t.request.port = upstreamPort
        t.request.scheme = upstreamScheme
        env.capture.appendNote(t.id, `breakpoint retarget -> ${paused.url}`)
      }
    }
    if (paused.method) {
      effectiveMethod = paused.method.toUpperCase()
      t.request.method = effectiveMethod
      match.method = effectiveMethod
      env.capture.appendNote(t.id, `breakpoint method -> ${effectiveMethod}`)
    }
    env.capture.update(t.id, { request: { ...t.request, headers: effHeaders, body: effBody.length > 0 ? toBase64(effBody) : undefined, bodySize: effBody.length } })
  }

  // No caching
  const noCache = env.rules.isNoCache(match)
  let outHeaders = effHeaders.filter((h) => !isHopByHop(h.name))
  if (noCache) outHeaders = env.rules.applyNoCache(outHeaders, 'request')

  // Latency conditions
  const latency = env.rules.findLatency(host, port)
  if (latency && latency.latencyMs > 0) {
    let ms = latency.latencyMs
    if (latency.jitterMs && latency.jitterMs > 0) ms += (Math.random() * 2 - 1) * latency.jitterMs
    if (ms > 0) await sleep(ms)
  }
  timing.mark('Request Processing')

  const upstream: UpstreamRequest = {
    method: effectiveMethod,
    path: urlPath,
    preserveHostHeader: scriptPreserveHostHeader ?? mapRemote?.preserveHostHeader,
    host: upstreamHost,
    port: upstreamPort,
    scheme: upstreamScheme,
    headers: outHeaders,
    body: effBody,
    signal,
    clientHttpVersion: '2.0', // h2 clients prefer h2 upstreams
    requestBandwidthBytesPerSec: latency?.requestBandwidthBytesPerSec
  }

  // Regular streams stream only when no response-side BODY tool needs the
  // full body (header/status-only rewrite rules are applied to the streamed
  // head — buffering there truncated the forwarded body at the capture cap).
  // gRPC streams never reach this point (bidirectional branch above).
  const canStream =
    !env.rules.needsResponseBodyBuffering(match) &&
    !env.breakpoint?.matchResponse(url, effectiveMethod, effBody) &&
    !scripts?.hasResponseScripts()

  try {
    if (canStream) {
      await streamResponse(env, t, stream, deps(env), upstream, url, env.rules.hasHeaderOnlyResponseRewrite(match), latency, timing, contentType)
    } else {
      await bufferedResponse(env, t, stream, deps(env), upstream, url, effectiveMethod, scripts, latency, timing, contentType)
    }
  } catch (err) {
    const message = (err as Error).message ?? 'upstream error'
    env.capture.update(t.id, { error: message })
    env.capture.setState(t.id, 'failure')
    respondH2(stream, 502, [{ name: 'Content-Type', value: 'text/plain' }], Buffer.from(`OpenProxyman: upstream error - ${message}`))
  }
}

/* ------------------------------------------------------------------ */
/* Streaming write-back                                                */
/* ------------------------------------------------------------------ */

async function streamResponse(
  env: RelayEnv,
  t: Transaction,
  stream: ServerHttp2Stream,
  upstreamDeps: UpstreamDeps,
  upstreamReq: UpstreamRequest,
  url: string,
  rewriteHead: boolean,
  latency: import('@shared/protocol').LatencyCondition | undefined,
  timing: TimingTracker,
  requestContentType?: string
): Promise<void> {
  const up = await openUpstreamStream(upstreamDeps, upstreamReq, t, {})
  timing.adopt(up.tracker)

  // Header-only rewrite rules apply to the streamed head; the body keeps
  // streaming raw wire bytes untouched.
  let outStatus = up.head.status || 502
  let outHeadEntries = up.head.headers
  if (rewriteHead) {
    const applied = env.rules.applyRewriteResponseHead(url, up.head.status, up.head.statusMessage, up.head.headers)
    if (applied.changed) {
      outStatus = applied.status
      outHeadEntries = applied.headers
      env.capture.update(t.id, { edited: { requestEdited: false, responseEdited: true, mapLocal: false, mapRemote: false } })
      env.capture.appendNote(t.id, `response header rewrite applied while streaming (status ${outStatus})`)
    }
  }

  outHeadEntries = appendToolHeaders(env, t.id, outHeadEntries)
  const outHeaders: OutgoingHttpHeaders = { ':status': outStatus }
  for (const h of outHeadEntries) {
    const lower = h.name.toLowerCase()
    if (isHopByHop(h.name) || lower === 'content-length' || lower === 'transfer-encoding') continue
    // node:http2 stamps its own Date on respond(); forwarding the upstream
    // value collides ("Header field \"date\" must only have a single value")
    if (lower === 'date') continue
    const prev = outHeaders[h.name]
    const prevList: string[] = Array.isArray(prev) ? prev.map(String) : prev !== undefined ? [String(prev)] : []
    outHeaders[h.name] = [...prevList, h.value]
  }
  try {
    stream.respond(outHeaders)
  } catch {
    up.abort()
    return
  }

  const respContentType = outHeadEntries.find((h) => h.name.toLowerCase() === 'content-type')?.value
  env.capture.beginRawBody(t.id)
  env.capture.update(t.id, {
    response: {
      status: outStatus,
      statusMessage: up.head.statusMessage,
      httpVersion: up.head.httpVersion,
      headers: outHeadEntries,
      bodySize: 0,
      incomplete: true
    },
    contentType: respContentType ?? requestContentType
  })

  // Decode branch: compressed bodies decompress into capture; UNCOMPRESSED
  // bodies are captured as-is (previously identity-encoded responses were
  // never captured here — the record showed complete with bodySize=0).
  const branch = openCaptureBranch(up.head.contentEncoding, (chunk: Buffer) => env.capture.appendRawBody(t.id, 'response', chunk), (() => { env.capture.markBodyIncomplete(t.id, 'response', 'Capture decompression failed or decode queue exceeded its limit'); env.capture.appendNote(t.id, 'Capture decompression failed; full export is unavailable') })
  )
  requestSignal(stream).addEventListener('abort', () => branch.abort(), { once: true })

  let bytesOnWire = 0
  let aborted = false
  const abortStream = (reason: string): void => {
    if (aborted) return
    aborted = true
    watermark.reset()
    env.capture.appendNote(t.id, reason)
    up.abort()
    closeStream(stream, http2.constants.NGHTTP2_INTERNAL_ERROR)
    env.capture.update(t.id, { error: reason })
    env.capture.setState(t.id, 'failure')
  }
  scheduleDisconnect(latency, abortStream)

  // Serial write queue: chunks are paced and flushed strictly in arrival order
  // (independent setTimeouts reordered under bandwidth jitter), and a false
  // return from stream.write() backs off until 'drain' (slow-client safety).
  // Queue-depth watermarks pause the UPSTREAM read when the client stops
  // reading: without this the FIFO promise chain grew without bound while the
  // upstream kept pouring data in.
  let writeTail: Promise<void> = Promise.resolve()
  const watermark = new WriteWatermark(4 * 1024 * 1024, 1 * 1024 * 1024, (paused) => {
    if (aborted) return
    if (paused) up.stream.pause()
    else up.stream.resume()
  })
  const enqueueWrite = (chunk: Buffer): void => {
    watermark.queued(chunk)
    const run = writeTail
      .then(async () => {
        if (aborted || stream.destroyed) return
        const l = latency
        if (l?.bandwidthBytesPerSec && l.bandwidthBytesPerSec > 0) {
          const ms = (chunk.length / jitteredBandwidth(l.bandwidthBytesPerSec, l.bandwidthJitterPercent)) * 1000
          if (ms > 0) await sleep(ms)
        }
        if (aborted || stream.destroyed) return
        if (!stream.write(chunk)) await waitForDrain(stream)
      })
      .catch(() => undefined) // keep the FIFO chain alive across failures
      .then(() => watermark.settled(chunk))
    writeTail = run
  }

  up.stream.on('data', (chunk: Buffer) => {
    if (aborted || stream.destroyed) return
    bytesOnWire += chunk.length
    branch.write(chunk)
    maybeDrop(latency, abortStream)
    enqueueWrite(chunk)
  })
  up.stream.on('end', () => {
    if (aborted) return
    const finish = (): void => {
      if (aborted || stream.destroyed || requestSignal(stream).aborted) return
      env.capture.finishRawBody(t.id, 'response')
      timing.mark('Content Download')
      env.capture.update(t.id, { timing: timing.snapshot() })
      env.capture.appendNote(t.id, `upstream ${upstreamReq.scheme.toUpperCase()} h2 to ${upstreamReq.host}:${upstreamReq.port} streamed ${bytesOnWire}B`)
      env.capture.setState(t.id, 'complete')
      try {
        stream.end()
      } catch {
        /* ignore */
      }
    }
    // wait for BOTH the write queue and the async decoder flush: committing
    // capture early stored gzip bodies as 0-byte records
    void Promise.all([branch.end(), writeTail]).then(() => {
      if (latency?.chunkPauseMs) setTimeout(finish, latency.chunkPauseMs)
      else finish()
    })
  })
  up.stream.on('error', (err: Error) => {
    if (aborted) return
    env.capture.update(t.id, { error: err.message ?? 'upstream stream error' })
    env.capture.setState(t.id, 'failure')
    closeStream(stream, http2.constants.NGHTTP2_INTERNAL_ERROR)
  })
}

/**
 * gRPC bidirectional streaming: URL-based rules answer locally, everything
 * else pipes the request to the upstream LIVE (body = the client h2 stream).
 * Request-direction rewrite/breakpoint actions are skipped — they need the
 * full body and would reintroduce the deadlock this branch exists to fix.
 */
async function handleGrpcBidirectional(
  env: RelayEnv,
  t: Transaction,
  stream: ServerHttp2Stream,
  match: UrlMatchInput,
  url: string,
  urlPath: string,
  host: string,
  port: number,
  scheme: 'http' | 'https',
  headerEntries: HeaderEntry[],
  timing: TimingTracker
): Promise<void> {
  env.capture.appendNote(t.id, 'gRPC bidirectional stream: request piped live (not buffered)')

  // Abort rule
  const abort = env.rules.findAbort(match)
  if (abort) {
    env.capture.appendNote(t.id, `aborted by rule (${abort.url}, mode: ${abort.mode})`)
    env.capture.update(t.id, { error: `aborted by rule (${abort.url})` })
    env.capture.setState(t.id, 'failure')
    if (abort.mode === 'refuse') {
      respondH2(stream, 502, [{ name: 'Content-Type', value: 'text/plain' }, { name: 'X-OpenProxyman-Aborted', value: 'true' }], Buffer.from('OpenProxyman: connection aborted by rule'))
    } else {
      closeStream(stream, http2.constants.NGHTTP2_CANCEL)
    }
    return
  }

  // Redirect rule
  const redirect = env.rules.findRedirect(match)
  if (redirect) {
    env.capture.update(t.id, {
      response: {
        status: redirect.statusCode,
        statusMessage: 'Redirect',
        httpVersion: '2.0',
        headers: [{ name: 'Location', value: redirect.location }],
        bodySize: 0
      },
      edited: { requestEdited: false, responseEdited: true, mapLocal: false, mapRemote: false }
    })
    env.capture.appendNote(t.id, `redirected by rule -> ${redirect.location}`)
    env.capture.setState(t.id, 'complete')
    respondH2(stream, redirect.statusCode, [{ name: 'Location', value: redirect.location }, { name: 'X-OpenProxyman-Redirect', value: 'true' }], Buffer.alloc(0))
    return
  }

  // Block / Allow
  const blocked = env.rules.isBlocked(match)
  if (blocked) {
    const status = blocked.statusCode ?? 403
    const body = Buffer.from(`Blocked by OpenProxyman rule (${blocked.url})`)
    env.capture.update(t.id, {
      response: {
        status,
        statusMessage: 'Blocked',
        httpVersion: '2.0',
        headers: [{ name: 'Content-Type', value: 'text/plain' }],
        body: toBase64(body),
        bodySize: body.length
      }
    })
    markTool(env, t.id, { blocked: true })
    env.capture.setState(t.id, 'complete')
    respondH2(stream, status, [
      { name: 'Content-Type', value: 'text/plain' },
      { name: 'X-OpenProxyman-Blocked', value: 'true' }
    ], body)
    return
  }

  // Map Local (file or directory)
  const mapLocal = env.rules.findMapLocal(match)
  if (mapLocal) {
    await delayMapLocal(env, requestSignal(stream))
    const response = mapLocalResponse(mapLocal, urlPath, readMapLocal)
    if (!response.ok) {
      env.capture.update(t.id, { error: response.message }); env.capture.setState(t.id, 'failure')
      respondH2(stream, response.status, [{ name: 'Content-Type', value: 'text/plain' }], Buffer.from(response.message)); return
    }
    const prepared = await processLocalResponse(env,t,{status:response.status,statusMessage:response.statusMessage || 'Map Local',headers:response.headers,body:response.data},Buffer.from(t.request.body ?? '', 'base64'),headerEntries)
    if (!prepared) {env.capture.setState(t.id,'failure');closeStream(stream,http2.constants.NGHTTP2_CANCEL);return}
    const headers = [...prepared.headers, ...(env.settings?.appendToolHeaders === false ? [] : [{ name: 'X-OpenProxyman-Map-Local', value: response.resolvedPath }])]
    env.capture.update(t.id,{response:{status:prepared.status,statusMessage:prepared.statusMessage,httpVersion:'2.0',headers,body:toBase64(prepared.body),bodySize:prepared.body.length},contentType:headers.find(h=>h.name.toLowerCase()==='content-type')?.value,edited:{requestEdited:false,responseEdited:true,mapLocal:true,mapRemote:false}})
    env.capture.setState(t.id,'complete');respondH2(stream,prepared.status,headers,prepared.body);return
  }

  // Map Remote retarget
  let upstreamHost = host
  let upstreamPort = port
  let upstreamScheme: 'http' | 'https' = scheme
  const mapRemote = env.rules.findMapRemote(match)
  if (mapRemote) {
    const destination = mapRemoteDestination(mapRemote, url)
    if (destination) { upstreamScheme = destination.scheme; upstreamHost = destination.host; upstreamPort = destination.port; urlPath = destination.path }
    env.capture.update(t.id, { edited: { requestEdited: true, responseEdited: false, mapLocal: false, mapRemote: true } })
  }

  const latency = env.rules.findLatency(host, port)
  timing.mark('Request Processing')

  // Request-direction capture + relay through a PassThrough: the client h2
  // stream gets exactly ONE consumer (this wiring). Handing the raw stream to
  // writeRequestBody's pipeline WHILE also listening for capture put the
  // stream in flowing mode with two competing readers — early chunks reached
  // the capture listener but never the upstream (the fixture saw an open
  // stream that never received a byte).
  const requestPipe = new PassThrough({ highWaterMark: 256 * 1024 })
  const reqParser = new GrpcFrameParser((payload, compressed) => {
    const msg: GrpcMessageInfo = { direction: 'send', compressed, length: payload.length, data: payload.toString('base64') }
    env.capture.appendGrpcMessage(t.id, msg)
  })
  let reqSeen = 0
  stream.on('data', (chunk: Buffer) => {
    reqSeen += chunk.length
    reqParser.push(chunk)
    env.capture.bumpBodySize(t.id, 'request', reqSeen)
    if (!requestPipe.write(chunk)) stream.pause()
  })
  requestPipe.on('drain', () => {
    if (!stream.destroyed) stream.resume()
  })
  stream.on('end', () => {
    requestPipe.end()
    env.capture.appendNote(t.id, 'gRPC request stream half-closed')
  })
  stream.on('error', () => requestPipe.destroy())
  stream.once('close', () => requestPipe.destroy())

  const upstream: UpstreamRequest = {
    method: match.method,
    path: urlPath,
    preserveHostHeader: mapRemote?.preserveHostHeader,
    host: upstreamHost,
    port: upstreamPort,
    scheme: upstreamScheme,
    headers: headerEntries.filter((h) => !isHopByHop(h.name)),
    body: requestPipe,
    signal: requestSignal(stream),
    clientHttpVersion: '2.0',
    requestBandwidthBytesPerSec: latency?.requestBandwidthBytesPerSec
  }

  await streamGrpc(env, t, stream, deps(env), upstream, latency, timing)
}

/** gRPC: live h2 pipe with length-prefixed message capture in both directions. */
async function streamGrpc(
  env: RelayEnv,
  t: Transaction,
  stream: ServerHttp2Stream,
  upstreamDeps: UpstreamDeps,
  upstreamReq: UpstreamRequest,
  latency: import('@shared/protocol').LatencyCondition | undefined,
  timing: TimingTracker
): Promise<void> {
  // Request-direction messages: Buffer bodies are parsed once here; live
  // request streams are wired (capture + relay) by the caller
  // (handleGrpcBidirectional) before the upstream session opens.
  const reqParser = new GrpcFrameParser((payload, compressed) => {
    const msg: GrpcMessageInfo = { direction: 'send', compressed, length: payload.length, data: payload.toString('base64') }
    env.capture.appendGrpcMessage(t.id, msg)
  })
  const reqBody = upstreamReq.body
  if (Buffer.isBuffer(reqBody)) {
    reqParser.push(reqBody)
  }

  const up = await openUpstreamStream(upstreamDeps, upstreamReq, t, {})
  timing.adopt(up.tracker)
  env.capture.appendNote(t.id, `gRPC stream: ${upstreamReq.path}`)

  const outHeaders: OutgoingHttpHeaders = { ':status': up.head.status || 502 }
  for (const h of up.head.headers) {
    const lower = h.name.toLowerCase()
    if (isHopByHop(h.name) || lower === 'content-length' || lower === 'transfer-encoding') continue
    const prev = outHeaders[h.name]
    const prevList: string[] = Array.isArray(prev) ? prev.map(String) : prev !== undefined ? [String(prev)] : []
    outHeaders[h.name] = [...prevList, h.value]
  }
  try {
    stream.respond(outHeaders, { waitForTrailers: true })
  } catch {
    up.abort()
    return
  }
  let pendingTrailers: OutgoingHttpHeaders = {}
  stream.on('wantTrailers', () => {
    try {
      stream.sendTrailers(pendingTrailers)
    } catch {
      closeStream(stream, http2.constants.NGHTTP2_INTERNAL_ERROR)
    }
  })

  env.capture.update(t.id, {
    response: {
      status: up.head.status,
      statusMessage: up.head.statusMessage,
      httpVersion: '2.0',
      headers: up.head.headers,
      bodySize: 0,
      incomplete: true
    },
    contentType: up.head.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? 'application/grpc'
  })

  const respParser = new GrpcFrameParser((payload, compressed) => {
    const msg: GrpcMessageInfo = { direction: 'receive', compressed, length: payload.length, data: payload.toString('base64') }
    env.capture.appendGrpcMessage(t.id, msg)
  })

  let bytesOnWire = 0
  let ended = false
  const finish = (): void => {
    if (ended) return
    if (stream.destroyed || requestSignal(stream).aborted) return
    ended = true
    timing.mark('Content Download')
    env.capture.update(t.id, { timing: timing.snapshot() })
    env.capture.setState(t.id, 'complete')
    try {
      stream.end()
    } catch {
      /* ignore */
    }
  }
  // Serial paced write queue + upstream pause/resume: independent setTimeouts
  // reordered chunks under bandwidth jitter, and a client that stopped reading
  // never slowed the upstream read (unbounded buffering).
  let writeTail: Promise<void> = Promise.resolve()
  const watermark = new WriteWatermark(4 * 1024 * 1024, 1 * 1024 * 1024, (paused) => {
    if (ended) return
    if (paused) up.stream.pause()
    else up.stream.resume()
  })
  const enqueueWrite = (chunk: Buffer): void => {
    watermark.queued(chunk)
    const run = writeTail
      .then(async () => {
        if (stream.destroyed || ended) return
        const l = latency
        if (l?.bandwidthBytesPerSec && l.bandwidthBytesPerSec > 0) {
          const ms = (chunk.length / jitteredBandwidth(l.bandwidthBytesPerSec, l.bandwidthJitterPercent)) * 1000
          if (ms > 0) await sleep(ms)
        }
        if (stream.destroyed || ended) return
        if (!stream.write(chunk)) await waitForDrain(stream)
      })
      .catch(() => undefined)
      .then(() => watermark.settled(chunk))
    writeTail = run
  }
  up.stream.on('data', (chunk: Buffer) => {
    bytesOnWire += chunk.length
    respParser.push(chunk)
    enqueueWrite(chunk)
  })
  up.stream.on('end', () => {
    void Promise.all([writeTail, up.trailers]).then(([, trailers]) => {
      for (const h of trailers) {
        const name = h.name.toLowerCase()
        if (name.startsWith(':') || isHopByHop(name)) continue
        const previous = pendingTrailers[name]
        pendingTrailers[name] = previous === undefined ? h.value : Array.isArray(previous) ? [...previous, h.value] : [String(previous), h.value]
      }
      if (latency?.chunkPauseMs) setTimeout(finish, latency.chunkPauseMs)
      else finish()
    })
  })
  up.stream.on('error', () => {
    watermark.reset()
    env.capture.update(t.id, { error: 'gRPC upstream error' })
    env.capture.setState(t.id, 'failure')
    closeStream(stream, http2.constants.NGHTTP2_INTERNAL_ERROR)
  })
  env.capture.appendNote(t.id, `gRPC streamed ${bytesOnWire}B`)
}

async function bufferedResponse(
  env: RelayEnv,
  t: Transaction,
  stream: ServerHttp2Stream,
  upstreamDeps: UpstreamDeps,
  upstreamReq: UpstreamRequest,
  url: string,
  method: string,
  scripts: import('./scripting-host').ScriptRunner | undefined,
  latency: import('@shared/protocol').LatencyCondition | undefined,
  timing: TimingTracker,
  requestContentType?: string
): Promise<void> {
  const resp = await forwardBuffered(upstreamDeps, upstreamReq, t, {})
  timing.adopt(resp.tracker)

  // Safety cap refusal: never answer 200 with a silently truncated body.
  if (resp.truncated) {
    const message = 'response body exceeds the buffered-forward safety cap (32 MiB); refused rather than sending a truncated response'
    env.capture.appendNote(t.id, message)
    env.capture.update(t.id, { error: message })
    timing.mark('Content Download')
    env.capture.update(t.id, { timing: timing.snapshot() })
    env.capture.setState(t.id, 'failure')
    respondH2(stream, 502, [{ name: 'Content-Type', value: 'text/plain' }, { name: 'X-OpenProxyman-Truncated', value: 'true' }], Buffer.from(`OpenProxyman: ${message}`))
    return
  }

  let rStatus = resp.head.status
  let rMessage = resp.head.statusMessage
  let rHeaders = resp.head.headers
  let rBody = resp.bodyDecoded

  // Rewrite: response actions
  const rwResp = env.rules.applyRewriteResponse(url, rStatus, rMessage, rHeaders, rBody)
  if (rwResp.changed) {
    rStatus = rwResp.status
    rMessage = rwResp.statusMessage
    rHeaders = rwResp.headers
    rBody = rwResp.body
    env.capture.update(t.id, { edited: { requestEdited: false, responseEdited: true, mapLocal: false, mapRemote: false } })
  }

  // Scripts: onBeforeResponse
  if (scripts && scripts.hasScripts()) {
    const out = await scripts.runBeforeResponse({
      ...await scriptRequest(env.capture, t),
      flow: scriptFlow(env.capture.get(t.id) ?? t),
      method,
      url,
      headers: rHeaders,
      body: rBody,
      status: rStatus,
      statusMessage: rMessage
    })
    applyScriptStyle(env.capture, t.id, out.style)
    appendScriptLogs(env, t.id, out.logs, out.errors)
    if (out.ran) {
      rStatus = out.status
      rMessage = out.statusMessage
      rHeaders = out.headers
      rBody = out.body
      if (out.bodyFilePath) rBody = await readScriptBody(out.bodyFilePath)
      markTool(env, t.id, { scripted: true })
    }
  }

  // Response breakpoint
  if (env.hooks.resolveBreakpointResponse) {
    const paused = await env.hooks.resolveBreakpointResponse(t, rStatus, rMessage, rHeaders, rBody)
    if (paused) {
      if (isHookRefuse(paused)) {
        // discard the upstream response, answer with the requested status
        const body = Buffer.from(paused.message)
        env.capture.update(t.id, {
          response: {
            status: paused.status,
            statusMessage: paused.message,
            httpVersion: resp.head.httpVersion,
            headers: [{ name: 'Content-Type', value: 'text/plain' }],
            body: toBase64(body),
            bodySize: body.length
          },
          timing: timing.snapshot()
        })
        env.capture.appendNote(t.id, `breakpoint refuse -> ${paused.status}`)
        env.capture.setState(t.id, 'complete')
        respondH2(stream, paused.status, [{ name: 'Content-Type', value: 'text/plain' }], body)
        return
      }
      rStatus = paused.status
      rMessage = paused.message
      rHeaders = paused.headers
      rBody = paused.body
    }
  }

  rHeaders = appendToolHeaders(env, t.id, rHeaders)
  const wb = writeBackBody(resp.bodyRaw, resp.bodyDecoded, rBody, resp.head.contentEncoding)
  // Capture the decoded representation; forward write-back encoded bytes.
  const storedBody = rBody
  const respContentType = rHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value
  env.capture.update(t.id, {
    response: {
      status: rStatus,
      statusMessage: rMessage,
      httpVersion: resp.head.httpVersion,
      headers: rHeaders,
      body: storedBody.length > 0 ? toBase64(storedBody) : undefined,
      bodySize: resp.rawSize || wb.body.length
    },
    timing: timing.snapshot(),
    contentType: respContentType ?? requestContentType
  })
  env.capture.setState(t.id, 'complete')
  env.capture.appendNote(t.id, `upstream ${upstreamReq.scheme.toUpperCase()} ${resp.head.httpVersion === '2.0' ? 'h2' : 'http/1.1'} to ${upstreamReq.host}:${upstreamReq.port} in ${resp.tracker.entries.reduce((a, e) => a + e.duration, 0)}ms, ${resp.rawSize}B`)

  const headersOut: HeaderEntry[] = rHeaders.filter(
    (h) => !isHopByHop(h.name) && !h.name.startsWith(':') && h.name.toLowerCase() !== 'content-length' && h.name.toLowerCase() !== 'transfer-encoding' && !(h.name.toLowerCase() === 'content-encoding' && wb.contentEncoding === '')
  )
  const status = rStatus
  const body = wb.body
  const writeHeaders = (): void => {
    try {
      if (stream.destroyed || stream.sentHeaders) return
      stream.respond(buildRespondHeaders(status, headersOut, body.length, wb.contentEncoding))
      if (latency?.chunkPauseMs) {
        void respondChunked(stream, body, latency.chunkPauseMs, latency.bandwidthBytesPerSec, latency.bandwidthJitterPercent)
      } else if (latency?.bandwidthBytesPerSec && latency.bandwidthBytesPerSec > 0) {
        void respondChunked(stream, body, 0, latency.bandwidthBytesPerSec, latency.bandwidthJitterPercent)
      } else {
        if (body.length > 0) stream.write(body)
        stream.end()
      }
    } catch {
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
    }
  }
  if (latency?.packetLoss && latency.packetLoss > 0 && Math.random() * 100 < latency.packetLoss) {
    env.capture.appendNote(t.id, `connection dropped by network condition (packetLoss ${latency.packetLoss}%)`)
    closeStream(stream, http2.constants.NGHTTP2_INTERNAL_ERROR)
    return
  }
  if (latency?.disconnectAfterMs && latency.disconnectAfterMs > 0) {
    setTimeout(() => closeStream(stream, http2.constants.NGHTTP2_INTERNAL_ERROR), latency.disconnectAfterMs)
  }
  writeHeaders()
}

/* ------------------------------------------------------------------ */
/* gRPC frame parsing                                                  */
/* ------------------------------------------------------------------ */

/** Incremental length-prefixed gRPC message parser (1B compressed + 4B len). */
export class GrpcFrameParser {
  private buf = Buffer.alloc(0)

  constructor(private onMessage: (payload: Buffer, compressed: boolean) => void) {}

  push(data: Buffer): void {
    this.buf = Buffer.concat([this.buf, data])
    for (;;) {
      if (this.buf.length < 5) break
      const compressed = this.buf[0] !== 0
      const len = this.buf.readUInt32BE(1)
      if (this.buf.length < 5 + len) break
      const payload = Buffer.from(this.buf.subarray(5, 5 + len))
      this.buf = this.buf.subarray(5 + len)
      this.onMessage(compressed ? tryGunzip(payload) : payload, compressed)
    }
    if (this.buf.length > 16 * 1024 * 1024) this.buf = Buffer.alloc(0)
  }
}

function tryGunzip(payload: Buffer): Buffer {
  try {
    return zlib.gunzipSync(payload)
  } catch {
    return payload
  }
}

/* ------------------------------------------------------------------ */
/* Client stream write-back + small helpers                            */
/* ------------------------------------------------------------------ */

function buildRespondHeaders(status: number, headers: HeaderEntry[], bodyLength: number, contentEncoding: string): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = { ':status': status }
  for (const h of headers) {
    if (h.name.startsWith(':')) continue
    if (isHopByHop(h.name)) continue
    const lower = h.name.toLowerCase()
    if (lower === 'content-length' || lower === 'transfer-encoding') continue
    if (lower === 'content-encoding' && contentEncoding === '') continue
    const prev = out[h.name]
    const prevList: string[] = Array.isArray(prev) ? prev.map(String) : prev !== undefined ? [String(prev)] : []
    out[h.name] = [...prevList, h.value]
  }
  out['content-length'] = String(bodyLength)
  return out
}

/** Write an entire buffered response back on the h2 stream; never throws. */
function respondH2(stream: ServerHttp2Stream, status: number, headers: HeaderEntry[], body: Buffer): void {
  try {
    if (stream.destroyed || stream.sentHeaders) return
    stream.respond(buildRespondHeaders(status, headers, body.length, ''))
    if (body.length > 0) stream.write(body)
    stream.end()
  } catch {
    try {
      stream.destroy()
    } catch {
      /* ignore */
    }
  }
}

async function respondChunked(stream: ServerHttp2Stream, body: Buffer, pauseMs: number, bandwidth = 0, jitterPercent?: number): Promise<void> {
  try {
    if (stream.destroyed) return
    const CHUNK = 16 * 1024
    for (let off = 0; off < body.length; off += CHUNK) {
      if (stream.destroyed) return
      const chunk = body.subarray(off, Math.min(off + CHUNK, body.length))
      if (bandwidth > 0) await sleep((chunk.length / jitteredBandwidth(bandwidth, jitterPercent)) * 1000)
      if (!stream.write(chunk)) await waitForDrain(stream) // slow-client backpressure
      if (pauseMs > 0) await sleep(pauseMs)
    }
    stream.end()
  } catch {
    try {
      stream.destroy()
    } catch {
      /* ignore */
    }
  }
}

function closeStream(stream: ServerHttp2Stream, code: number): void {
  try {
    if (!stream.destroyed) stream.close(code)
  } catch {
    try {
      stream.destroy()
    } catch {
      /* ignore */
    }
  }
}

function scheduleDisconnect(latency: import('@shared/protocol').LatencyCondition | undefined, abort: (reason: string) => void): void {
  if (latency?.disconnectAfterMs && latency.disconnectAfterMs > 0) {
    setTimeout(() => abort(`connection dropped by network condition (disconnectAfterMs)`), latency.disconnectAfterMs)
  }
}

function maybeDrop(latency: import('@shared/protocol').LatencyCondition | undefined, abort: (reason: string) => void): void {
  if (latency?.packetLoss && latency.packetLoss > 0 && Math.random() * 100 < latency.packetLoss) {
    abort(`connection dropped by network condition (packetLoss ${latency.packetLoss}%)`)
  }
}

function markTool(env: RelayEnv, id: string, patch: { scripted?: boolean; blocked?: boolean }): void {
  const prev = env.capture.get(id)?.tools
  env.capture.update(id, {
    tools: {
      breakpoint: prev?.breakpoint ?? false,
      scripted: patch.scripted ?? prev?.scripted ?? false,
      blocked: patch.blocked ?? prev?.blocked ?? false,
      repeated: prev?.repeated ?? false
    }
  })
}

function appendScriptLogs(env: RelayEnv, id: string, logs: string[], errors: string[]): void {
  for (const line of logs) env.capture.appendNote(id, `script: ${line}`)
  if (errors.length) env.capture.appendNote(id, `script errors: ${errors.join('; ')}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
