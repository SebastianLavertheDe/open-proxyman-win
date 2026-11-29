import { formatHost } from '../shared/url'
import { clientTLSIdentityFor } from './client-tls-match'
import { rejectDistrustedServer, assertServerCertificate } from './certificate-policy'
// Unified upstream forwarding shared by the HTTP/1.1 relay, the h2 relay and
// the reverse proxy: DNS override resolution, optional HTTP/2 upgrade (ALPN),
// mTLS client certificates, TLS key logging, chained external proxy
// (HTTP CONNECT + SOCKS5) and phase timing (DNS/connect/TLS/TTFB).
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as http2 from 'node:http2'
import * as tls from 'node:tls'
import * as net from 'node:net'
import * as zlib from 'node:zlib'
import type { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import type { IncomingHttpHeaders } from 'node:http2'
import type { TimingEntry, HeaderEntry, ClientTLSIdentity, ExternalProxyConfig, Transaction } from '@shared/protocol'
import type { TimedResolver } from './dns'
import type { RulesEngine } from './rules'
import { pacCandidates } from './pac-resolver'
import { decodeBodyAsync } from './decode'
import { MAX_BODY_BYTES } from '@shared/limits'
import { connectionsFor, type ConnectionPool } from './connection-pool'
import type { TLSKeyLog } from './tls-keylog'

/** Hop-by-hop headers (connection-scoped) never forwarded upstream. */
export function isHopByHop(name: string): boolean {
  const lower = name.toLowerCase()
  return ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'].includes(lower)
}

export interface UpstreamDeps {
  resolver: TimedResolver
  rules: RulesEngine
  tlsKeyLog?: TLSKeyLog | null
  externalProxy?: ExternalProxyConfig | null
  /** capture note sink (wired by consumers to CaptureStore.appendNote) */
  note?(id: string, message: string): void
}

/**
 * Wildcard pattern match for the external-proxy bypass/include lists
 * (host or host:port values). Semantics mirror rules.matchHost: `*` matches
 * everything and `*.base` covers the bare base domain plus any subdomains,
 * so `*.internal.corp` also bypasses `internal.corp` itself.
 */
function matchWildcard(pattern: string, value: string): boolean {
  if (pattern === '*') return true
  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2)
    return value === base || value.endsWith('.' + base)
  }
  const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
  return re.test(value)
}

/**
 * External-proxy routing decision for a target host (bypass / include lists,
 * optional localhost bypass). Order mirrors Proxyman: bypass list wins, then a
 * non-empty include list gates everything else (empty include = all proxied).
 */
export function externalProxyFor(deps: UpstreamDeps, host: string, port: number): ExternalProxyConfig | null {
  const cfg = deps.externalProxy
  if (!cfg?.enabled) return null
  const h = host.toLowerCase()
  const target = `${h}:${port}`
  const matchList = (list?: string[]): boolean =>
    (list ?? []).some((raw) => {
      const p = raw.trim().toLowerCase()
      if (!p) return false
      return matchWildcard(p, target) || matchWildcard(p, h)
    })
  const isLocalhost = h === 'localhost' || h === '127.0.0.1' || h === '::1'
  if (cfg.alwaysBypassLocalhost === true && isLocalhost) return null
  if (matchList(cfg.bypassList)) return null
  if ((cfg.includeList?.length ?? 0) > 0 && !matchList(cfg.includeList)) return null
  return cfg
}

export async function resolveExternalProxyFor(deps: UpstreamDeps, host: string, port: number, url: string): Promise<ExternalProxyConfig | null> {
  const cfg = externalProxyFor(deps, host, port)
  return cfg ? (await pacCandidates(cfg, url))[0] : null
}

export interface UpstreamRequest {
  preserveHostHeader?: boolean
  method: string
  path: string
  host: string
  port: number
  scheme: 'http' | 'https'
  headers: HeaderEntry[]
  /** Buffered body, or the raw client stream for pass-through requests. */
  body: Buffer | Readable
  /**
   * Content-Length to declare when `body` is a stream (the client's declared
   * value). Ignored when `body` is a Buffer (length is taken from the buffer).
   */
  contentLength?: number
  /** client-side protocol version ('2.0' prefers an h2 upstream) */
  clientHttpVersion?: string
  /** upstream (request-direction) bandwidth cap in bytes/sec */
  requestBandwidthBytesPerSec?: number
  /** Lifetime of the downstream request; cancellation must reach the origin. */
  signal?: AbortSignal
}

export interface UpstreamHead {
  status: number
  statusMessage: string
  httpVersion: string
  headers: HeaderEntry[]
  /** content-encoding exactly as received on the wire */
  contentEncoding: string
  /** content-length from the wire, when present */
  rawSize?: number
}

export interface UpstreamStream {
  head: UpstreamHead
  /** raw (still-encoded) response byte stream */
  stream: Readable
  /** h2 trailers when the upstream sent them (resolves [] for http/1.1) */
  trailers: Promise<HeaderEntry[]>
  tracker: TimingTracker
  abort(): void
}

/** Phase timing recorder: each mark() closes the previous phase. */
export class TimingTracker {
  private t0 = Date.now()
  private last = this.t0
  readonly entries: TimingEntry[] = []

  mark(label: string): void {
    const now = Date.now()
    this.entries.push({ label, start: this.last - this.t0, duration: now - this.last })
    this.last = now
  }

  /** Merge another tracker's finished phases after ours (offset to continue the timeline). */
  adopt(other: TimingTracker): void {
    const base = this.entries.length > 0 ? this.entries[this.entries.length - 1].start + this.entries[this.entries.length - 1].duration : 0
    for (const e of other.snapshot()) {
      this.entries.push({ label: e.label, start: base + e.start, duration: e.duration })
    }
  }

  snapshot(): TimingEntry[] {
    return this.entries.map((e) => ({ ...e }))
  }
}

