import { mapLocalResponse } from './map-local'
import { scriptFlow, applyScriptStyle, scriptRequest, readScriptBody } from './script-flow'
import { processLocalResponse } from './local-response'
import { mapRemoteDestination } from '../shared/mapping'
// HTTP/1.x relay with capture, rule application and upstream forwarding.
//
// Responses are streamed to the client when no response-side modification tool
// applies (rewrite/breakpoint/scripts): raw wire bytes are piped through while
// a parallel decode branch feeds the capture store. When buffering is required
// the untouched wire bytes still pass through unchanged; only bodies actually
// modified by scripts/breakpoints/rewrite are re-encoded, so the
// Content-Encoding header always matches the payload.
import type { AppSettings, ClientInfo, ExternalProxyConfig, HeaderEntry, LatencyCondition, ToolsInfo, Transaction } from '@shared/protocol'
import * as fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Readable } from 'node:stream'
import type { BreakpointManager } from './breakpoint'
import type { CaptureStore } from './capture'
import { headersToEntries, toBase64 } from './capture'
import type { TimedResolver } from './dns'
import { captureRequestStream, readRequestForTools, requiresRequestBuffering, requestToolMatches } from './request-body'
import type { RulesEngine, UrlMatchInput } from './rules'
import { fullUrl } from './rules'
import type { ScriptRunner } from './scripting-host'
import type { TLSKeyLog } from './tls-keylog'
import { TimingTracker, WriteWatermark, forwardBuffered, openCaptureBranch, openUpstreamStream, writeBackBody, type UpstreamDeps } from './upstream'
import type { WsInterceptor } from './websocket'

