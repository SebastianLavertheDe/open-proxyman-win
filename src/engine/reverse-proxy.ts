import { clientTLSIdentityFor } from './client-tls-match'
// Reverse proxy: local HTTP(S) listeners that forward every request to an
// upstream target, capturing each transaction (including bodies) along the
// way. Supports TLS listeners using the OpenProxyman CA (SNI-based leaf
// certs), path rewriting, mTLS client certificates and DNS override
// resolution for the upstream.
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import * as net from 'node:net'
import type { Duplex } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ReverseProxyRule, AccessControlConfig } from '@shared/protocol'
import type { CaptureStore } from './capture'
import { headersToEntries } from './capture'
import type { TimedResolver } from './dns'
import type { CertificateAuthority } from './certs'
import type { TLSKeyLog } from './tls-keylog'
import { openCaptureBranch, WriteWatermark } from './upstream'
import { waitForDrain } from './http-relay'
import { WsInterceptor, parsePerMessageDeflate } from './websocket'
import { formatHost } from '../shared/url'

export type ReverseProxyLogSink = (level: 'info' | 'warn' | 'error', message: string) => void

interface ReverseProxyEntry {
  rule: ReverseProxyRule
  server: http.Server | https.Server
  sockets: Set<net.Socket>
}

/** Hop-by-hop headers never forwarded upstream. */
const DROP_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade'
])

export function listenerKey(rule: ReverseProxyRule): string {
  return `${rule.listenHost}:${rule.listenPort}:${rule.listenTls ? 'tls' : 'tcp'}`
}

/** Accept both origin-form ("/path") and absolute-form ("http://host/path") request targets. */
function requestPath(url: string | undefined): string {
  const u = url ?? '/'
  const m = /^[a-z][a-z0-9+.-]*:\/\//i.exec(u)
  if (!m) return u
  const rest = u.slice(m[0].length)
  const idx = rest.indexOf('/')
  return idx >= 0 ? rest.slice(idx) : '/'
}

function closeServer({ server, sockets }: ReverseProxyEntry): Promise<void> {
  return new Promise((resolve) => {
    server.once('close', () => resolve())
    server.close(() => resolve())
    server.closeAllConnections()
    // closeAllConnections excludes upgraded WebSockets and TLS handshakes.
    for (const socket of sockets) socket.destroy()
  })
}

export class ReverseProxyManager {
  private listeners = new Map<string, ReverseProxyEntry>()
  private lastRules: ReverseProxyRule[] = []
  private operations: Promise<void> = Promise.resolve()
  private wsInterceptor: WsInterceptor
  /** Access Control plumbing (Proxyman applies it to reverse proxy ports too) */
  private accessControlProvider: () => AccessControlConfig | undefined = () => undefined
  private authorize: ((socket: net.Socket) => void) | null = null

  constructor(
    private capture: CaptureStore,
    private resolver: TimedResolver,
    private ca: CertificateAuthority,
    private tlsKeyLog: TLSKeyLog | null,
    private log: ReverseProxyLogSink = () => {}
  ) {
    this.wsInterceptor = new WsInterceptor(capture)
  }

  /** Wire the Access Control provider + socket gate (called by ProxyServer). */
  setAccessControlProvider(
    provider: () => AccessControlConfig | undefined,
    authorize: (socket: net.Socket) => void
  ): void {
    this.accessControlProvider = provider
    this.authorize = authorize
  }

  /**
   * Ensure one listener per enabled rule; close listeners for rules that were
   * disabled or removed. Rules sharing a listen address collapse to one server.
   */
  syncRules(rules: ReverseProxyRule[]): Promise<void> {
    return this.configure(rules, true)
  }

  configure(rules: ReverseProxyRule[], running: boolean): Promise<void> {
    this.lastRules = Array.isArray(rules) ? rules : []
    const snapshot = running ? this.lastRules : []
    return this.enqueue(() => this.synchronize(snapshot))
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const task = this.operations.catch(() => undefined).then(operation)
    this.operations = task
    return task
  }