/* ------------------------------------------------------------------ */
/* mTLS client certificates                                            */
/* ------------------------------------------------------------------ */

interface IdentityMaterial {
  cert: Buffer
  key: Buffer
  passphrase?: string
}

const mtlsMaterials = new Map<string, IdentityMaterial>()
const materialConfigurations = new Map<string, string>()
const materialKeys=new WeakMap<IdentityMaterial,number>(); let materialSequence=0
function materialKey(material:IdentityMaterial|null):string { if(!material) return 'none';if(!materialKeys.has(material))materialKeys.set(material,++materialSequence);return String(materialKeys.get(material)) }

function findClientTLSIdentity(rules: RulesEngine, host: string, port?: number): ClientTLSIdentity | undefined {
  const list = rules.getRules()?.clientTLSIdentities ?? []
  pruneMTLS(list)
  return clientTLSIdentityFor(list,host,port)
}

function pruneMTLS(identities: ClientTLSIdentity[]): void {
  const live = new Set(identities.map((x) => x.id))
  for (const key of [...mtlsMaterials.keys()]) {
    const id = key.replace(/^(agent|material):/, '')
    if (!live.has(id)) {
      mtlsMaterials.delete(key)
      materialConfigurations.delete(key)
    }
  }
}

function loadMaterial(identity: ClientTLSIdentity): IdentityMaterial | null {
  let signature: string
  try { signature = JSON.stringify([identity.certPath, identity.keyPath, identity.passphrase, fs.statSync(identity.certPath).mtimeMs, fs.statSync(identity.keyPath).mtimeMs]) } catch { return null }
  const cached = mtlsMaterials.get('material:' + identity.id)
  if (cached && materialConfigurations.get('material:' + identity.id) === signature) return cached
  try {
    const material: IdentityMaterial = {
      cert: fs.readFileSync(identity.certPath),
      key: fs.readFileSync(identity.keyPath),
      ...(identity.passphrase ? { passphrase: identity.passphrase } : {})
    }
    mtlsMaterials.set('material:' + identity.id, material)
    materialConfigurations.set('material:' + identity.id, signature)
    return material
  } catch {
    return null
  }
}

/** cert/key options for raw tls.connect / http2.connect when an identity matches. */
export function mtlsConnectOptions(deps: UpstreamDeps, host: string, port?: number): IdentityMaterial | null {
  const identity = findClientTLSIdentity(deps.rules, host, port)
  if (!identity) return null
  return loadMaterial(identity)
}

/* ------------------------------------------------------------------ */
/* External proxy tunnels (HTTP CONNECT + SOCKS5)                      */
/* ------------------------------------------------------------------ */

const proxyAuthHeader = (ep: ExternalProxyConfig): string => {
  if (ep.authentication === false || !ep.username) return ''
  const cred = Buffer.from(`${ep.username}:${ep.password ?? ''}`, 'utf8').toString('base64')
  return `Proxy-Authorization: Basic ${cred}\r\n`
}

/**
 * Establish a raw tunnel socket to host:port through the configured external
 * proxy. protocol 'https' wraps the proxy connection in TLS first (TLS to the
 * proxy itself), then speaks HTTP CONNECT / SOCKS5 inside it.
 */
export async function connectViaExternalProxy(ep: ExternalProxyConfig, host: string, port: number, url = `https://${net.isIPv6(host) ? `[${host}]` : host}:${port}/`): Promise<net.Socket> {
  if (ep.pacUrl?.trim()) {
    let failure: unknown
    for (const candidate of await pacCandidates(ep, url)) {
      try {
        if (candidate) return await connectViaExternalProxy(candidate, host, port, url)
        return await new Promise<net.Socket>((resolve, reject) => { const socket = net.connect({ host, port }); socket.once('connect', () => { socket.setTimeout(0); resolve(socket) }); socket.once('error', reject); socket.setTimeout(30000, () => socket.destroy(new Error('connect timeout'))) })
      } catch (error) { failure = error }
    }
    throw failure ?? new Error('PAC connection failed')
  }
  const raw = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host: ep.host, port: ep.port })
    const fail = (err: Error): void => {
      s.destroy()
      reject(err)
    }
    s.setTimeout(30_000, () => fail(new Error('external proxy connect timeout')))
    s.on('error', fail)
    s.on('connect', () => {
      s.setTimeout(0)
      resolve(s)
    })
  })
  const socket =
    ep.protocol === 'https'
      ? await new Promise<net.Socket>((resolve, reject) => {
          const t = tls.connect({ socket: raw, servername: net.isIP(ep.host) ? undefined : ep.host, rejectUnauthorized: false }, () => { try { assertServerCertificate(t,ep.host,ep.port); resolve(t) } catch(error) { t.destroy(error as Error) } })
          rejectDistrustedServer(t,ep.host,ep.port)
          const fail = (err: Error): void => {
            t.destroy()
            reject(new Error(`TLS to external proxy failed: ${err.message}`))
          }
          t.setTimeout(30_000, () => fail(new Error('external proxy TLS timeout')))
          t.on('error', fail)
        })
      : raw
  try {
    return ep.protocol === 'socks5' ? await socks5Handshake(socket, ep, host, port) : await httpConnectHandshake(socket, ep, host, port)
  } catch (err) {
    socket.destroy()
    throw err
  }
}