/** Expand a leading "~" to the user home (script response.bodyFilePath). */
function expandHomePath(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** Path(+query) part of an absolute URL (script retarget capture). */
function safeUrlPath(url: string): string {
  const m = /^\w+:\/\/[^/:]+(?::\d+)?((?:\/.*)?)$/.exec(url)
  return m ? m[1] || '/' : url
}

/** Upstream request built by the relay; `body` is a buffer or the raw client stream. */
interface RelayUpstreamRequest {
  preserveHostHeader?: boolean
  method: string
  headers: HeaderEntry[]
  body: Buffer | Readable
  /** declared Content-Length when body is a stream */
  contentLength?: number
  host: string
  port: number
  scheme: 'http' | 'https'
  path: string
  httpVersion: string
  clientHttpVersion?: string
  requestBandwidthBytesPerSec?: number
}

export interface HookRequestPatch {
  headers: HeaderEntry[]
  body: Buffer
  /** replacement request URL (scheme://host[:port]/path) — retargets the upstream */
  url?: string
  method?: string
}

export interface HookRefuse {
  refuse: true
  status: number
  message: string
}

export type HookRequestOutcome = HookRequestPatch | HookRefuse | null

export interface HookResponsePatch {
  status: number
  message: string
  headers: HeaderEntry[]
  body: Buffer
}

export type HookResponseOutcome = HookResponsePatch | HookRefuse | null

export function isHookRefuse(x: unknown): x is HookRefuse {
  return typeof x === 'object' && x !== null && (x as { refuse?: unknown }).refuse === true
}

export interface RelayHooks {
  onTransactionCreated?(t: Transaction): void
  onRequestBlocked?(t: Transaction): void
  resolveBreakpointRequest?(t: Transaction, headers: HeaderEntry[], body: Buffer): Promise<HookRequestOutcome>
  resolveBreakpointResponse?(t: Transaction, status: number, message: string, headers: HeaderEntry[], body: Buffer): Promise<HookResponseOutcome>
}

export interface RelayEnv {
  settings?: Partial<AppSettings>
  capture: CaptureStore
  rules: RulesEngine
  resolver: TimedResolver
  ws: WsInterceptor | null
  hooks: RelayHooks
  externalProxy?: ExternalProxyConfig
  /** wired by ProxyServer after relay construction */
  breakpoint?: BreakpointManager
  /** wired by ProxyServer after relay construction */
  scripts?: ScriptRunner
  /** wired by ProxyServer after relay construction; NSS key log sink */
  tlsKeyLog?: TLSKeyLog
}

export function appendToolHeaders(env: RelayEnv, id: string, headers: HeaderEntry[]): HeaderEntry[] {
  if (env.settings?.appendToolHeaders === false) return headers
  const t = env.capture.get(id)
  const extra: HeaderEntry[] = []
  if (t?.edited?.mapRemote) extra.push({ name: 'X-OpenProxyman-Map-Remote', value: 'true' })
  if (t?.tools?.scripted) extra.push({ name: 'X-OpenProxyman-Scripting', value: 'true' })
  return [...headers, ...extra]
}

export async function delayMapLocal(env: RelayEnv, signal?: AbortSignal): Promise<void> {
  const ms = Math.min(3600000, Math.max(0, env.settings?.mapLocalDelayMs ?? 0))
  if (ms > 0) await delay(ms, undefined, { signal })
}

/** Shared upstream deps (resolver/rules/keylog/external proxy + note sink). */
export function makeUpstreamDeps(env: RelayEnv): UpstreamDeps {
  return {
    resolver: env.resolver,
    rules: env.rules,
    tlsKeyLog: env.tlsKeyLog ?? null,
    externalProxy: env.externalProxy ?? null,
    note: (id, message) => {
      if (id) env.capture.appendNote(id, message)
    }
  }
}

function clientHeaderLookup(entries: HeaderEntry[], name: string): string | undefined {
  const lower = name.toLowerCase()
  const found = entries.find((h) => h.name.toLowerCase() === lower)
  return found?.value
}

export class HttpRelay {
  constructor(public env: RelayEnv) {}

  /** Upstream deps rebuilt per use so externalProxy/rule changes apply live. */
  private upstreamDeps(): UpstreamDeps {
    return makeUpstreamDeps(this.env)
  }

  /** Merge a ToolsInfo patch over the transaction's current flags. */
  private toolsPatch(id: string, patch: Partial<ToolsInfo>): ToolsInfo {
    const prev = this.env.capture.get(id)?.tools
    return {
      breakpoint: patch.breakpoint ?? prev?.breakpoint ?? false,
      scripted: patch.scripted ?? prev?.scripted ?? false,
      blocked: patch.blocked ?? prev?.blocked ?? false,
      repeated: patch.repeated ?? prev?.repeated ?? false
    }
  }

  /**
   * Handle one proxied HTTP request (plain or decrypted HTTPS).
   * `clientSocketInfo` describes attribution.
   */
  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    meta: { scheme: 'http' | 'https'; clientProcess?: string; clientInfo?: Promise<ClientInfo | null>; remoteAddress?: string; viaConnect?: boolean; connectHost?: string; connectPort?: number }
  ): Promise<void> {
    const startedAt = Date.now()
    let headerEntries = headersToEntries(req.headers)
    const scripts = this.env.scripts
    let host = meta.connectHost ?? clientHeaderLookup(headerEntries, 'host') ?? ''
    let port = meta.connectPort ?? (meta.scheme === 'https' ? 443 : 80)
    if (host.includes(':')) {
      const [h, p] = host.split(':')
      host = h
      if (!meta.connectPort) port = parseInt(p, 10) || port
    }
    // Plain proxy requests carry absolute URI
    let urlPath = req.url ?? '/'
    let scheme = meta.scheme
    const absMatch = /^(https?):\/\/([^/:]+)(?::(\d+))?(\/.*)?$/.exec(urlPath)
    if (absMatch) {
      scheme = absMatch[1] as 'http' | 'https'
      host = absMatch[2]
      port = absMatch[3] ? parseInt(absMatch[3], 10) : scheme === 'https' ? 443 : 80
      urlPath = absMatch[4] ?? '/'
    }

    let method = (req.method ?? 'GET').toUpperCase()
    const match: UrlMatchInput = { scheme, method, host, port, path: urlPath }
    const contentType = clientHeaderLookup(headerEntries, 'content-type')
    let url = fullUrl(match)
    let effectiveMethod = method
    const timing = new TimingTracker()

    const t = this.env.capture.createTransaction({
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
        httpVersion: req.httpVersion,
        headers: headerEntries,
        bodySize: 0
      }
    })

    try {
    // Resolve process metadata without delaying the request or body stream.
    this.env.capture.update(t.id,{clientAddress:req.socket.remoteAddress ?? meta.remoteAddress,clientPort:req.socket.remotePort})
    void meta.clientInfo?.then((client) => { if (client) this.env.capture.update(t.id, { client }) }).catch(() => undefined)
    if (this.env.rules.isHidden(match)) this.env.capture.setHidden(t.id)

    if (scripts?.hasScripts() && meta.clientInfo) { const client = await meta.clientInfo; if (client) this.env.capture.update(t.id, {client}) }
    // Scripting: onConnect (earliest hook — may retarget the upstream)
    if (scripts && scripts.hasScripts()) {
      const out = await scripts.runOnConnect({ url, host, port, scheme })
      for (const line of out.logs) this.env.capture.appendNote(t.id, `script: ${line}`)
      if (out.errors.length) this.env.capture.appendNote(t.id, `script errors: ${out.errors.join('; ')}`)
      if (out.ran && (out.host !== host || out.port !== port || out.scheme !== scheme)) {
        host = out.host
        port = out.port
        scheme = out.scheme === 'https' ? 'https' : 'http'
        match.host = host
        match.port = port
        match.scheme = scheme
        url = `${scheme}://${host}${port && !isDefaultPortFor(scheme, port) ? ':' + port : ''}${urlPath}`
        t.request.host = host
        t.request.port = port
        t.request.scheme = scheme
        this.env.capture.appendNote(t.id, `onConnect retarget -> ${host}:${port} (${scheme})`)
        this.env.capture.update(t.id, { request: t.request, tools: this.toolsPatch(t.id, { scripted: true }) })
      }
    }

    // ---- Request body mode ---------------------------------------------
    // Full buffering is required only when something must inspect/modify the
    // request body or answer locally while the body may still be arriving:
    // block / abort / redirect / map local (capture completeness),
    // request-direction rewrite actions, request breakpoints, or
    // onBeforeRequest scripts. Everything else streams the raw request
    // upstream while capture keeps a capped copy — large uploads are
    // forwarded untouched, never truncated on the wire.
    // Keep local-response decisions consistent while an upload is being read.
    let requestTools = requestToolMatches(this.env, match)
    const requestBuffered = requiresRequestBuffering(this.env, match, url, method, requestTools)

    if (!requestBuffered) {
      // Map Remote: retarget upstream (URL-level only, body untouched)
      let upstreamScheme: 'http' | 'https' = scheme
      let upstreamHost = host
      let upstreamPort = port
      const mapRemote = this.env.rules.findMapRemote(match)
      if (mapRemote) {
        const destination = mapRemoteDestination(mapRemote, url)
        if (destination) { upstreamScheme = destination.scheme; upstreamHost = destination.host; upstreamPort = destination.port; urlPath = destination.path }
        this.env.capture.update(t.id, { edited: { requestEdited: true, responseEdited: false, mapLocal: false, mapRemote: true } })
      }

      // No caching (header-level only)
      let outHeaders = headerEntries.filter((h) => !isHopHeader(h.name))
      const noCache = this.env.rules.isNoCache(match)
      if (noCache) outHeaders = this.env.rules.applyNoCache(outHeaders, 'request')

      // Latency conditions (delay + jitter before the request goes out)
      const latency = this.env.rules.findLatency(host, port)
      await applyRequestDelay(latency)
      timing.mark('Request Processing')

      // Tee-capture the streamed body up to the storage cap; the wire path
      // forwards the untouched client stream via the upstream writer.
      const requestBody = captureRequestStream(req, this.env.capture, t.id)

      const deps = this.upstreamDeps()
      const upstreamReq: RelayUpstreamRequest = {
        method: effectiveMethod,
        headers: outHeaders,
        body: requestBody,
        contentLength: parseInt(clientHeaderLookup(headerEntries, 'content-length') ?? '', 10) || undefined,
        preserveHostHeader: mapRemote?.preserveHostHeader,
    host: upstreamHost,
        port: upstreamPort,
        scheme: upstreamScheme,
        path: urlPath,
        httpVersion: req.httpVersion,
        clientHttpVersion: req.httpVersion,
        requestBandwidthBytesPerSec: latency?.requestBandwidthBytesPerSec
      }
      await this.respond(t, res, deps, upstreamReq, req, match, url, effectiveMethod, scripts, latency, timing, contentType)
      return
    }

    // Request body capture (buffered mode: forward the full bytes, store capped)
    let reqBody: Buffer
    try { reqBody = await readRequestForTools(req, this.env.capture, t.id, res) }
    catch (error) {
      this.env.capture.update(t.id, { error: (error as Error).message })
      this.env.capture.setState(t.id, 'failure')
      if (!res.destroyed) { res.writeHead(413); res.end((error as Error).message) }
      return
    }
    const bodyLen = reqBody.length
    t.request.bodySize = bodyLen
    this.env.capture.setRequestBody(t.id, bodyLen > 0 ? toBase64(reqBody) : undefined, bodyLen)
    match.body = reqBody
    requestTools = requestToolMatches(this.env, match)
    if (this.env.rules.isHidden(match)) this.env.capture.setHidden(t.id)

    // Scripting: onBeforeRequest (before breakpoint pause)
    let scriptUrl: string | undefined
    let scriptMethod: string | undefined
    let scriptPreserveHostHeader: boolean | undefined
    if (scripts && scripts.hasScripts()) {
      const out = await scripts.runBeforeRequest({ method, url, headers: headerEntries, body: reqBody, flow: scriptFlow(this.env.capture.get(t.id) ?? t) })
      applyScriptStyle(this.env.capture, t.id, out.style)
      for (const line of out.logs) this.env.capture.appendNote(t.id, `script: ${line}`)
      if (out.errors.length) this.env.capture.appendNote(t.id, `script errors: ${out.errors.join('; ')}`)
      if (out.ran) {
        headerEntries = out.headers
        reqBody = out.bodyFilePath ? await readScriptBody(out.bodyFilePath) : out.body
        scriptUrl = out.url
        scriptMethod = out.method
        scriptPreserveHostHeader = out.preserveHostHeader
        t.request.headers = headerEntries
        if (out.method) t.request.method = out.method
        if (out.url) t.request.path = safeUrlPath(out.url)
        if (out.customTabs) {
          const prev = this.env.capture.get(t.id)?.customTabData
          t.customTabData = { ...prev, request: { ...prev?.request, ...out.customTabs } }
        }
        this.env.capture.setRequestBody(t.id, reqBody.length > 0 ? toBase64(reqBody) : undefined, reqBody.length)
        this.env.capture.update(t.id, { request: t.request, tools: this.toolsPatch(t.id, { scripted: true }) })
      }
    }

    // Block / Allow
    const blocked = requestTools.blocked
    if (blocked) {
      const status = blocked.statusCode ?? 403
      const body = Buffer.from(`Blocked by OpenProxyman rule (${blocked.url})`)
      this.env.capture.update(t.id, {
        response: {
          status,
          statusMessage: 'Blocked',
          httpVersion: req.httpVersion,
          headers: [{ name: 'Content-Type', value: 'text/plain' }],
          body: toBase64(body),
          bodySize: body.length
        },
        tools: this.toolsPatch(t.id, { blocked: true })
      })
      this.env.capture.setState(t.id, 'complete')
      res.writeHead(status, {
        'content-type': 'text/plain',
        'content-length': body.length,
        'x-openproxyman-blocked': 'true'
      })
      res.end(body)
      return
    }

    // Abort rule: drop the connection or refuse immediately
    const abort = requestTools.abort
    if (abort) {
      this.env.capture.appendNote(t.id, `aborted by rule (${abort.url}, mode: ${abort.mode})`)
      this.env.capture.update(t.id, { error: `aborted by rule (${abort.url})` })
      this.env.capture.setState(t.id, 'failure')
      if (abort.mode === 'refuse') {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain', 'x-openproxyman-aborted': 'true' })
          res.end('OpenProxyman: connection aborted by rule')
        } else {
          res.destroy()
        }
      } else {
        res.destroy()
      }
      return
    }

    // Redirect rule: answer locally without contacting the upstream
    const redirect = requestTools.redirect
    if (redirect) {
      const body = Buffer.from('')
      this.env.capture.update(t.id, {
        response: {
          status: redirect.statusCode,
          statusMessage: 'Redirect',
          httpVersion: req.httpVersion,
          headers: [{ name: 'Location', value: redirect.location }],
          body: undefined,
          bodySize: 0
        },
        edited: { requestEdited: false, responseEdited: true, mapLocal: false, mapRemote: false }
      })
      this.env.capture.appendNote(t.id, `redirected by rule -> ${redirect.location}`)
      this.env.capture.setState(t.id, 'complete')
      res.writeHead(redirect.statusCode, { location: redirect.location, 'content-length': body.length, 'x-openproxyman-redirect': 'true' })
      res.end(body)
      return
    }

    const mock = await scripts?.runMockResponse({ method, url, flow: scriptFlow(this.env.capture.get(t.id) ?? t), requestBody: reqBody, requestHeaders: headerEntries, headers: [], body: Buffer.alloc(0), status: 200, statusMessage: 'OK' })
    if (mock) {
      applyScriptStyle(this.env.capture, t.id, mock.style)
      this.env.capture.update(t.id, { tools: this.toolsPatch(t.id, { scripted: true }) })
      const headers = appendToolHeaders(this.env, t.id, mock.headers)
      const file = mock.bodyFilePath ? expandHomePath(mock.bodyFilePath) : null
      if (file && (await fs.promises.stat(file)).size > 32 * 1024 * 1024) throw Error('Mock body file exceeds 32 MiB')
      const bytes = file ? await fs.promises.readFile(file) : mock.body
      if (!Number.isInteger(mock.status) || mock.status < 200 || mock.status > 599) throw Error('Invalid mock response status')
      this.env.capture.update(t.id, { response: { status: mock.status, statusMessage: mock.statusMessage, httpVersion: '1.1', headers, body: toBase64(bytes), bodySize: bytes.length } })
      for (const header of headers) if (!isHopHeader(header.name) && header.name.toLowerCase() !== 'content-length') { const values=headers.filter(item=>item.name.toLowerCase()===header.name.toLowerCase()).map(item=>item.value); res.setHeader(header.name,values.length>1?values:header.value) }
      res.setHeader('Content-Length', String(bytes.length)); res.writeHead(mock.status); res.end(bytes)
      this.env.capture.setState(t.id, 'complete')
      return
    }

    // Map Local (file or directory)
    const mapLocal = requestTools.mapLocal
    if (mapLocal) {
      await this.serveMapLocal(t, res, match, mapLocal, reqBody, headerEntries)
      return
    }

    // Map Remote: retarget upstream
    let upstreamHost = host
    let upstreamPort = port
    let upstreamScheme: 'http' | 'https' = scheme
    const mapRemote = this.env.rules.findMapRemote(match)
    if (mapRemote) {
      t.mapRemoteOriginalURL = url
      const destination = mapRemoteDestination(mapRemote, url)
      if (destination) { upstreamScheme = destination.scheme; upstreamHost = destination.host; upstreamPort = destination.port; urlPath = destination.path }
      this.env.capture.update(t.id, { edited: { requestEdited: true, responseEdited: false, mapLocal: false, mapRemote: true } })
    }

    // Script-driven retarget (request.scheme/host/port, e.g. the Redirect to
    // Another Host template) wins over Map Remote; Host header follows the
    // new target like a breakpoint retarget does
    if (scriptUrl) {
      const sp = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(scriptUrl)
      if (sp) {
        upstreamScheme = sp[1] as 'http' | 'https'
        upstreamHost = sp[2]
        upstreamPort = sp[3] ? parseInt(sp[3], 10) : upstreamScheme === 'https' ? 443 : 80
        urlPath = sp[4] || '/'
        url = scriptUrl
        match.host = upstreamHost
        match.port = upstreamPort
        match.path = urlPath
        match.scheme = upstreamScheme
        if (!scriptPreserveHostHeader) headerEntries = headerEntries.filter((h) => h.name.toLowerCase() !== 'host')
        const hostVal = !isDefaultPortFor(upstreamScheme, upstreamPort) ? `${upstreamHost}:${upstreamPort}` : upstreamHost
        if (!scriptPreserveHostHeader) headerEntries.push({ name: 'Host', value: hostVal })
        t.request.host = upstreamHost
        t.request.port = upstreamPort
        t.request.scheme = upstreamScheme
        t.request.path = urlPath
        this.env.capture.appendNote(t.id, `script retarget -> ${upstreamScheme}://${upstreamHost}:${upstreamPort}${urlPath}`)
        this.env.capture.update(t.id, { request: t.request })
      }
    }
    if (scriptMethod) {
      method = scriptMethod
      t.request.method = scriptMethod
    }

    // Rewrite rules: request-direction actions (query-param actions rewrite the URL)
    let rwHeaders = headerEntries
    let rwBody = reqBody
    const rwReq = this.env.rules.applyRewriteRequest(url, rwHeaders, rwBody)
    if (rwReq.changed) {
      rwHeaders = rwReq.headers
      rwBody = rwReq.body
      if (rwReq.url) {
        url = rwReq.url
        const rp = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(url)
        if (rp) {
          urlPath = rp[4] || '/'
          match.path = urlPath
          match.host = rp[2]
          match.port = rp[3] ? parseInt(rp[3], 10) : match.port
          host = rp[2]
        }
      }
      t.request.headers = rwHeaders
      t.request.path = urlPath
      t.request.host = host
      this.env.capture.setRequestBody(t.id, rwBody.length > 0 ? toBase64(rwBody) : undefined, rwBody.length)
      this.env.capture.update(t.id, { request: t.request, edited: this.editedPatch(t.id, { requestEdited: true }) })
    }

    // Request breakpoint (after block / map-local / map-remote, before forwarding)
    let bpHeaders = rwHeaders
    let bpBody = rwBody
    if (this.env.hooks.resolveBreakpointRequest) {
      const paused = await this.env.hooks.resolveBreakpointRequest(t, bpHeaders, bpBody)
      if (!paused) {
        this.env.capture.setState(t.id, 'failure')
        res.destroy()
        return
      }
      if (isHookRefuse(paused)) {
        // skip the upstream entirely, answer with the requested status
        const body = Buffer.from(paused.message)
        this.env.capture.update(t.id, {
          response: {
            status: paused.status,
            statusMessage: 'Refused',
            httpVersion: req.httpVersion,
            headers: [{ name: 'Content-Type', value: 'text/plain' }],
            body: toBase64(body),
            bodySize: body.length
          }
        })
        this.env.capture.appendNote(t.id, `breakpoint refuse -> ${paused.status}`)
        this.env.capture.setState(t.id, 'complete')
        if (!res.headersSent) {
          res.writeHead(paused.status, { 'content-type': 'text/plain', 'content-length': body.length })
          res.end(body)
        } else {
          res.destroy()
        }
        return
      }
      bpHeaders = paused.headers
      bpBody = paused.body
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
          // keep the Host header aligned with the new target
          bpHeaders = bpHeaders.filter((h) => h.name.toLowerCase() !== 'host')
          const hostVal = upstreamPort && !isDefaultPortFor(upstreamScheme, upstreamPort) ? `${upstreamHost}:${upstreamPort}` : upstreamHost
          bpHeaders.push({ name: 'Host', value: hostVal })
          t.request.path = urlPath
          t.request.host = upstreamHost
          t.request.port = upstreamPort
          t.request.scheme = upstreamScheme
          this.env.capture.appendNote(t.id, `breakpoint retarget -> ${paused.url}`)
        }
      }
      if (paused.method) {
        effectiveMethod = paused.method.toUpperCase()
        t.request.method = effectiveMethod
        match.method = effectiveMethod
        this.env.capture.appendNote(t.id, `breakpoint method -> ${effectiveMethod}`)
      }
      this.env.capture.update(t.id, { request: { ...t.request, headers: bpHeaders, body: bpBody.length > 0 ? toBase64(bpBody) : undefined, bodySize: bpBody.length } })
    }

    // No caching
    const noCache = this.env.rules.isNoCache(match)
    let outHeaders = bpHeaders.filter((h) => !isHopHeader(h.name))
    if (noCache) outHeaders = this.env.rules.applyNoCache(outHeaders, 'request')

    // Latency conditions (delay + jitter before the request goes out)
    const latency = this.env.rules.findLatency(host, port)
    await applyRequestDelay(latency)

    // Build upstream request
    const finalHeaders = outHeaders
    const finalBody = bpBody
    const finalPath = urlPath
    timing.mark('Request Processing')

    const deps = this.upstreamDeps()
    const upstreamReq = {
      method: effectiveMethod,
      headers: finalHeaders,
      body: finalBody,
      preserveHostHeader: scriptPreserveHostHeader ?? mapRemote?.preserveHostHeader,
      host: upstreamHost,
      port: upstreamPort,
      scheme: upstreamScheme,
      path: finalPath,
      httpVersion: req.httpVersion,
      clientHttpVersion: req.httpVersion,
      requestBandwidthBytesPerSec: latency?.requestBandwidthBytesPerSec
    }

    await this.respond(t, res, deps, upstreamReq, req, match, url, effectiveMethod, scripts, latency, timing, contentType)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.env.capture.update(t.id, { error: message }); this.env.capture.setState(t.id, 'failure')
      if (!res.destroyed && !res.headersSent) { for (const name of res.getHeaderNames()) res.removeHeader(name); res.writeHead(502, { 'content-type':'text/plain' }); res.end('OpenProxyman: request failed - ' + message) } else res.destroy()
    }

  }

  /** Shared tail: send upstream, stream or buffer the response, error handling. */
  private async respond(
    t: Transaction,
    res: ServerResponse,
    deps: UpstreamDeps,
    upstreamReq: RelayUpstreamRequest,
    clientReq: IncomingMessage,
    match: UrlMatchInput,
    url: string,
    effectiveMethod: string,
    scripts: ScriptRunner | undefined,
    latency: LatencyCondition | undefined,
    timing: TimingTracker,
    requestContentType?: string
  ): Promise<void> {
    // Streaming is possible unless something needs the full response BODY:
    // body-touching rewrite actions, response breakpoint rule, onBeforeResponse
    // scripts. Header/status-only rewrites stay on the streaming path (they are
    // applied to the response head) — buffering there truncated large bodies at
    // the capture cap.
    const canStream =
      !this.env.rules.needsResponseBodyBuffering(match) &&
      !this.env.breakpoint?.matchResponse(url, effectiveMethod, Buffer.isBuffer(upstreamReq.body) ? upstreamReq.body : undefined) &&
      !scripts?.hasResponseScripts()
    const rewriteHead = canStream && this.env.rules.hasHeaderOnlyResponseRewrite(match)

    try {
      if (canStream) {
        await this.streamResponse(t, res, deps, upstreamReq, url, rewriteHead, latency, timing, requestContentType)
      } else {
        await this.bufferedResponse(t, res, deps, upstreamReq, url, effectiveMethod, scripts, latency, timing, requestContentType)
      }
    } catch (err) {
      const message = (err as Error).message ?? 'upstream error'
      this.env.capture.update(t.id, { error: message })
      this.env.capture.setState(t.id, 'failure')
      try {
        clientReq.destroy()
      } catch {
        /* ignore */
      }
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end(`OpenProxyman: upstream error - ${message}`)
      } else {
        res.destroy()
      }
    }
  }

  /** Streaming path: pipe raw wire bytes to the client, decode in parallel for capture. */
  private async streamResponse(
    t: Transaction,
    res: ServerResponse,
    deps: UpstreamDeps,
    upstreamReq: RelayUpstreamRequest,
    url: string,
    rewriteHead: boolean,
    latency: LatencyCondition | undefined,
    timing: TimingTracker,
    requestContentType?: string
  ): Promise<void> {
    const up = await openUpstreamStream(deps, upstreamReq, t, {})
    const { head } = up
    timing.adopt(up.tracker)

    // Header-only rewrite rules are applied to the streamed head; the body
    // keeps streaming raw wire bytes untouched.
    let outStatus = head.status || 502
    let outHeadEntries = head.headers
    if (rewriteHead) {
      const applied = this.env.rules.applyRewriteResponseHead(url, head.status, head.statusMessage, head.headers)
      if (applied.changed) {
        outStatus = applied.status
        outHeadEntries = applied.headers
        this.env.capture.update(t.id, { edited: this.editedPatch(t.id, { responseEdited: true }) })
        this.env.capture.appendNote(t.id, `response header rewrite applied while streaming (status ${outStatus})`)
      }
    }

    // Write the response head through to the client (raw passthrough + optional
    // header rewrite). The upstream content-length is kept when known: raw wire
    // bytes are forwarded 1:1, so the framing stays exact (no re-chunking).
    outHeadEntries = appendToolHeaders(this.env, t.id, outHeadEntries)
    const outHeaders: Record<string, string | string[]> = {}
    for (const h of outHeadEntries) {
      const lower = h.name.toLowerCase()
      if (isHopHeader(h.name)) continue
      if (lower === 'transfer-encoding' || lower === 'content-length') continue
      if (outHeaders[h.name] !== undefined) {
        const prev = outHeaders[h.name]
        outHeaders[h.name] = Array.isArray(prev) ? [...prev, h.value] : [prev, h.value]
      } else {
        outHeaders[h.name] = h.value
      }
    }
    if (head.rawSize) outHeaders['Content-Length'] = String(head.rawSize)
    res.writeHead(outStatus, outHeaders)

    const respContentType = outHeadEntries.find((h) => h.name.toLowerCase() === 'content-type')?.value
    this.env.capture.beginRawBody(t.id)
    this.env.capture.update(t.id, {
      response: {
        status: outStatus,
        statusMessage: head.statusMessage,
        httpVersion: head.httpVersion,
        headers: outHeadEntries,
        bodySize: 0,
        incomplete: true
      },
      contentType: respContentType ?? requestContentType
    })

    // Decode branch: upstream(raw) -> decoder -> capture (best-effort)
    const branch = openCaptureBranch(head.contentEncoding, (decoded) => this.env.capture.appendRawBody(t.id, 'response', decoded), (() => { this.env.capture.markBodyIncomplete(t.id, 'response', 'Capture decompression failed or decode queue exceeded its limit'); this.env.capture.appendNote(t.id, 'Capture decompression failed; full export is unavailable') })
    )

    const throttler = new ResponseThrottler(latency)
    let bytesOnWire = 0
    let aborted = false
    const abort = (reason: string): void => {
      if (aborted) return
      aborted = true
      throttler.stopBackpressure()
      this.env.capture.appendNote(t.id, reason)
      up.abort()
      res.destroy()
      this.env.capture.update(t.id, { error: reason })
      this.env.capture.setState(t.id, 'failure')
    }
    throttler.onAbort = (reason) => abort(reason)
    // A client that stops reading must stop the upstream read: without this the
    // write queue's promise chain grew without bound while the upstream poured
    // data in (64 MiB buffered behind a paused client).
    throttler.onBackpressure = (paused) => {
      if (aborted) return
      if (paused) up.stream.pause()
      else up.stream.resume()
    }

    up.stream.on('data', (chunk: Buffer) => {
      if (aborted || res.destroyed) return
      bytesOnWire += chunk.length
      branch.write(chunk)
      void throttler.write(res, chunk)
    })
    up.stream.on('end', () => {
      if (aborted) return
      // The decoder flushes asynchronously: committing the capture before the
      // final decoded bytes arrive stored gzip bodies as empty/0-byte records
      // (detail view composed on the fly and looked fine; CLI exports saw 0B).
      void branch.end().then(() => {
        throttler.finish(res, () => {
          this.env.capture.finishRawBody(t.id, 'response')
          timing.mark('Content Download')
          this.env.capture.appendNote(t.id, `upstream ${upstreamReq.scheme.toUpperCase()} ${upstreamReq.clientHttpVersion === '2.0' ? 'h2' : 'http/1.1'} to ${upstreamReq.host}:${upstreamReq.port} streamed ${bytesOnWire}B`)
          this.setTiming(t.id, timing)
          this.env.capture.setState(t.id, 'complete')
        })
      })
    })
    up.stream.on('error', (err: Error) => {
      if (aborted) return
      const message = err.message ?? 'upstream stream error'
      this.env.capture.update(t.id, { error: message })
      this.env.capture.setState(t.id, 'failure')
      res.destroy()
    })
    res.on('close', () => {
      branch.abort()
      if (!aborted) throttler.stopBackpressure()
      up.abort()
    })
  }

  /** Buffered path: full response, then rewrite -> scripts -> breakpoint -> write-back. */
  private async bufferedResponse(
    t: Transaction,
    res: ServerResponse,
    deps: UpstreamDeps,
    upstreamReq: RelayUpstreamRequest,
    url: string,
    method: string,
    scripts: ScriptRunner | undefined,
    latency: LatencyCondition | undefined,
    timing: TimingTracker,
    requestContentType?: string
  ): Promise<void> {
    const resp = await forwardBuffered(deps, upstreamReq, t, {})
    timing.adopt(resp.tracker)

    // Safety cap refusal: the buffered path only exists because a body-touching
    // tool needs the whole response in memory. Past the cap the body would be
    // silently truncated while still answering 200 — refuse loudly instead.
    if (resp.truncated) {
      const message = `response body exceeds the buffered-forward safety cap (32 MiB); refused rather than sending a truncated response`
      this.env.capture.appendNote(t.id, message)
      this.env.capture.update(t.id, { error: message })
      timing.mark('Content Download')
      this.setTiming(t.id, timing)
      this.env.capture.setState(t.id, 'failure')
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain', 'x-openproxyman-truncated': 'true' })
        res.end(`OpenProxyman: ${message}`)
      } else {
        res.destroy()
      }
      return
    }

    let rStatus = resp.head.status
    let rMessage = resp.head.statusMessage
    let rHeaders = resp.head.headers
    let rBody = resp.bodyDecoded

    // Rewrite rules: response-direction actions (buffering was forced for these)
    const rwResp = this.env.rules.applyRewriteResponse(url, rStatus, rMessage, rHeaders, rBody)
    if (rwResp.changed) {
      rStatus = rwResp.status
      rMessage = rwResp.statusMessage
      rHeaders = rwResp.headers
      rBody = rwResp.body
      this.env.capture.update(t.id, { edited: this.editedPatch(t.id, { responseEdited: true }) })
    }

    // Scripting: onBeforeResponse (before breakpoint pause)
    if (scripts && scripts.hasScripts()) {
      const out = await scripts.runBeforeResponse({
        ...await scriptRequest(this.env.capture, t),
        flow: scriptFlow(this.env.capture.get(t.id) ?? t),
        method,
        url,
        headers: rHeaders,
        body: rBody,
        status: rStatus,
        statusMessage: rMessage
      })
      applyScriptStyle(this.env.capture, t.id, out.style)
      for (const line of out.logs) this.env.capture.appendNote(t.id, `script: ${line}`)
      if (out.errors.length) this.env.capture.appendNote(t.id, `script errors: ${out.errors.join('; ')}`)
      if (out.ran) {
        rStatus = out.status
        rMessage = out.statusMessage
        rHeaders = out.headers
        rBody = out.body
        if (out.bodyFilePath) {
          // response.bodyFilePath: use a local file as the body (Map Local File)
          try {
            rBody = await readScriptBody(out.bodyFilePath)
          } catch {
            this.env.capture.appendNote(t.id, `Map Local File: ${out.bodyFilePath} doesn't exist`)
          }
        }
        if (out.customTabs) {
          const prev = this.env.capture.get(t.id)?.customTabData
          t.customTabData = { ...prev, response: { ...prev?.response, ...out.customTabs } }
        }
        this.env.capture.update(t.id, { tools: this.toolsPatch(t.id, { scripted: true }) })
      }
    }

    if (this.env.hooks.resolveBreakpointResponse) {
      const paused = await this.env.hooks.resolveBreakpointResponse(t, rStatus, rMessage, rHeaders, rBody)
      if (paused) {
        if (isHookRefuse(paused)) {
          // discard the upstream response, answer with the requested status
          rStatus = paused.status
          rMessage = paused.message
          rHeaders = [{ name: 'Content-Type', value: 'text/plain' }]
          rBody = Buffer.from(paused.message)
          this.env.capture.appendNote(t.id, `breakpoint refuse -> ${rStatus}`)
          const refusedWb = { body: rBody, contentEncoding: '', passthrough: false }
          const refusedHeadersOut: Record<string, string | string[]> = {
            'content-type': 'text/plain',
            'content-length': String(refusedWb.body.length)
          }
          this.env.capture.update(t.id, {
            response: {
              status: rStatus,
              statusMessage: rMessage,
              httpVersion: resp.head.httpVersion,
              headers: rHeaders,
              body: toBase64(refusedWb.body),
              bodySize: refusedWb.body.length
            }
          })
          timing.mark('Content Download')
          this.setTiming(t.id, timing)
          this.env.capture.setState(t.id, 'complete')
          res.writeHead(rStatus, refusedHeadersOut)
          res.end(refusedWb.body)
          return
        }
        rStatus = paused.status
        rMessage = paused.message
        rHeaders = paused.headers
        rBody = paused.body
      }
    }

    // Write-back encoding: untouched bodies keep their wire bytes + headers
    rHeaders = appendToolHeaders(this.env, t.id, rHeaders)
    const wb = writeBackBody(resp.bodyRaw, resp.bodyDecoded, rBody, resp.head.contentEncoding)
    // Capture the decoded representation; forward write-back encoded bytes.
    const storedBody = rBody
    const respHeadersOut: Record<string, string | string[]> = {}
    for (const h of rHeaders) {
      const lower = h.name.toLowerCase()
      if (isHopHeader(h.name)) continue
      if (lower === 'transfer-encoding' || lower === 'content-length') continue
      if (lower === 'content-encoding' && wb.contentEncoding === '') continue
      if (respHeadersOut[h.name] !== undefined) {
        const prev = respHeadersOut[h.name]
        respHeadersOut[h.name] = Array.isArray(prev) ? [...prev, h.value] : [prev, h.value]
      } else {
        respHeadersOut[h.name] = h.value
      }
    }
    respHeadersOut['content-length'] = String(wb.body.length)

    const respContentType = rHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value
    this.env.capture.update(t.id, {
      response: {
        status: rStatus,
        statusMessage: rMessage,
        httpVersion: resp.head.httpVersion,
        headers: rHeaders,
        body: storedBody.length > 0 ? toBase64(storedBody) : undefined,
        bodySize: resp.rawSize || wb.body.length
      },
      contentType: respContentType ?? requestContentType
    })
    timing.mark('Content Download')
    this.setTiming(t.id, timing)
    this.env.capture.setState(t.id, 'complete')
    this.env.capture.appendNote(t.id, `upstream ${upstreamReq.scheme.toUpperCase()} ${resp.head.httpVersion === '2.0' ? 'h2' : 'http/1.1'} to ${upstreamReq.host}:${upstreamReq.port} in ${resp.tracker.entries.reduce((a, e) => a + e.duration, 0)}ms, ${resp.rawSize}B`)

    res.writeHead(rStatus, respHeadersOut)
    await writeBodyPaced(res, wb.body, latency)
  }

  private setTiming(id: string, timing: TimingTracker): void {
    this.env.capture.update(id, { timing: timing.snapshot() })
  }

  private editedPatch(id: string, patch: Partial<{ requestEdited: boolean; responseEdited: boolean; mapLocal: boolean; mapRemote: boolean }>): { requestEdited: boolean; responseEdited: boolean; mapLocal: boolean; mapRemote: boolean } {
    const prev = this.env.capture.get(id)?.edited
    return {
      requestEdited: patch.requestEdited ?? prev?.requestEdited ?? false,
      responseEdited: patch.responseEdited ?? prev?.responseEdited ?? false,
      mapLocal: patch.mapLocal ?? prev?.mapLocal ?? false,
      mapRemote: patch.mapRemote ?? prev?.mapRemote ?? false
    }
  }

  private async serveMapLocal(t: Transaction, res: ServerResponse, match: UrlMatchInput, rule: import('../shared/protocol').MapLocalRule, requestBody: Buffer, requestHeaders: HeaderEntry[]): Promise<void> {
    const response = mapLocalResponse(rule, match.path, readMapLocal)
    if (!response.ok) {
      this.env.capture.update(t.id, { error: response.message }); this.env.capture.setState(t.id, 'failure')
      res.writeHead(response.status, { 'content-type': 'text/plain' }); res.end(response.message); return
    }
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    res.once('close', abort)
    try { await delayMapLocal(this.env, controller.signal) } catch { return } finally { res.off('close', abort) }
    if (res.destroyed) return
    const prepared = await processLocalResponse(this.env, t, {status:response.status,statusMessage:response.statusMessage || 'Map Local',headers:response.headers,body:response.data},requestBody,requestHeaders)
    if (!prepared) { this.env.capture.setState(t.id,'failure'); res.destroy(); return }
    const headers = [...prepared.headers, ...(this.env.settings?.appendToolHeaders === false ? [] : [{ name: 'X-OpenProxyman-Map-Local', value: response.resolvedPath }])]
    this.env.capture.update(t.id, { response: { status: prepared.status, statusMessage: prepared.statusMessage, httpVersion: '1.1', headers, body: toBase64(prepared.body), bodySize: prepared.body.length }, contentType: headers.find((h) => h.name.toLowerCase() === 'content-type')?.value, edited: { requestEdited: false, responseEdited: true, mapLocal: true, mapRemote: false } })
    this.env.capture.setResponseBody(t.id, prepared.body)
    for (const header of headers) if (!isHopHeader(header.name)) { const values = headers.filter(item => item.name.toLowerCase() === header.name.toLowerCase()).map(item => item.value); res.setHeader(header.name, values.length > 1 ? values : header.value) }
    if (prepared.statusMessage) res.statusMessage = prepared.statusMessage
    res.writeHead(prepared.status); res.end(prepared.body)
    this.env.capture.setState(t.id, 'complete')
  }

  /** Execute a standalone request (compose / repeat). */
  async executeStandalone(opts: { method: string; url: string; headers: HeaderEntry[]; body?: string; bodyBase64?: string; useProxy?: boolean; port?: number; host?: string; timeoutMs?: number; signal?: AbortSignal; followRedirects?: boolean }): Promise<{ transaction: Transaction }> {
    let current = { ...opts }
    const lifetime = new AbortController()
    const abort = (): void => lifetime.abort(opts.signal?.reason ?? new Error('Request stopped'))
    opts.signal?.addEventListener('abort', abort, { once: true })
    if (opts.signal?.aborted) abort()
    const timer = opts.timeoutMs && opts.timeoutMs > 0 ? setTimeout(() => lifetime.abort(new Error(`Connection Timeout! Please double check your URL. (timeout after ${opts.timeoutMs}ms)`)), opts.timeoutMs) : undefined
    try {
      for (let hop = 0; ; hop++) {
        const result = await this.executeSingle({ ...current, signal: lifetime.signal, timeoutMs: 0 })
        const response = result.transaction.response
        const location = response?.headers.find(h => h.name.toLowerCase() === 'location')?.value
        if (!opts.followRedirects || !response || ![301, 302, 303, 307, 308].includes(response.status) || !location) return result
        if (hop >= 10) { result.transaction.error = 'Too many redirects (maximum 10)'; result.transaction.state = 'failure'; return result }
        const previous = new URL(current.url)
        const next = new URL(location, previous)
        if (!['http:', 'https:'].includes(next.protocol)) throw new Error('Invalid redirect URL')
        let headers = current.headers.filter(h => h.name.toLowerCase() !== 'host')
        if (previous.origin !== next.origin) headers = headers.filter(h => !['authorization', 'cookie', 'proxy-authorization'].includes(h.name.toLowerCase()))
        const dropBody = response.status === 303 && current.method.toUpperCase() !== 'HEAD' || [301, 302].includes(response.status) && current.method.toUpperCase() === 'POST'
        current = { ...current, url: next.href, headers: dropBody ? headers.filter(h => !['content-type', 'content-length'].includes(h.name.toLowerCase())) : headers,
          ...(dropBody ? { method: 'GET', body: undefined, bodyBase64: undefined } : {}) }
      }
    } finally {
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', abort)
    }
  }

  private async executeSingle(opts: { method: string; url: string; headers: HeaderEntry[]; body?: string; bodyBase64?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<{ transaction: Transaction }> {
    const parsed = new URL(opts.url)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid URL')
    const scheme = parsed.protocol.slice(0, -1) as 'http' | 'https'
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const port = parsed.port ? Number(parsed.port) : scheme === 'https' ? 443 : 80
    const urlPath = parsed.pathname + parsed.search
    const body = opts.bodyBase64 ? Buffer.from(opts.bodyBase64, 'base64') : opts.body ? Buffer.from(opts.body, 'utf8') : Buffer.alloc(0)

    const t = this.env.capture.createTransaction({
      scheme,
      contentType: opts.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value,
      client: { processName: 'OpenProxyman' },
      request: {
        method: opts.method.toUpperCase(),
        path: urlPath,
        scheme,
        host,
        port,
        httpVersion: '1.1',
        headers: opts.headers,
        body: body.length > 0 ? toBase64(body) : undefined,
        bodySize: body.length
      }
    })
    this.env.capture.setState(t.id, 'active')

    const controller = new AbortController()
    const abort = (): void => controller.abort(opts.signal?.reason ?? new Error('Request stopped'))
    opts.signal?.addEventListener('abort', abort, { once: true })
    if (opts.signal?.aborted) abort()
    const timeout = opts.timeoutMs && opts.timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`timeout after ${opts.timeoutMs}ms`)), opts.timeoutMs) : undefined
    try {
    const forward = forwardBuffered(this.upstreamDeps(), {
      signal: controller.signal,
      method: opts.method.toUpperCase(),
      headers: opts.headers,
      body,
      host,
      port,
      scheme,
      path: urlPath
    }, t, {})
      const resp = await forward
      if (resp.truncated) {
        const message = 'response body exceeds the buffered-forward safety cap (32 MiB); refused'
        this.env.capture.update(t.id, { error: message })
        this.env.capture.appendNote(t.id, message)
        this.env.capture.setState(t.id, 'failure')
      } else {
        this.env.capture.update(t.id, {
          response: {
            status: resp.head.status,
            statusMessage: resp.head.statusMessage,
            httpVersion: resp.head.httpVersion,
            headers: resp.head.headers,
            body: resp.bodyDecoded.length > 0 ? toBase64(resp.bodyDecoded) : undefined,
            bodySize: resp.rawSize
          },
          timing: resp.tracker.snapshot(),
          contentType: resp.head.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value
        })
        this.env.capture.setState(t.id, 'complete')
      }
    } catch (err) {
      this.env.capture.update(t.id, { error: controller.signal.aborted ? (controller.signal.reason as Error).message : (err as Error).message })
      this.env.capture.setState(t.id, 'failure')
    }
    if (timeout) clearTimeout(timeout)
    opts.signal?.removeEventListener('abort', abort)
    const result = this.env.capture.get(t.id)!
    return { transaction: result }
  }
}