  private async synchronize(rules: ReverseProxyRule[]): Promise<void> {
    const wanted = new Map<string, ReverseProxyRule>()
    for (const rule of rules) {
      if (rule && rule.enabled) wanted.set(listenerKey(rule), rule)
    }
    for (const [key, entry] of [...this.listeners.entries()]) {
      const next = wanted.get(key)
      if (!next) {
        this.listeners.delete(key)
        await closeServer(entry)
        this.log('info', `reverse-proxy stopped listening on ${key}`)
      } else {
        entry.rule = next // target edits apply without rebinding
      }
    }
    for (const [key, rule] of wanted) {
      if (!this.listeners.has(key)) await this.open(rule, key)
    }
  }

  /** Re-open listeners closed by stopAll (e.g. after an engine restart). */
  ensureListening(): Promise<void> {
    const snapshot = this.lastRules
    return this.enqueue(() => this.synchronize(snapshot))
  }

  /** Close every reverse proxy listener. */
  stopAll(): Promise<void> {
    return this.enqueue(() => this.synchronize([]))
  }

  private async open(rule: ReverseProxyRule, key: string): Promise<void> {
    const sockets = new Set<net.Socket>()
    const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
      // resolve the rule per request so target edits via syncRules apply without rebinding
      const current = this.listeners.get(key)?.rule ?? rule
      try { this.handle(current, req, res) }
      catch (error) { this.log('error', String(error)); if (!res.headersSent) res.writeHead(502); res.end('Reverse proxy request failed') }
    }
    if (rule.listenTls && !this.ca.isInitialized) throw new Error('Initialize the CA before starting a TLS reverse listener')
    const defaultLeaf = rule.listenTls ? await this.ca.getHostCertificate(['0.0.0.0', '::'].includes(rule.listenHost) ? 'localhost' : rule.listenHost, rule.listenPort) : undefined
    const server: http.Server | https.Server =
      rule.listenTls && this.ca.isInitialized
        ? https.createServer(
            {
              key: defaultLeaf!.keyPem,
              cert: defaultLeaf!.certPem,
              // SNI-based leaf certificates signed by the OpenProxyman CA.
              // Leaf issuance is async (thread-pool RSA keygen); SNICallback
              // natively supports answering via cb after an await.
              SNICallback: (servername: string, cb: (err: Error | null, ctx: tls.SecureContext) => void): void => {
                this.ca
                  .getHostCertificate(servername)
                  .then((leaf) => cb(null, tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem })))
                  .catch((err: Error) => cb(err, tls.createSecureContext()))
              }
            },
            requestHandler
          )
        : http.createServer(requestHandler)
    server.on('connection', (socket: net.Socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    if (this.authorize) {
      const provider = this.accessControlProvider
      const gate = this.authorize
      server.on('connection', (socket: net.Socket) => {
        if (provider()) gate(socket)
      })
    }
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', (err: Error) => {
        this.log('error', `reverse-proxy ${key} -> ${rule.targetHost}:${rule.targetPort} failed: ${err.message}`)
        resolve(false)
      })
      server.listen(rule.listenPort, rule.listenHost, () => resolve(true))
    })
    if (!listening) return
    server.on('error', (err: Error) => {
      this.log('error', `reverse-proxy ${key} error: ${err.message}`)
    })
    server.on('tlsClientError', () => {
      /* local TLS handshake failures: drop silently */
    })
    // WebSocket upgrades tunnel through to the target (frames captured)
    server.on('upgrade', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
      const current = this.listeners.get(key)?.rule ?? rule
      this.handleUpgrade(current, req, clientSocket, head)
    })
    this.listeners.set(key, { rule, server, sockets })
    this.log(
      'info',
      `reverse-proxy listening on ${key}${rule.listenTls ? ' (tls)' : ''} -> ${rule.targetHost}:${rule.targetPort} (${(rule.tls || rule.targetPort === 443) ? 'https' : 'http'})`
    )
  }

  /** Forward one request to the rule target, capturing a transaction. */
  private handle(rule: ReverseProxyRule, req: IncomingMessage, res: ServerResponse): void {
    const scheme: 'http' | 'https' = rule.tls || rule.targetPort === 443 ? 'https' : 'http'
    const method = (req.method ?? 'GET').toUpperCase()
    const urlPath = requestPath(req.url)

    const t = this.capture.createTransaction({
      scheme,
      client: { processName: 'Reverse Proxy' },
      remoteAddress: req.socket.remoteAddress,
      request: {
        method,
        path: urlPath,
        scheme,
        host: rule.targetHost,
        port: rule.targetPort,
        httpVersion: req.httpVersion,
        headers: headersToEntries(req.headers),
        bodySize: 0
      }
    })
    this.capture.appendNote(t.id, `reverse-proxy listen :${rule.listenPort}${rule.listenTls ? ' (tls)' : ''} -> ${rule.targetHost}:${rule.targetPort}`)

    const outHeaders: Record<string, string | string[]> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (DROP_REQUEST_HEADERS.has(name.toLowerCase())) continue
      outHeaders[name] = value
    }
    outHeaders['host'] = rule.preserveHostHeader && req.headers.host ? req.headers.host : `${formatHost(rule.targetHost)}:${rule.targetPort}`

    // The request body streams both to the origin and the capture store.
    this.capture.beginRawBody(t.id)
    let reqLen = 0
    req.on('data', (chunk: Buffer) => {
      reqLen += chunk.length
      this.capture.appendRawBody(t.id, 'request', chunk)
      this.capture.bumpBodySize(t.id, 'request', reqLen)
    })
    req.once('end', () => { this.capture.finishRawBody(t.id, 'request'); this.capture.bumpBodySize(t.id, 'request', reqLen) })
    req.on('error', () => upstreamReq.destroy())

    // Path rewrite (literal or regex)
    let targetPath = req.url ?? '/'
    if (rule.pathRewrite?.from) {
      const rw = rule.pathRewrite
      try {
        const next = rw.regex ? targetPath.replace(new RegExp(rw.from, 'g'), rw.to) : targetPath.split(rw.from).join(rw.to)
        if (next !== targetPath) {
          targetPath = next
          this.capture.appendNote(t.id, `path rewritten: ${urlPath} -> ${next}`)
        }
      } catch (err) {
        this.capture.appendNote(t.id, `path rewrite failed: ${(err as Error).message}`)
      }
    }

    // mTLS identity for the upstream target
    let mtls: { cert: Buffer; key: Buffer; passphrase?: string } | null = null

    const requestFn: (opts: https.RequestOptions, cb: (res: IncomingMessage) => void) => http.ClientRequest = (rule.tls || rule.targetPort === 443)
      ? https.request
      : http.request
    const identity = this.findIdentity(rule.targetHost, rule.targetPort)
    if (identity) {
      try {
        mtls = {
          cert: fs.readFileSync(identity.certPath) as Buffer,
          key: fs.readFileSync(identity.keyPath) as Buffer,
          ...(identity.passphrase ? { passphrase: identity.passphrase } : {})
        }
        this.capture.appendNote(t.id, `mTLS client certificate applied (${identity.host})`)
      } catch (err) {
        this.capture.appendNote(t.id, `mTLS certificate load failed: ${(err as Error).message}`)
        mtls = null
      }
    }

    // DNS override resolution for the upstream target
    let cancelled = false
    let upstreamResponse: IncomingMessage | undefined
    let branch: ReturnType<typeof openCaptureBranch> | undefined
    const upstreamReq = requestFn(
      {
        host: rule.targetHost,
        port: rule.targetPort,
        method,
        path: targetPath,
        headers: outHeaders,
        rejectUnauthorized: false,
        servername: (rule.tls || rule.targetPort === 443) && !net.isIP(rule.targetHost) ? rule.targetHost : undefined,
        ...(mtls ? { cert: mtls.cert, key: mtls.key, ...(mtls.passphrase ? { passphrase: mtls.passphrase } : {}) } : {}),
        lookup: (hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void): void => {
          void this.resolver
            .resolve(hostname)
            .then((resolved) => {
              const family = net.isIPv4(resolved.address) ? 4 : 6
              if (options?.all) (callback as (e: null, r: { address: string; family: number }[]) => void)(null, [{ address: resolved.address, family }])
              else (callback as (e: null, a: string, f: number) => void)(null, resolved.address, family)
            })
            .catch((err: Error) => (callback as (e: Error) => void)(err))
        }
      } as https.RequestOptions,
      (upstreamRes: IncomingMessage) => {
        upstreamResponse = upstreamRes
        const respHeaders = headersToEntries(upstreamRes.headers).filter((h) => !isHopByHopResponse(h.name))
        const contentEncodingHeader = upstreamRes.headers['content-encoding']
        const contentEncoding = Array.isArray(contentEncodingHeader) ? contentEncodingHeader.join(', ') : (contentEncodingHeader ?? '')

        // capture body: raw bytes stream to the client, decoded branch feeds capture
        this.capture.beginRawBody(t.id)
        this.capture.update(t.id, {
          response: {
            status: upstreamRes.statusCode ?? 0,
            statusMessage: upstreamRes.statusMessage ?? '',
            httpVersion: upstreamRes.httpVersion,
            headers: respHeaders,
            bodySize: 0,
            incomplete: true
          },
          contentType: respHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value
        })
        // shared decode branch: compressed bodies decompress into capped
        // capture appends, identity is captured as-is; a failed decoder falls
        // back to raw bytes mid-stream
        const responseBranch = branch = openCaptureBranch(
          contentEncoding,
          (chunk: Buffer) => this.capture.appendRawBody(t.id, 'response', chunk),
          (() => { this.capture.markBodyIncomplete(t.id, 'response', 'Capture decompression failed or decode queue exceeded its limit'); this.capture.appendNote(t.id, 'Capture decompression failed; full export is unavailable') })
        )

        if (res.destroyed) {
          upstreamRes.destroy()
          return
        }
        const outResponseHeaders = respHeaders.flatMap((h) => [h.name, h.value])
        res.writeHead(upstreamRes.statusCode ?? 502, outResponseHeaders)
        let received = 0
        // backpressure: a client that stops reading must pause the upstream
        // socket instead of buffering without bound (mirrors the forward proxy)
        const watermark = new WriteWatermark(4 * 1024 * 1024, 1 * 1024 * 1024, (paused) => {
          if (paused) upstreamRes.pause()
          else upstreamRes.resume()
        })
        upstreamRes.on('data', (chunk: Buffer) => {
          received += chunk.length
          responseBranch.write(chunk)
          watermark.queued(chunk)
          if (res.destroyed) {
            watermark.settled(chunk)
            return
          }
          const flushed = res.write(chunk) ? Promise.resolve() : waitForDrain(res)
          void flushed.catch(() => undefined).then(() => watermark.settled(chunk))
        })
        upstreamRes.on('end', () => {
          // wait for the async decoder flush before committing capture, and
          // END the client response — chunked responses used to never finish
          // (client hung after the full body; the record said complete)
          void responseBranch.end().then(() => {
            if (cancelled) return
            this.capture.finishRawBody(t.id, 'response')
            this.capture.appendNote(t.id, `reverse-proxy upstream ${scheme} responded ${upstreamRes.statusCode}, ${received}B`)
            this.capture.setState(t.id, 'complete')
          })
          if (!res.destroyed) res.end()
        })
        upstreamRes.on('error', () => {
          this.capture.setState(t.id, 'failure')
          res.destroy()
        })
      }
    )
    upstreamReq.setTimeout(120_000, () => upstreamReq.destroy(new Error('Reverse proxy upstream timeout')))
    res.once('close', () => {
      if (res.writableFinished) return
      cancelled = true
      branch?.abort()
      upstreamResponse?.destroy()
      upstreamReq.destroy()
      this.capture.update(t.id, { error: 'Downstream disconnected' })
      this.capture.setState(t.id, 'failure')
    })
    upstreamReq.on('error', (err: Error) => {
      this.capture.update(t.id, { error: err.message })
      this.capture.setState(t.id, 'failure')
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end(`OpenProxyman reverse proxy error - ${err.message}`)
      } else {
        res.destroy()
      }
    })
    void req.pipe(upstreamReq)
  }

  /**
   * Tunnel a WebSocket upgrade through to the rule target: replay the raw
   * handshake verbatim, then pipe both directions capturing frames via the
   * shared WsInterceptor (tap mode).
   */
  private handleUpgrade(rule: ReverseProxyRule, req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    const scheme: 'ws' | 'wss' = (rule.tls || rule.targetPort === 443) ? 'wss' : 'ws'
    const t = this.capture.createTransaction({
      scheme,
      client: { processName: 'Reverse Proxy' },
      remoteAddress: req.socket.remoteAddress,
      request: {
        method: (req.method ?? 'GET').toUpperCase(),
        path: requestPath(req.url),
        scheme,
        host: rule.targetHost,
        port: rule.targetPort,
        httpVersion: req.httpVersion,
        headers: headersToEntries(req.headers),
        bodySize: 0
      }
    })
    this.capture.appendNote(t.id, `reverse-proxy ws upgrade :${rule.listenPort} -> ${rule.targetHost}:${rule.targetPort}`)
    const upstreamScheme: 'http' | 'https' = (rule.tls || rule.targetPort === 443) ? 'https' : 'http'
    /** true once the upgrade sequence finished (101 accepted or refused) */
    let upgradeSettled = false
    /** true once a failure has been recorded (avoids overwriting the cause) */
    let failed = false
    /** pre-101 watchdog (armed once the upstream socket exists) */
    let upgradeTimer: NodeJS.Timeout | null = null
    let upstreamSocket: Duplex | undefined
    clientSocket.once('close', () => {
      if (upgradeTimer) clearTimeout(upgradeTimer)
      upgradeTimer = null
      upstreamSocket?.destroy()
    })
    const markFailure = (message: string): void => {
      if (upgradeTimer) clearTimeout(upgradeTimer)
      upgradeTimer = null
      if (!failed) {
        failed = true
        this.capture.update(t.id, { error: message })
        this.capture.setState(t.id, 'failure')
      }
      clientSocket.destroy()
    }

    void this.resolver
      .resolve(rule.targetHost)
      .then((resolved) => {
        if (clientSocket.destroyed) return
        const family = net.isIPv4(resolved.address) ? 4 : 6
        const identity = this.findIdentity(rule.targetHost, rule.targetPort)
        let mtls: { cert: Buffer; key: Buffer; passphrase?: string } | null = null
        if (identity) {
          try {
            mtls = {
              cert: fs.readFileSync(identity.certPath) as Buffer,
              key: fs.readFileSync(identity.keyPath) as Buffer,
              ...(identity.passphrase ? { passphrase: identity.passphrase } : {})
            }
          } catch {
            mtls = null
          }
        }
        let socket: Duplex
        if (upstreamScheme === 'https') {
          const tlsOpts: tls.ConnectionOptions & { family?: number } = {
            host: resolved.address,
            port: rule.targetPort,
            family,
            servername: net.isIP(rule.targetHost) ? undefined : rule.targetHost,
            rejectUnauthorized: false
          }
          if (mtls) {
            tlsOpts.cert = mtls.cert
            tlsOpts.key = mtls.key
            if (mtls.passphrase) tlsOpts.passphrase = mtls.passphrase
          }
          socket = tls.connect(tlsOpts)
        } else {
          socket = net.connect({ host: resolved.address, port: rule.targetPort, family })
        }
        upstreamSocket = socket
        socket.once('error', (err: Error) => markFailure(`upstream connect failed: ${err.message}`))
        // Bound the wait for the upstream's upgrade answer: a silent upstream
        // (or one that dies mid-upgrade) must not wedge the tunnel forever.
        upgradeTimer = setTimeout(() => markFailure('upstream upgrade timeout'), 15_000)
        socket.once('close', () => {
          if (!upgradeSettled && !failed) markFailure('upstream closed before upgrade completed')
        })
        socket.once('connect', () => {
          // replay the raw handshake verbatim (keeps Connection/Upgrade/Sec-* intact)
          const raw = req.rawHeaders
          const lines: string[] = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
          for (let i = 0; i < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`)
          socket.write(lines.join('\r\n') + '\r\n\r\n')
          if (head.length > 0) socket.write(head)
        })

        // accumulate the upstream 101 response head
        let buffered = Buffer.alloc(0)
        const onUpstreamData = (chunk: Buffer): void => {
          buffered = Buffer.concat([buffered, chunk])
          const idx = buffered.indexOf('\r\n\r\n')
          if (idx < 0) {
            if (buffered.length > 64 * 1024) markFailure('upstream upgrade head too large')
            return
          }
          socket.off('data', onUpstreamData)
          // the upgrade head arrived: the pre-101 watchdog's job is done
          if (upgradeTimer) clearTimeout(upgradeTimer)
          upgradeTimer = null
          upgradeSettled = true
          const headText = buffered.slice(0, idx).toString('latin1')
          const rest = buffered.slice(idx + 4)
          const status = parseInt(/^HTTP\/[\d.]+ (\d{3})/.exec(headText)?.[1] ?? '0', 10)
          const respHeaders: { name: string; value: string }[] = []
          for (const line of headText.split('\r\n').slice(1)) {
            const c = line.indexOf(':')
            if (c > 0) respHeaders.push({ name: line.slice(0, c).trim(), value: line.slice(c + 1).trim() })
          }
          const statusMessage = headText.split('\r\n')[0]?.split(' ').slice(2).join(' ') ?? ''
          this.capture.update(t.id, {
            response: {
              status,
              statusMessage,
              httpVersion: '1.1',
              headers: respHeaders,
              bodySize: 0
            }
          })
          if (status !== 101) {
            // non-upgrade answer: pass it through and close both sides
            clientSocket.write(headText + '\r\n\r\n')
            if (rest.length > 0) clientSocket.write(rest)
            this.capture.appendNote(t.id, `reverse-proxy ws upgrade refused (${status})`)
            // The origin may send its error response body in later packets.
            socket.once('end', () => this.capture.setState(t.id, 'complete'))
            socket.pipe(clientSocket)
            return
          }
          // replay the 101 head to the client, then pipe both directions
          clientSocket.write(headText + '\r\n\r\n')
          if (rest.length > 0 && !clientSocket.destroyed) clientSocket.write(rest)
          const deflate = parsePerMessageDeflate(respHeaders)
          this.wsInterceptor.pipe(clientSocket, socket, { transactionId: t.id, deflate })
          const complete = (): void => {
            this.capture.setState(t.id, 'complete')
          }
          clientSocket.once('close', complete)
          socket.once('close', complete)
        }
        socket.on('data', onUpstreamData)
      })
      .catch((err: Error) => markFailure(`dns resolve failed: ${err.message}`))
  }

  private findIdentity(host: string, port: number): { id: string; host: string; certPath: string; keyPath: string; passphrase?: string } | undefined {
    const rules = this.rulesGetter?.()
    const list = rules?.clientTLSIdentities ?? []
    return clientTLSIdentityFor(list,host,port)
  }

  /** Wired by ProxyServer so client TLS identities stay live across rule edits. */
  setRulesGetter(getter: () => import('@shared/protocol').Rules | null): void {
    this.rulesGetter = getter
  }

  private rulesGetter: (() => import('@shared/protocol').Rules | null) | null = null
}


function isHopByHopResponse(name: string): boolean {
  return ['connection', 'keep-alive', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'].includes(
    name.toLowerCase()
  )
}