function httpConnectHandshake(socket: net.Socket, ep: ExternalProxyConfig, host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('error', fail)
      socket.off('end', closed)
      socket.off('close', closed)
      socket.off('timeout', timeout)
      socket.setTimeout(0)
    }
    const fail = (err: Error): void => {
      cleanup()
      socket.destroy()
      reject(err)
    }
    const closed = (): void => fail(new Error('external proxy closed during CONNECT handshake'))
    const timeout = (): void => fail(new Error('external proxy connect timeout'))
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) {
        if (buf.length > 64 * 1024) fail(new Error('external proxy CONNECT response head too large'))
        return
      }
      if (end > 64 * 1024) return fail(new Error('external proxy CONNECT response head too large'))
      const statusLine = buf.subarray(0, end).toString('latin1').split('\r\n')[0]
      if (!/^HTTP\/1\.[01] 200(?:\s|$)/.test(statusLine)) return fail(new Error(`external proxy CONNECT failed: ${statusLine}`))
      // Leave the tunnel paused until its new consumer is attached. The proxy
      // may coalesce origin bytes with the response or send another packet now.
      socket.pause()
      cleanup()
      const rest = buf.subarray(end + 4)
      if (rest.length) socket.unshift(rest)
      resolve(socket)
    }
    socket.on('data', onData)
    socket.once('error', fail)
    socket.once('end', closed)
    socket.once('close', closed)
    socket.setTimeout(30_000, timeout)
    const authority = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${proxyAuthHeader(ep)}\r\n`)
  })
}

function socks5Handshake(socket: net.Socket, ep: ExternalProxyConfig, host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let stage: 'greet' | 'auth' | 'connect' = 'greet'
    let buf = Buffer.alloc(0)
    const cleanup = (): void => {
      socket.off('data', onData)
      socket.off('error', fail)
      socket.off('end', closed)
      socket.off('close', closed)
      socket.off('timeout', timeout)
      socket.setTimeout(0)
    }
    const fail = (err: Error): void => {
      cleanup()
      socket.destroy()
      reject(err)
    }
    const closed = (): void => fail(new Error('SOCKS5 proxy closed during handshake'))
    const timeout = (): void => fail(new Error('SOCKS5 connect timeout'))
    const auth = ep.authentication !== false && !!ep.username
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d])
      if (stage === 'greet') {
        if (buf.length < 2) return
        if (buf[0] !== 5) return fail(new Error('SOCKS5: bad greeting version'))
        const method = buf[1]
        buf = buf.subarray(2)
        if (method === 0x02 && auth) {
          stage = 'auth'
          const user = Buffer.from(ep.username ?? '', 'utf8')
          const pass = Buffer.from(ep.password ?? '', 'utf8')
          if (user.length > 255 || pass.length > 255) return fail(new Error('SOCKS5: credentials exceed 255 bytes'))
          socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]))
        } else if (method === 0x00) {
          stage = 'connect'
          sendConnect()
        } else {
          return fail(new Error('SOCKS5: no acceptable auth method'))
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        if (buf[0] !== 1 || buf[1] !== 0) return fail(new Error('SOCKS5: auth rejected'))
        buf = buf.subarray(2)
        stage = 'connect'
        sendConnect()
      }
      // connect reply: VER REP RSV ATYP ADDR PORT
      if (buf.length < 4) return
      if (buf[0] !== 5 || buf[2] !== 0) return fail(new Error('SOCKS5: invalid connect reply'))
      if (buf[1] !== 0) return fail(new Error(`SOCKS5: connect failed (code ${buf[1]})`))
      let replyLength: number
      if (buf[3] === 1) replyLength = 10
      else if (buf[3] === 4) replyLength = 22
      else if (buf[3] === 3) {
        if (buf.length < 5) return
        if (!buf[4]) return fail(new Error('SOCKS5: empty bound address'))
        replyLength = 7 + buf[4]
      } else return fail(new Error('SOCKS5: invalid address type'))
      if (buf.length < replyLength) return
      socket.pause()
      cleanup()
      const rest = buf.subarray(replyLength)
      if (rest.length) socket.unshift(rest)
      resolve(socket)
    }
    socket.on('data', onData)
    socket.once('error', fail)
    socket.once('end', closed)
    socket.once('close', closed)
    socket.setTimeout(30_000, timeout)
    socket.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]))

    function sendConnect(): void {
      // ATYP=domain: let the SOCKS server resolve the name (fake-ip safe)
      const hostBuf = Buffer.from(host, 'utf8')
      if (!hostBuf.length || hostBuf.length > 255) return fail(new Error('SOCKS5: invalid target host length'))
      const portBuf = Buffer.alloc(2)
      portBuf.writeUInt16BE(port, 0)
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostBuf.length]), hostBuf, portBuf]))
    }
  })
}

/* ------------------------------------------------------------------ */
/* Header shaping + DNS                                                */
/* ------------------------------------------------------------------ */

export function buildUpstreamHeaderObject(req: UpstreamRequest): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const h of req.headers) {
    const key = h.name.toLowerCase()
    if (key === 'host' || isHopByHop(h.name) || key === 'content-length') continue
    const prev = out[h.name]
    out[h.name] = prev !== undefined ? (Array.isArray(prev) ? [...prev, h.value] : [prev, h.value]) : h.value
  }
  out['Host'] = req.preserveHostHeader ? req.headers.find((h) => h.name.toLowerCase() === 'host')?.value || formatHost(req.host) : req.port && !isDefaultPort(req.scheme, req.port) ? `${formatHost(req.host)}:${req.port}` : formatHost(req.host)
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > 0) out['Content-Length'] = String(req.body.length)
  } else if (req.contentLength != null && req.contentLength > 0) {
    out['Content-Length'] = String(req.contentLength)
  }
  // Stream without a declared length falls back to chunked framing (http/1.1).
  return out
}

function isDefaultPort(scheme: string, port: number): boolean {
  return (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80)
}

/** Custom DNS lookup pinning to the resolver result (Node 24 array contract). */
function makeLookup(address: string): NonNullable<https.RequestOptions['lookup']> {
  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void): void => {
    const family = net.isIPv4(address) ? 4 : 6
    if (options?.all) {
      ;(callback as (err: null, records: { address: string; family: number }[]) => void)(null, [{ address, family }])
    } else {
      ;(callback as (err: null, addr: string, fam: number) => void)(null, address, family)
    }
  }) as NonNullable<https.RequestOptions['lookup']>
}

/* ------------------------------------------------------------------ */
/* Open upstream response stream                                       */
/* ------------------------------------------------------------------ */

export interface OpenUpstreamOptions {
  /** try an h2 upstream even when the client spoke HTTP/1.1 */
  preferH2?: boolean
}

/**
 * Open an upstream request and resolve once the response head arrives.
 * The returned raw stream is still content-encoded (bytes as transferred).
 */
export async function openUpstreamStream(deps: UpstreamDeps, req: UpstreamRequest, t: Transaction | null, opts: OpenUpstreamOptions = {}): Promise<UpstreamStream> {
  const config = externalProxyFor(deps, req.host, req.port)
  if (!config?.pacUrl) return openUpstreamCandidate(deps,req,t,opts)
  const candidates = await pacCandidates(config, `${req.scheme}://${formatHost(req.host)}:${req.port}${req.path}`)
  let failure: unknown
  for (const candidate of candidates) {
    req.signal?.throwIfAborted()
    try { return await openUpstreamCandidate({...deps, externalProxy:candidate ?? undefined},req,t,opts) }
    catch (error) {
      failure=error
      const code=(error as NodeJS.ErrnoException).code
      const safeConnectFailure=['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','ENOTFOUND','EAI_AGAIN'].includes(code ?? '') || /^external proxy CONNECT failed/.test(String((error as Error).message))
      if (!safeConnectFailure || !Buffer.isBuffer(req.body) && req.body.readableDidRead) throw error
      deps.note?.(t?.id ?? '', 'PAC proxy connection failed; trying the next candidate')
    }
  }
  throw failure ?? Error('PAC returned no reachable proxy')
}