/* ------------------------------------------------------------------ */
/* Streaming helpers                                                   */
/* ------------------------------------------------------------------ */

/** Minimal client sink shared by http/1.1 responses and h2 streams (paced writes target either). */
export interface PacedSink {
  write(chunk: Buffer): boolean
  readonly destroyed: boolean
  once(event: string, listener: () => void): unknown
  off(event: string, listener: () => void): unknown
}

/** Resolve once the sink's write buffer has drained (or the sink closed). */
export function waitForDrain(sink: PacedSink): Promise<void> {
  return new Promise<void>((resolve) => {
    if (sink.destroyed) return resolve()
    const done = (): void => {
      sink.off('drain', done)
      sink.off('close', done)
      sink.off('error', done)
      resolve()
    }
    sink.once('drain', done)
    sink.once('close', done)
    sink.once('error', done)
  })
}

/**
 * Response write pacing: bandwidth cap (+ random fluctuation) + chunk pauses + loss/disconnect simulation.
 * Chunks flush through a FIFO promise chain, so concurrent write() calls land strictly in arrival
 * order (per-chunk sleeps no longer race each other into reordering), and a false return from
 * sink.write() backs off until 'drain' instead of ballooning memory on slow clients.
 */
class ResponseThrottler {
  onAbort: (reason: string) => void = () => undefined
  /** fires with true when the client cannot keep up — pause the upstream read */
  onBackpressure: (paused: boolean) => void = () => undefined
  private disconnectedAt: number | null = null
  /** tail of the serial write queue: every queued chunk chains onto it */
  private queueTail: Promise<void> = Promise.resolve()
  /** queued-bytes watermarks driving onBackpressure */
  private watermark = new WriteWatermark(4 * 1024 * 1024, 1 * 1024 * 1024, (paused) => this.onBackpressure(paused))
  private stopped = false