async function openUpstreamCandidate(
  deps: UpstreamDeps,
  req: UpstreamRequest,
  t: Transaction | null,
  opts: OpenUpstreamOptions = {}
): Promise<UpstreamStream> {
  req.signal?.throwIfAborted()
  const rules = deps.rules.getRules()
  const proxied = externalProxyFor(deps, req.host, req.port) !== null
  const useH2 = req.scheme === 'https' && !proxied && (opts.preferH2 || req.clientHttpVersion === '2.0' || rules?.h2UpstreamEnabled === true)
  const useH2c = req.scheme === 'http' && !proxied && rules?.h2cUpstream === true

  if (useH2 || useH2c) {
    const attempt = { started: false }
    try {
      return await openViaH2(deps, req, t, useH2c, attempt)
    } catch (err) {
      req.signal?.throwIfAborted()
      // Once a stream is opened the origin may have committed a mutation,
      // even if it reset the stream without returning response headers.
      if (attempt.started) throw err
      // Protocol negotiation failed before sending a request: HTTP/1 is safe.
      if (t) deps.note?.(t.id, `h2 upstream failed: ${(err as Error).message}`)
    }
  }
  return openViaHttp1(deps, req, t)
}

/**
 * Hard ceiling for the buffered-forward path. The capture cap (MAX_STORED_BODY)
 * must NEVER truncate what is forwarded to the client — buffering is chosen
 * because something needs the whole body in memory, so the full wire bytes are
 * kept for forwarding and only the stored/decoded copy is capped downstream.
 * Beyond the ceiling the buffered path REFUSES (502 + failure record) instead
 * of silently truncating. OPENPROXYMAN_BUFFERED_FORWARD_CAP overrides the
 * ceiling for tests.
 */
export const MAX_FORWARDED_BUFFER = Number(process.env.OPENPROXYMAN_BUFFERED_FORWARD_CAP) || 32 * 1024 * 1024

/** Fully-buffered convenience wrapper (returns raw + decoded bodies). */
export async function forwardBuffered(
  deps: UpstreamDeps,
  req: UpstreamRequest,
  t: Transaction | null,
  opts: OpenUpstreamOptions = {}
): Promise<{ head: UpstreamHead; bodyRaw: Buffer; bodyDecoded: Buffer; rawSize: number; tracker: TimingTracker; truncated: boolean }> {
  const up = await openUpstreamStream(deps, req, t, opts)
  const chunks: Buffer[] = []
  let received = 0
  await new Promise<void>((resolve, reject) => {
    up.stream.on('data', (chunk: Buffer) => {
      received += chunk.length
      // Forwarding keeps the FULL body; the capture/storage cap is applied by
      // the callers when they store the body (previously everything past
      // MAX_STORED_BODY was dropped here, so enabling a header-only rewrite
      // truncated an 8+ MiB response on the wire).
      if (received > MAX_FORWARDED_BUFFER) {
        reject(new Error(`response body exceeds the buffered-forward safety cap (${Math.round(MAX_FORWARDED_BUFFER / 1024 / 1024)} MiB); refused`))
        up.abort()
        return
      }
      chunks.push(chunk)
    })
    up.stream.on('end', resolve)
    up.stream.on('error', reject)
  })
  up.tracker.mark('Content Download')
  const truncated = received > MAX_FORWARDED_BUFFER
  const bodyRaw = Buffer.concat(chunks)
  const bodyDecoded = truncated ? Buffer.alloc(0) : await decodeBodyAsync(up.head.contentEncoding, bodyRaw)
  return { head: up.head, bodyRaw, bodyDecoded, rawSize: up.head.rawSize || received, tracker: up.tracker, truncated }
}

async function openViaHttp1(deps: UpstreamDeps, req: UpstreamRequest, t: Transaction | null): Promise<UpstreamStream> {
  const tracker = new TimingTracker()
  const ep = await resolveExternalProxyFor(deps, req.host, req.port, `${req.scheme}://${formatHost(req.host)}:${req.port}${req.path}`)
  const headers = buildUpstreamHeaderObject(req)

  let requestOpts: https.RequestOptions
  let pool: ConnectionPool | undefined
  let tunnel: net.Socket | undefined
  let tunnelAgent: http.Agent | undefined
  let requestFn = req.scheme === 'https' ? https.request : http.request

  if (ep) {
    // Chained proxy. TLS targets: CONNECT then TLS-wrap. Plain http via HTTP
    // proxy: absolute-form request line (Proxy-Authorization header). Plain
    // http via SOCKS5: tunneled origin-form.
    if (req.scheme === 'https' || ep.protocol === 'socks5') {
      tunnel = await connectViaExternalProxy(ep, req.host, req.port)
      tracker.mark('Proxy Tunnel')
      const socket = tunnel
      const identity = req.scheme === 'https' ? mtlsConnectOptions(deps, req.host, req.port) : null
      // agent:false creates a default Agent, which ignores a request-level
      // createConnection. Bind a one-shot Agent to this exact tunnel instead.
      tunnelAgent = req.scheme === 'https' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false })
      tunnelAgent.createConnection = (): net.Socket =>
        req.scheme === 'https'
          ? rejectDistrustedServer(tls.connect({ socket, servername: net.isIP(req.host) ? undefined : req.host, rejectUnauthorized: false, ...identity }),req.host,req.port)
          : socket
      requestOpts = {
        host: req.host,
        port: req.port,
        path: req.path,
        method: req.method,
        headers,
        agent: tunnelAgent
      }
    } else {
      requestFn = ep.protocol === 'https' ? https.request : http.request
      headers['Proxy-Authorization'] = proxyAuthHeader(ep).replace('Proxy-Authorization: ', '').replace('\r\n', '')
      requestOpts = {
        host: ep.host,
        port: ep.port,
        path: `http://${formatHost(req.host)}${isDefaultPort('http', req.port) ? '' : ':' + req.port}${req.path}`,
        method: req.method,
        headers,
        agent: false,
        rejectUnauthorized: false,
        servername: net.isIP(ep.host) ? undefined : ep.host
      }
    }
    deps.note?.(t?.id ?? '', `upstream via external proxy ${ep.protocol} ${ep.host}:${ep.port}`)
  } else {
    const resolved = await deps.resolver.resolve(req.host)
    tracker.mark('DNS')
    const lookup = makeLookup(resolved.address)
    const identity = req.scheme === 'https' ? mtlsConnectOptions(deps, req.host, req.port) : null
    pool = connectionsFor(deps.rules)
    const agent = pool.agent(`${req.scheme}:${req.host}:${req.port}:${resolved.address}:${materialKey(identity)}`, () => req.scheme === 'https'
      ? new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 4, timeout: 10_000, rejectUnauthorized: false, lookup, ...identity })
      : new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 4, timeout: 10_000, lookup }))
    requestOpts = {
      host: req.host,
      port: req.port,
      path: req.path,
      method: req.method,
      headers,
      agent
    }
  }

  try { req.signal?.throwIfAborted() }
  catch (error) { tunnel?.destroy(); tunnelAgent?.destroy(); throw error }
  requestOpts.signal = req.signal
  return await new Promise<UpstreamStream>((resolve, reject) => {
    let settled = false
    const settleOnce = (ok: boolean, value?: UpstreamStream, err?: Error): void => {
      if (settled) return
      settled = true
      if (ok && value) resolve(value)
      else reject(err ?? new Error('upstream failed'))
    }

    const releasePool = pool?.hold()
    const release = (): void => { releasePool?.(); tunnelAgent?.destroy(); tunnel?.destroy() }
    let upstreamReq: http.ClientRequest
    try { upstreamReq = requestFn(requestOpts, (upstreamRes: http.IncomingMessage) => {
      tracker.mark('Time To First Byte')
      const contentEncoding = headerValue(upstreamRes.headers['content-encoding'])
      const rawSize = parseInt(headerValue(upstreamRes.headers['content-length']) ?? '0', 10) || 0
      settleOnce(true, {
        head: {
          status: upstreamRes.statusCode ?? 0,
          statusMessage: upstreamRes.statusMessage ?? '',
          httpVersion: upstreamRes.httpVersion,
          headers: flattenHeaders(upstreamRes.rawHeaders, upstreamRes.headers),
          contentEncoding,
          ...(rawSize ? { rawSize } : {})
        },
        stream: upstreamRes,
        trailers: Promise.resolve([]),
        tracker,
        abort: () => upstreamReq.destroy()
      })
    }) } catch (error) { release(); reject(error); return }
    upstreamReq.once('close', release)
    upstreamReq.on('socket', (socket) => {
      // A completed proxy handshake deliberately pauses its tunnel. The
      // HTTP parser is now attached and can safely consume pending bytes.
      if (tunnel) socket.resume()
      if (ep?.protocol === 'https' && req.scheme === 'http') rejectDistrustedServer(socket as tls.TLSSocket,ep.host,ep.port)
      else if (req.scheme === 'https') rejectDistrustedServer(socket as tls.TLSSocket,req.host,req.port)
      upstreamReq.setTimeout(120_000, () => upstreamReq.destroy(new Error('upstream timeout')))
      const connected = (): void => {
        try {
          tracker.mark('Connect')
        } catch {
          /* ignore */
        }
      }
      if (upstreamReq.reusedSocket) tracker.mark('Connect (reused)')
      else socket.once('connect', connected)
      const tlsSocket = socket as tls.TLSSocket
      const secured = (): void => {
        try {
          tracker.mark('TLS Handshake')
        } catch {
          /* ignore */
        }
      }
      const keylog = (line: Buffer): void => {
        deps.tlsKeyLog?.writeLine(line.toString('latin1'))
      }
      tlsSocket.once('secureConnect', secured)
      tlsSocket.on('keylog', keylog)
      upstreamReq.once('close', () => {
        socket.off('connect', connected)
        tlsSocket.off('secureConnect', secured)
        tlsSocket.off('keylog', keylog)
      })
    })
    upstreamReq.on('error', (err: Error) => settleOnce(false, undefined, err))
    void writeRequestBody(upstreamReq, req.body, req.requestBandwidthBytesPerSec)
  })
}