  constructor(private latency?: LatencyCondition) {
    if (latency?.disconnectAfterMs && latency.disconnectAfterMs > 0) {
      this.disconnectedAt = Date.now() + latency.disconnectAfterMs
    }
  }

  /** Stop emitting pause/resume (abort/close paths — the sink is gone). */
  stopBackpressure(): void {
    if (this.stopped) return
    this.stopped = true
    this.watermark.reset()
  }

  private checkDisconnect(): void {
    if (this.disconnectedAt !== null && Date.now() >= this.disconnectedAt) {
      this.onAbort('connection dropped by network condition (disconnectAfterMs)')
      this.disconnectedAt = null
    }
  }

  /** Queue one chunk for paced writing; resolves once it reached the sink (or was dropped). */
  write(res: PacedSink, chunk: Buffer): Promise<void> {
    this.checkDisconnect()
    this.watermark.queued(chunk)
    const run = this.queueTail
      .then(() => this.writeChunk(res, chunk))
      .catch(() => undefined) // keep the FIFO chain alive across failures
      .then(() => {
        this.watermark.settled(chunk)
      })
    this.queueTail = run
    return run
  }

  private async writeChunk(res: PacedSink, chunk: Buffer): Promise<void> {
    this.checkDisconnect()
    const l = this.latency
    if (l?.packetLoss && l.packetLoss > 0 && Math.random() * 100 < l.packetLoss) {
      this.onAbort(`connection dropped by network condition (packetLoss ${l.packetLoss}%)`)
      return
    }
    if (l?.bandwidthBytesPerSec && l.bandwidthBytesPerSec > 0) {
      const ms = (chunk.length / jitteredBandwidth(l.bandwidthBytesPerSec, l.bandwidthJitterPercent)) * 1000
      if (ms > 0) await sleep(ms)
    }
    if (res.destroyed) return
    if (!res.write(chunk)) await waitForDrain(res)
  }