const readySessions = new WeakSet<http2.ClientHttp2Session>()
/** Confirm h2 before consuming a non-replayable upload. A failed ALPN/h2c
 * probe can then fall back to HTTP/1 with the original body still untouched. */
function waitForH2Settings(session: http2.ClientHttp2Session, signal?: AbortSignal): Promise<void> {
  if (readySessions.has(session)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer)
      session.off('remoteSettings', ready)
      session.off('error', failed)
      session.off('close', closed)
      signal?.removeEventListener('abort', cancelled)
      if (error) reject(error)
      else { readySessions.add(session); resolve() }
    }
    const ready = (): void => finish()
    const failed = (error: Error): void => finish(error)
    const closed = (): void => finish(new Error('h2 session closed before settings'))
    const cancelled = (): void => finish(new Error('upstream request cancelled'))
    const timer = setTimeout(() => finish(new Error('h2 negotiation timeout')), 10_000)
    session.once('remoteSettings', ready)
    session.once('error', failed)
    session.once('close', closed)
    signal?.addEventListener('abort', cancelled, { once: true })
    if (signal?.aborted) cancelled()
  })

}

async function openViaH2(deps: UpstreamDeps, req: UpstreamRequest, t: Transaction | null, h2c: boolean, attempt: { started: boolean }): Promise<UpstreamStream> {
  const tracker = new TimingTracker()
  const authority = `${req.scheme}://${formatHost(req.host)}:${req.port}`
  const ep = await resolveExternalProxyFor(deps, req.host, req.port, `${req.scheme}://${formatHost(req.host)}:${req.port}${req.path}`)
  const connectOpts: Record<string, unknown> = { rejectUnauthorized: false }
  let addressKey = ''
  let identityKey = 'none'

  if (ep) {
    const tunnel = await connectViaExternalProxy(ep, req.host, req.port)
    tracker.mark('Proxy Tunnel')
    if (req.scheme === 'https') {
      connectOpts['createConnection'] = () =>
        rejectDistrustedServer(tls.connect({
          socket: tunnel,
          servername: net.isIP(req.host) ? undefined : req.host,
          ALPNProtocols: ['h2'],
          rejectUnauthorized: false
        }),req.host,req.port)
    } else {
      connectOpts['createConnection'] = () => tunnel
    }
    deps.note?.(t?.id ?? '', `h2 upstream via external proxy ${ep.protocol} ${ep.host}:${ep.port}`)
  } else {
    const resolved = await deps.resolver.resolve(req.host)
    addressKey = resolved.address
    tracker.mark('DNS')
    connectOpts['lookup'] = makeLookup(resolved.address)
    const identity = mtlsConnectOptions(deps, req.host, req.port)
    identityKey = materialKey(identity)
    if (identity) {
      connectOpts['cert'] = identity.cert
      connectOpts['key'] = identity.key
      if (identity.passphrase) connectOpts['passphrase'] = identity.passphrase
      deps.note?.(t?.id ?? '', `mTLS client certificate applied (${req.host})`)
    }
  }

  req.signal?.throwIfAborted()
  const lease = connectionsFor(deps.rules).session(`${authority}:${addressKey}:${identityKey}`, () => {
    if (!h2c && !connectOpts['createConnection']) connectOpts['createConnection'] = () => rejectDistrustedServer(tls.connect({...connectOpts,host:req.host,port:req.port,servername:net.isIP(req.host)?undefined:req.host,ALPNProtocols:['h2']} as tls.ConnectionOptions),req.host,req.port)
    const created = http2.connect(authority, h2c ? (connectOpts as http2.ClientSessionOptions) : (connectOpts as http2.SecureClientSessionOptions))
    created.once('connect', () => {
      if (!h2c) (created.socket as tls.TLSSocket).on('keylog', (line: Buffer) => deps.tlsKeyLog?.writeLine(line.toString('latin1')))
    })
    return created
  })
  const session = lease.session
  try { await waitForH2Settings(session, req.signal) }
  catch (error) { lease.release(true); throw error }
  return await new Promise<UpstreamStream>((resolve, reject) => {
    let settled = false
    const settleOnce = (ok: boolean, value?: UpstreamStream, err?: Error): void => {
      if (settled) return
      settled = true
      if (ok && value) {
        resolve(value)
        return
      }
      try {
        lease.release(true)
      } catch {
        /* ignore */
      }
      reject(err ?? new Error('h2 upstream failed'))
    }

    session.setTimeout(120_000)
    const sessionError = (err: Error): void => settleOnce(false, undefined, err)
    session.on('error', sessionError)
    const timeout = (): void => {
      const error = new Error('h2 upstream timeout')
      settleOnce(false, undefined, error)
      // Headers may already have resolved the request. The session still
      // needs to terminate its streams when it subsequently times out.
      session.destroy(error)
    }
    session.once('timeout', timeout)
    const connected = (): void => tracker.mark('Connect')
    if (session.connecting) session.once('connect', connected)
    else tracker.mark('Connect (reused)')

    const headers: Record<string, string | string[]> = {}
    headers[':method'] = req.method
    headers[':path'] = req.path
    headers[':scheme'] = req.scheme
    headers[':authority'] = req.preserveHostHeader ? req.headers.find((h) => h.name.toLowerCase() === 'host')?.value || formatHost(req.host) : req.port && !isDefaultPort(req.scheme, req.port) ? `${formatHost(req.host)}:${req.port}` : formatHost(req.host)
    for (const h of req.headers) {
      const lower = h.name.toLowerCase()
      if (lower === 'host' || isHopByHop(h.name) || lower === 'content-length') continue
      const prev = headers[h.name]
      headers[h.name] = prev !== undefined ? (Array.isArray(prev) ? [...prev, h.value] : [prev, h.value]) : h.value
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > 0) headers['content-length'] = String(req.body.length)
    } else if (req.contentLength != null && req.contentLength > 0) {
      headers['content-length'] = String(req.contentLength)
    }

    let trailersResolve: (h: HeaderEntry[]) => void = () => undefined
    const trailersPromise = new Promise<HeaderEntry[]>((r) => {
      trailersResolve = r
    })

    attempt.started = true
    const upstream = session.request(headers as never)
    upstream.setTimeout(120_000, () => upstream.close(http2.constants.NGHTTP2_CANCEL))
    const cancel = (): void => {
      upstream.close(http2.constants.NGHTTP2_CANCEL)
      lease.release(true)
      settleOnce(false, undefined, new Error('upstream request cancelled'))
    }
    req.signal?.addEventListener('abort', cancel, { once: true })
    upstream.once('close', () => {
      req.signal?.removeEventListener('abort', cancel)
      trailersResolve([])
      settleOnce(false, undefined, new Error('h2 upstream closed before response headers'))
      session.off('error', sessionError)
      session.off('timeout', timeout)
      session.off('connect', connected)
      lease.release(upstream.rstCode !== 0)
    })
    upstream.once('end', () => trailersResolve([]))
    if (req.signal?.aborted) cancel()
    upstream.on('response', (resHeaders: IncomingHttpHeaders) => {
      tracker.mark('Time To First Byte')
      const headEntries = headerEntriesFrom(resHeaders)
      const status = parseInt(String(resHeaders[':status'] ?? '0'), 10) || 0
      const rawSize = parseInt(headerValue(resHeaders['content-length']) ?? '0', 10) || 0
      const head: UpstreamHead = {
        status,
        statusMessage: '',
        httpVersion: '2.0',
        headers: headEntries,
        contentEncoding: headerValue(resHeaders['content-encoding']),
        ...(rawSize ? { rawSize } : {})
      }
      settleOnce(true, {
        head,
        stream: upstream as unknown as Readable,
        trailers: trailersPromise,
        tracker,
        abort: () => {
          try {
            upstream.close(http2.constants.NGHTTP2_CANCEL)
          } catch {
            /* ignore */
          }
          try {
            lease.release(true)
          } catch {
            /* ignore */
          }
        }
      })
    })
    upstream.on('trailers', (tHeaders: IncomingHttpHeaders) => {
      trailersResolve(headerEntriesFrom(tHeaders))
    })
    upstream.on('error', (err: Error) => settleOnce(false, undefined, err))
    void writeRequestBody(upstream, req.body, req.requestBandwidthBytesPerSec)
  })
}

/** Write the request body honoring an optional upstream bandwidth cap. */
async function writeRequestBody(
  req: http.ClientRequest | http2.ClientHttp2Stream,
  body: Buffer | Readable,
  bandwidth?: number
): Promise<void> {
  const out = req as unknown as NodeJS.WritableStream
  try {
    if (!body || (Buffer.isBuffer(body) && body.length === 0)) {
      out.end()
      return
    }
    if (!Buffer.isBuffer(body)) {
      // Pass-through stream: pipe with optional pacing, honoring backpressure.
      if (!bandwidth || bandwidth <= 0) {
        await pipeline(body, out as never)
        return
      }
      for await (const chunk of body) {
        const buf = chunk as Buffer
        await sleep((buf.length / bandwidth) * 1000)
        if (!out.write(buf)) {
          await once(out, 'drain')
        }
      }
      out.end()
      return
    }
    if (!bandwidth || bandwidth <= 0) {
      out.write(body)
      out.end()
      return
    }
    const CHUNK = 16 * 1024
    for (let off = 0; off < body.length; off += CHUNK) {
      const chunk = body.subarray(off, Math.min(off + CHUNK, body.length))
      await sleep((chunk.length / bandwidth) * 1000)
      out.write(chunk)
    }
    out.end()
  } catch {
    try {
      req.destroy()
    } catch {
      /* ignore */
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function headerValue(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v.join(', ')
  return v ?? ''
}

function headerEntriesFrom(headers: IncomingHttpHeaders): HeaderEntry[] {
  const out: HeaderEntry[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':')) continue
    if (Array.isArray(value)) for (const v of value) out.push({ name, value: v })
    else if (value !== undefined) out.push({ name, value })
  }
  return out
}

/** Prefer rawHeaders order/casing; fall back to the parsed object. */
function flattenHeaders(rawHeaders: string[], parsed: IncomingHttpHeaders): HeaderEntry[] {
  if (rawHeaders && rawHeaders.length >= 2) {
    const out: HeaderEntry[] = []
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) out.push({ name: rawHeaders[i], value: rawHeaders[i + 1] })
    return out
  }
  return headerEntriesFrom(parsed)
}

/* ------------------------------------------------------------------ */
/* Write-back encoding helpers                                         */
/* ------------------------------------------------------------------ */

export interface WriteBackBody {
  /** bytes to send to the client */
  body: Buffer
  /** content-encoding header for the client ('' = drop the header) */
  contentEncoding: string
  /** true when the untouched wire bytes are passed straight through */
  passthrough: boolean
}

/**
 * Decide the body bytes + content-encoding for the client write-back.
 * Unmodified responses pass the raw transferred bytes straight through
 * (headers stay consistent); modified bodies are re-encoded with the
 * original encoding when possible, otherwise sent as identity.
 */