  /** Promise resolving when every chunk queued so far has reached the sink. */
  flushed(): Promise<void> {
    return this.queueTail
  }

  /** Flush tail and invoke done() when all paced bytes have been written. */
  finish(res: PacedSink & { end(cb?: () => void): unknown }, done: () => void): void {
    const l = this.latency
    const pause = l?.chunkPauseMs ?? 0
    void this.flushed().then(() => {
      if (res.destroyed) {
        done()
        return
      }
      if (pause > 0) setTimeout(() => { if (!res.destroyed) res.end(); done() }, pause)
      else { res.end(); done() }
    })
  }
}

/** Paced write of a fully-buffered body (bandwidth cap + chunk pauses). */
async function writeBodyPaced(res: ServerResponse, body: Buffer, latency?: LatencyCondition): Promise<void> {
  const CHUNK = 16 * 1024
  const pause = latency?.chunkPauseMs ?? 0
  const bandwidth = latency?.bandwidthBytesPerSec ?? 0
  if (latency?.packetLoss && latency.packetLoss > 0 && Math.random() * 100 < latency.packetLoss) {
    res.destroy()
    return
  }
  if (latency?.disconnectAfterMs && latency.disconnectAfterMs > 0) {
    setTimeout(() => res.destroy(), latency.disconnectAfterMs)
  }
  if (!pause && !bandwidth) {
    res.end(body.length > 0 ? body : undefined)
    return
  }
  for (let off = 0; off < body.length; off += CHUNK) {
    if (res.destroyed) return
    const chunk = body.subarray(off, Math.min(off + CHUNK, body.length))
    if (bandwidth > 0) await sleep((chunk.length / jitteredBandwidth(bandwidth, latency?.bandwidthJitterPercent)) * 1000)
    if (!res.write(chunk)) await waitForDrain(res) // slow-client backpressure
    if (pause > 0) await sleep(pause)
  }
  res.end()
}