export function writeBackBody(rawBody: Buffer, decodedBody: Buffer, finalBody: Buffer, wireEncoding: string): WriteBackBody {
  if (finalBody.equals(decodedBody)) {
    return { body: rawBody.length > 0 ? rawBody : finalBody, contentEncoding: wireEncoding, passthrough: true }
  }
  const enc = wireEncoding.toLowerCase()
  try {
    if (enc.includes('br')) {
      return { body: zlib.brotliCompressSync(finalBody), contentEncoding: wireEncoding, passthrough: false }
    }
    if (enc.includes('gzip') || enc.includes('x-gzip')) {
      return { body: zlib.gzipSync(finalBody), contentEncoding: wireEncoding, passthrough: false }
    }
    if (enc.includes('deflate')) {
      return { body: zlib.deflateSync(finalBody), contentEncoding: wireEncoding, passthrough: false }
    }
    if (enc.includes('zstd')) {
      const compress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync
      if (compress) return { body: compress(finalBody), contentEncoding: wireEncoding, passthrough: false }
    }
  } catch {
    // fall through to identity
  }
  return { body: finalBody, contentEncoding: '', passthrough: false }
}

/** Streaming decode transform for capture (null = identity / unsupported). */
export function captureDecoder(contentEncoding: string): Transform | null {
  const enc = contentEncoding.toLowerCase()
  try {
    if (!enc || enc === 'identity') return null
    if (enc.includes('br')) return zlib.createBrotliDecompress()
    if (enc.includes('gzip') || enc.includes('x-gzip')) return zlib.createGunzip()
    if (enc.includes('deflate')) return zlib.createInflate()
    if (enc.includes('zstd')) {
      const make = (zlib as unknown as { createZstdDecompress?: () => Transform | null }).createZstdDecompress
      if (make) return make()
    }
  } catch {
    return null
  }
  return null
}

/* ------------------------------------------------------------------ */
/* Shared streaming-response pipe pieces (http/1.1 + h2 relays)        */
/* ------------------------------------------------------------------ */

/** Decode branch feeding capture: compressed bodies decompress into capped
 * capture appends; identity bodies are captured as-is. A decoder that fails
 * mid-stream falls back to storing the remaining raw bytes (previously the
 * h2 relay had no identity branch at all, so uncompressed bodies were never
 * captured). */
export interface CaptureBranch {
  write(chunk: Buffer): void
  /** Flush pending decoder output. Resolves only after every decoded byte has
   * been handed to captureChunk — the relays commit the captured body
   * (finishRawBody) AFTER awaiting this, or gzip tails land in the store as
   * empty/0-byte bodies while the detail view (which composes on the fly)
   * still looks complete. */
  end(): Promise<void>
  abort(): void
}

export function openCaptureBranch(
  contentEncoding: string,
  captureChunk: (chunk: Buffer) => void,
  noteDecodeFailed: () => void
): CaptureBranch {
  const decoder = captureDecoder(contentEncoding)
  if (!decoder) {
    return {
      write: captureChunk,
      end: () => Promise.resolve(),
      abort: () => undefined
    }
  }
  let broken = false
  let closed = false
  let aborted = false
  const waiters: Array<() => void> = []
  const markClosed = (): void => {
    if (closed) return
    closed = true
    while (waiters.length) waiters.shift()!()
  }
  decoder.on('data', (chunk: Buffer) => {
    if (broken || aborted) return
    captureChunk(chunk)
  })
  // terminal states are attached up front: the decoder can error/close before
  // the relay calls end() (a mid-stream failure destroys the stream early)
  decoder.once('end', markClosed)
  decoder.once('close', markClosed)
  decoder.on('error', () => {
    // unrecoverable mid-stream: fall back to appending raw bytes
    broken = true
    noteDecodeFailed()
    markClosed()
  })
  return {
    abort(): void {
      aborted = true
      decoder.destroy()
      markClosed()
    },
    write(chunk: Buffer): void {
      if (aborted || (closed && !broken)) return
      if (broken) captureChunk(chunk)
      else {
        decoder.write(chunk)
        if (decoder.writableLength > 4 * 1024 * 1024) {
          aborted = true
          decoder.destroy()
          noteDecodeFailed()
          markClosed()
        }
      }
    },
    end(): Promise<void> {
      if (broken || closed) return Promise.resolve()
      return new Promise((resolve) => {
        if (closed || broken) {
          resolve()
          return
        }
        let settled = false
        let guard: NodeJS.Timeout | undefined
        const done = (): void => {
          if (!settled) {
            settled = true
            if (guard) clearTimeout(guard)
            const index = waiters.indexOf(done)
            if (index >= 0) waiters.splice(index, 1)
            resolve()
          }
        }
        waiters.push(done)
        // safety: never wedge the completion path on a stuck transform
        guard = setTimeout(done, 5000)
        guard.unref?.()
        try {
          decoder.end()
        } catch {
          done()
        }
      })
    }
  }
}

/**
 * Backpressure watermarks shared by every streaming response path: a client
 * that stops reading must stop the upstream read instead of ballooning the
 * write queue (previously the FIFO promise chains grew without bound while
 * the upstream kept pouring data in).
 */
export class WriteWatermark {
  private queuedBytes = 0
  private paused = false

  constructor(
    private highWater = 4 * 1024 * 1024,
    private lowWater = 1 * 1024 * 1024,
    private readonly onPause: (paused: boolean) => void
  ) {}

  /** Account one queued chunk (call when it enters the write queue). */
  queued(chunk: Buffer): void {
    this.queuedBytes += chunk.length
    if (!this.paused && this.queuedBytes > this.highWater) {
      this.paused = true
      this.onPause(true)
    }
  }

  /** Account one chunk that reached the sink (call when its write settles). */
  settled(chunk: Buffer): void {
    this.queuedBytes -= chunk.length
    if (this.paused && this.queuedBytes <= this.lowWater) {
      this.paused = false
      this.onPause(false)
    }
  }

  /** Drop all queued accounting (abort/close paths). */
  reset(): void {
    this.queuedBytes = 0
    if (this.paused) {
      this.paused = false
      this.onPause(false)
    }
  }
}