/** Apply random fluctuation to a bandwidth cap (percent, clamped > 0). */
export function jitteredBandwidth(bandwidth: number, jitterPercent?: number): number {
  if (!jitterPercent || jitterPercent <= 0) return bandwidth
  const factor = 1 + (Math.random() * 2 - 1) * (Math.min(90, jitterPercent) / 100)
  return Math.max(1, bandwidth * factor)
}

function isDefaultPortFor(scheme: string, port: number): boolean {
  return (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80)
}

/** Sub-path of `requestPath` relative to a map-local directory pattern. */
function directorySubPath(pattern: string, requestPath: string): string | null {
  const m = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(pattern)
  if (!m) return null
  const patternPath = m[4] ?? '/'
  const starIdx = patternPath.indexOf('*')
  const prefix = starIdx >= 0 ? patternPath.slice(0, starIdx) : patternPath
  let rest = requestPath.startsWith(prefix) ? requestPath.slice(prefix.length) : requestPath.replace(/^\//, '')
  rest = decodeURIComponent(rest)
  rest = rest.replace(/^\/+/, '')
  if (!rest || rest.includes('..') || rest.includes('\\')) return null
  return rest
}

export type MapLocalReadResult =
  | { ok: true; data: Buffer; resolvedPath: string }
  | { ok: false; status: number; message: string; resolvedPath?: string }

/**
 * Resolve + read a map-local target (single file or directory-mapped file).
 * Shared by the HTTP/1.1 relay and the h2 relay.
 */
export function readMapLocal(pattern: string, requestPath: string, filePath: string, isDirectory: boolean): MapLocalReadResult {
  try {
    let resolvedPath = filePath
    if (isDirectory) {
      const sub = directorySubPath(pattern, requestPath)
      if (!sub) throw new Error('cannot derive sub-path from pattern')
      resolvedPath = path.join(filePath, sub)
      if (!resolvedPath.startsWith(path.resolve(filePath))) throw new Error('path escapes map-local directory')
      if (!fs.existsSync(resolvedPath)) {
        return { ok: false, status: 404, message: `Map Local: file not found in directory: ${sub}`, resolvedPath }
      }
    }
    return { ok: true, data: fs.readFileSync(resolvedPath), resolvedPath }
  } catch (err) {
    return { ok: false, status: 500, message: `Map Local failed: ${(err as Error).message}` }
  }
}

function isHopHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'].includes(lower)
}

// Back-compat re-exports (http2.ts and tests import these from http-relay)
export { isHopByHop } from './upstream'

export function guessContentType(ext: string): string {
  const map: Record<string, string> = {
    '.html': 'text/html', '.htm': 'text/html', '.json': 'application/json', '.js': 'text/javascript',
    '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.xml': 'application/xml', '.txt': 'text/plain',
    '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.webp': 'image/webp'
  }
  return map[ext.toLowerCase()] ?? 'application/octet-stream'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Pre-forward delay: latencyMs + uniform jitter in [-jitterMs, +jitterMs]. */
async function applyRequestDelay(latency?: LatencyCondition): Promise<void> {
  if (!latency || latency.latencyMs <= 0) return
  let ms = latency.latencyMs
  if (latency.jitterMs && latency.jitterMs > 0) {
    ms += (Math.random() * 2 - 1) * latency.jitterMs
  }
  if (ms > 0) await sleep(ms)
}
