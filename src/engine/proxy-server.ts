import { clientTLSIdentityFor } from './client-tls-match'
import { formatHost, parseAuthority } from '../shared/url'
import { scriptFlow } from './script-flow'
import { rejectDistrustedServer, assertServerCertificate } from './certificate-policy'
import { availablePort } from '../shared/available-port'
// Proxy server: plain HTTP proxy, CONNECT tunnels, TLS MITM interception.
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import { duplexPair, pipeline } from 'node:stream'
import type { Socket } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AppSettings, Transaction, TrafficRow, EngineStatus, HeaderEntry, Rules, ClientTLSIdentity, AccessControlConfig } from '@shared/protocol'
import { accessControlVerdict } from './access-control'
import { CaptureStore, toBase64 } from './capture'
import { CertificateAuthority } from './certs'
import { RulesEngine, fullUrl, matchHost } from './rules'
import { TimedResolver } from './dns'
import { parseClientHello } from './sni'
import { HttpRelay, type RelayHooks, type RelayEnv, type HookRequestOutcome, type HookResponseOutcome } from './http-relay'
import { BreakpointManager, type BreakpointPatch } from './breakpoint'
import { ScriptRunner } from './scripting-host'
import { shouldServeH2, createH2ServerForConnection } from './http2'
import { WsInterceptor, parsePerMessageDeflate, type WsMessageHook } from './websocket'
import { ClientAttribution, localClientPort, type AttributionResult } from './attribution'
import { ReverseProxyManager } from './reverse-proxy'
import { TLSKeyLog } from './tls-keylog'
import { connectViaExternalProxy, externalProxyFor } from './upstream'
import { SocksServer } from './socks-server'
import { closeUpstreamConnections } from './connection-pool'

export interface ProxyServerOptions {
  port: number
  host: string
  dataDir: string
  /** Optional TLS key log (NSS format) configuration; defaults to <dataDir>/tls-keylog.log */
  tlsKeyLog?: { enabled: boolean; filePath?: string }
}

export class ProxyServer extends EventEmitter {
  private server: http.Server | null = null
  private startTask: Promise<void> | null = null
  private stopTask: Promise<void> | null = null
  private ca = new CertificateAuthority()
  private rules = new RulesEngine()
  private resolver = new TimedResolver()
  private capture: CaptureStore
  private ws: WsInterceptor
  private relay: HttpRelay
  private breakpoints: BreakpointManager
  private scripts: ScriptRunner
  private recording = true
  private listening = false
  private startedAt?: number
  private attribution = new ClientAttribution()
  private tlsKeyLog = new TLSKeyLog()
  private reverseProxy: ReverseProxyManager
  private pacEnabled = false
  private socks = new SocksServer()
  private socksPort = 8889
  /**
   * Every live socket belonging to this proxy: client TCP connections on the
   * listener (CONNECT/WS/MITM share it), tunnel upstream sockets and WS
   * upgrade upstreams. stop() destroys them so shutdown doesn't wait on
   * established tunnels (previously CONNECT tunnels stayed forwardable and
   * server.close() hung on them).
   */
  private openSockets = new Set<net.Socket>()
  /** remote-device access gating (Tools → Access Control) */
  private accessControl: AccessControlConfig | undefined
  /** pending prompt-mode decisions (id → callback) */
  private pendingPrompts = new Map<number, (allow: boolean) => void>()
  private promptSeq = 0

  /** Configure Access Control (engine:rules / tools window). */
  setAccessControl(conf: AccessControlConfig | undefined): void {
    this.accessControl = conf && conf.mode !== 'allowAll' ? { mode: conf.mode, entries: Array.isArray(conf.entries) ? conf.entries : [] } : undefined
  }

  /**
   * Custom certificates (Certificate window): a custom root CA for signing
   * leaves and per-host certificates presented during MITM.
   */
  setCustomCertificates(payload: { root?: { certPem: string; keyPem: string } | null; hostCerts?: { host: string; port: number; certPem: string; keyPem: string }[] }): void {
    if (payload.root === null) this.ca.clearCustomRoot()
    else if (payload.root) this.ca.setCustomRoot(payload.root.certPem, payload.root.keyPem)
    this.ca.setCustomHostCerts(payload.hostCerts ?? [])
  }

  getCustomRootInfo() {
    return this.ca.getCustomRootInfo()
  }

  /**
   * Gate one accepted socket: loopback always passes; remote devices follow
   * the Access Control mode (deny destroys, prompt pauses until the renderer
   * decides or the 30s timeout denies).
   */
  private authorizeSocket(socket: net.Socket): void {
    if (!this.accessControl) return
    const verdict = accessControlVerdict(this.accessControl, socket.remoteAddress ?? '')
    if (verdict === 'allow') return
    if (verdict === 'deny') {
      socket.destroy()
      return
    }
    const id = ++this.promptSeq
    socket.pause()
    const decide = (allow: boolean): void => {
      if (this.pendingPrompts.get(id) !== decide) return
      this.pendingPrompts.delete(id)
      if (allow && !socket.destroyed) socket.resume()
      else socket.destroy()
    }
    this.pendingPrompts.set(id, decide)
    this.emit('accessControlPrompt', { id, ip: socket.remoteAddress ?? '' })
    setTimeout(() => decide(false), 30_000)
  }

  /** Renderer answered a prompt (engine:accessControlPromptResponse). */
  resolveAccessControl(id: number, allow: boolean): void {
    const decide = this.pendingPrompts.get(id)
    if (decide) decide(allow)
  }

  constructor(public opts: ProxyServerOptions, private emitStatus: (s: EngineStatus) => void) {
    super()
    const self = this
    this.capture = new CaptureStore({
      rowsBatch(rows) {
        self.emit('rows', rows)
      },
      removed(ids) {
        self.emit('removed', ids)
      },
      reset() {
        self.emit('reset')
      },
      breakpoint(p) {
        self.emit('breakpoint', p)
      }
    })
    this.capture.configureStorage({ directory: path.join(opts.dataDir, 'capture-bodies') })
    this.breakpoints = new BreakpointManager((p) => self.emit('breakpoint', p))
    this.scripts = new ScriptRunner(path.join(opts.dataDir, 'scripting-modules'))
    this.scripts.setLogSink((level, script, text) => self.emit('scriptLog', { level, script, text, at: Date.now() }))
    this.ws = new WsInterceptor(this.capture)
    const hooks: RelayHooks = {
      resolveBreakpointRequest: undefined,
      resolveBreakpointResponse: undefined
    }
    const env: RelayEnv = {
      capture: this.capture,
      rules: this.rules,
      resolver: this.resolver,
      ws: this.ws,
      hooks
    }
    this.relay = new HttpRelay(env)
    // Assemble breakpoint + scripting tools into the relay environment
    env.breakpoint = this.breakpoints
    env.scripts = this.scripts
    env.tlsKeyLog = this.tlsKeyLog
    this.reverseProxy = new ReverseProxyManager(
      this.capture,
      this.resolver,
      this.ca,
      this.tlsKeyLog,
      (level, message) => self.emit('log', { level, message })
    )
    this.reverseProxy.setRulesGetter(() => this.rules.getRules())
    hooks.resolveBreakpointRequest = (t, headers, body) => this.resolveBreakpointRequest(t, headers, body)
    hooks.resolveBreakpointResponse = (t, status, message, headers, body) =>
      this.resolveBreakpointResponse(t, status, message, headers, body)
    this.capture.setRecording(true)
    if (opts.tlsKeyLog?.enabled) this.applyTlsKeyLog(opts.tlsKeyLog.enabled, opts.tlsKeyLog.filePath)
  }

  initialize(): { caPem: string } {
    const material = this.ca.initialize(this.opts.dataDir)
    return { caPem: material.caCertPem }
  }

  regenerateCertificate(): string {
    for (const socket of this.openSockets) socket.destroy()
    return this.ca.regenerate(this.opts.dataDir)
  }

  setRules(rulesJson: unknown): void {
    const rules = rulesJson as Rules
    const oldH2 = this.rules.getRules()?.h2Enabled
    if (oldH2 !== undefined && oldH2 !== rules.h2Enabled) {
      for (const socket of this.openSockets) socket.destroy()
      closeUpstreamConnections()
    }
    this.rules.setRules(rules)
    this.resolver.setRules(rules)
    this.breakpoints.setRules(rules.breakpoints ?? [])
    this.breakpoints.enabled = rules.toolToggles?.breakpoint
    this.scripts.setScripts(rules.scripts ?? [])
    this.scripts.setExecutionMode(rules.scriptExecutionMode ?? 'first')
    this.scripts.toolEnabled = rules.toolToggles?.scripting
    this.scripts.setEnvironments(rules.environments ?? [], rules.activeEnvironmentId)
    for (const err of this.scripts.getCompileErrors()) {
      this.emit('log', { level: 'warn', message: `script: ${err}` })
    }
    // chained upstream proxy: read live per-request via the relay env
    this.relay.env.externalProxy = rules.externalProxy
    this.setAccessControl(rules.accessControl)
    this.reverseProxy.setAccessControlProvider(() => this.accessControl, (socket) => this.authorizeSocket(socket))
    void this.reverseProxy.configure(rules.toolToggles?.reverseProxy === false ? [] : rules.reverseProxy ?? [], this.listening)
      .catch(error => this.emit('log', { level: 'error', message: `Reverse proxy: ${String(error)}` }))
  }

  setPreferences(settings: Partial<AppSettings>): void {
    this.capture.configureStorage({directory:path.join(this.opts.dataDir,'capture-bodies'),enabled:settings.captureStorageEnabled !== false,maxDiskBytes:settings.captureDiskLimitMiB ? settings.captureDiskLimitMiB * 1024 * 1024 : undefined,maxTransactions:settings.captureMaxTransactions,previewBytes:settings.capturePreviewKiB ? settings.capturePreviewKiB * 1024 : undefined})
    this.relay.env.settings = settings
    this.ca.setLeafValidityDays(settings.leafCertificateValidityDays)
  }

  /** Flush the DNS resolution cache (engine:dnsFlush). */
  flushDns(): void {
    this.resolver.clearCache()
  }

  /** Configure the TLS key log (NSS format). Empty/missing path falls back to <dataDir>/tls-keylog.log */
  setTlsKeyLog(conf: { enabled: boolean; filePath?: string }): void {
    this.applyTlsKeyLog(conf.enabled === true, conf.filePath)
  }

  private applyTlsKeyLog(enabled: boolean, filePath?: string): void {
    const file = filePath && filePath.trim() !== '' ? filePath.trim() : path.join(this.opts.dataDir, 'tls-keylog.log')
    this.tlsKeyLog.configure(enabled, enabled ? file : undefined)
  }

  /** Serve GET /proxy.pac and /wpad.dat from the proxy listener while enabled. */
  setPacEnabled(on: boolean): void {
    this.pacEnabled = on === true
  }

  /**
   * Inbound SOCKS5 listener (Proxyman parity: separate port, default 8889,
   * CONNECT only, no auth). Targets ride the same pass-through tunnel as
   * non-intercepted CONNECTs (resolver + external proxy chain honored).
   */
  private socksTask: Promise<void> = Promise.resolve()
  setSocks(config: { enabled?: boolean; port?: number; autoSelect?: boolean }): Promise<void> { const task = this.socksTask.catch(() => undefined).then(() => this.applySocks(config)); this.socksTask = task; return task }

  private async applySocks(config: { enabled?: boolean; port?: number; autoSelect?: boolean }): Promise<void> {
    if (config.enabled === false) {
      await this.socks.stop()
      this.pushStatus()
      return
    }
    const requested = Number(config.port) || 8889
    if (this.socks.listening && this.socksPort === requested) return
    const port = config.autoSelect ? await availablePort(requested, '0.0.0.0') : requested
    if (this.socks.listening && this.socksPort === port) return
    await this.socks.stop()
    this.socksPort = port
    await this.socks.start(port, (clientSocket, host, port_, leftover) => {
      this.openTunnel(clientSocket, host, port_, leftover, { via: 'socks' })
    }, (socket) => this.authorizeSocket(socket))
    this.pushStatus()
  }



  async resetScriptState(): Promise<void> { await this.scripts.resetSharedState() }

  setRecording(on: boolean): void {
    this.recording = on
    this.capture.setRecording(on)
    this.pushStatus()
  }

  async start(listener?: { port?: number; host?: string }): Promise<void> {
    if (this.stopTask) await this.stopTask
    const port = listener?.port ?? this.opts.port
    const host = listener?.host ?? this.opts.host
    if (this.startTask) {
      if (port !== this.opts.port || host !== this.opts.host) throw new Error('Engine start already in progress on another address')
      return this.startTask
    }
    if (this.listening && (port !== this.opts.port || host !== this.opts.host)) {
      throw new Error('Stop the engine before changing its listen address')
    }
    if (this.listening) return
    // The utility process survives stop/start: the first init is not the
    // configuration for every later listener.
    this.opts = { ...this.opts, port, host }
    const task = this.startListener()
    this.startTask = task
    try {
      await task
    } finally {
      this.startTask = null
    }
  }

  private async startListener(): Promise<void> {
    // bring the scripting worker up (boot + state resync) before accepting
    // traffic so the first request already sees the compiled scripts
    await this.scripts.warmup()
    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handlePlainRequest(req, res)
      })
      server.on('connection', (socket: net.Socket) => {
        this.trackSocket(socket)
        this.authorizeSocket(socket)
      })
      server.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
        this.handleConnect(req, clientSocket, head)
      })
      server.on('upgrade', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
        this.handlePlainUpgrade(req, clientSocket, head)
      })
      server.on('clientError', (_err: Error, socket: net.Socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      })
      server.on('error', (err: Error) => {
        if (!this.listening) reject(err)
        else this.emit('log', { level: 'error', message: `listener error: ${err.message}` })
      })
      server.listen(this.opts.port, this.opts.host, () => {
        this.listening = true
        this.startedAt = Date.now()
        this.server = server
        this.attribution.startWarm()
        this.pushStatus()
        resolve()
      })
    })
    await this.reverseProxy.ensureListening()
  }

  private trackSocket(socket: net.Socket): void {
    this.openSockets.add(socket)
    const drop = (): void => {
      this.openSockets.delete(socket)
    }
    socket.once('close', drop)
    socket.once('error', drop)
  }

  async stop(): Promise<void> {
    if (this.stopTask) return this.stopTask
    const task = this.stopListener()
    this.stopTask = task
    try {
      await task
    } finally {
      this.stopTask = null
    }
  }

  private async stopListener(): Promise<void> {
    await this.startTask?.catch(() => undefined)
    // Rules applied while shutdown awaits sockets must not reopen listeners.
    this.listening = false
    await this.socksTask.catch(() => undefined)
    await this.socks.stop()
    await this.reverseProxy.stopAll()
    if (!this.server) {
      for (const socket of this.openSockets) socket.destroy()
      this.openSockets.clear()
      closeUpstreamConnections()
      await this.scripts.dispose()
      return
    }
    const server = this.server
    this.server = null
    this.listening = false
    this.attribution.stopWarm()
    // stop accepting new work, then tear down live tunnels: established
    // CONNECT/WS pipes and the SOCKS listener used to survive stop(), keeping
    // traffic forwardable and server.close() pending forever
    await this.socksTask.catch(() => undefined)
    await this.socks.stop()
    for (const socket of [...this.openSockets]) {
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
    }
    this.openSockets.clear()
    closeUpstreamConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    // terminate the scripting worker (lazily respawns + resyncs if scripting
    // is used again after a start() cycle)
    await this.scripts.dispose()
    this.pushStatus()
  }

  get port(): number {
    return this.opts.port
  }

  getCapture(): CaptureStore {
    return this.capture
  }
  closeWebSocket(id: string): boolean {return this.ws.closeSession(id)}

  getRelay(): HttpRelay {
    return this.relay
  }

  getCaPem(): string {
    return this.ca.caCertificatePem
  }

  getBreakpoints(): BreakpointManager {
    return this.breakpoints
  }

  /** Re-emit engine status (e.g. after systemProxyOverridden changed externally). */
  refreshStatus(): void {
    this.pushStatus()
  }

  /* ------------------------------------------------------------------ */

  get listenerPort(): number { const address = this.server?.address(); return address && typeof address === 'object' ? address.port : this.opts.port }

  private pushStatus(): void {
    this.emitStatus({
      listening: this.listening,
      host: this.opts.host,
      socksPort: this.socks.listening ? this.socksPort : undefined,
      port: this.listenerPort,
      recording: this.recording,
      systemProxyOverridden: this.systemProxyOverridden,
      startedAt: this.startedAt,
      requestCount: this.capture.list().length
    })
  }

  systemProxyOverridden = false

  private handlePlainRequest(req: IncomingMessage, res: ServerResponse): void {
    if (this.pacEnabled && isPacRequest(req.url)) {
      const body = Buffer.from(this.buildPac(), 'utf8')
      res.writeHead(200, {
        'content-type': 'application/x-ns-proxy-autoconfig',
        'content-length': body.length,
        'x-openproxyman-pac': 'true'
      })
      res.end(body)
      return
    }
    const localPort = localClientPort(req.socket)
    const clientProcess = this.attribution.lookup(localPort)?.processName
    const meta = {
      scheme: 'http' as const,
      clientProcess,
      clientInfo: this.attribution.lookupAsync(localPort),
      remoteAddress: req.socket.remoteAddress
    }
    void this.relay.handleRequest(req, res, meta).catch(error => { this.emit('log', {level:'error',message:String(error)}); if (!res.headersSent && !res.destroyed) res.writeHead(502).end('Proxy request failed'); else res.destroy() })
  }

  /** PAC script pointing clients at this proxy listener. */
  private buildPac(): string {
    let addr = this.opts.host
    let port = this.opts.port
    const bound = this.server?.address()
    if (bound && typeof bound === 'object') {
      addr = bound.address
      port = bound.port
    } else if (typeof bound === 'string') {
      addr = bound
    }
    if (!addr || addr === '0.0.0.0' || addr === '::') addr = '127.0.0.1'
    return `function FindProxyForURL(url, host) {\n  return "PROXY ${addr}:${port}; DIRECT";\n}\n`
  }

  /** First client TLS identity whose host pattern matches (wildcard aware). */
  private matchClientTLSIdentity(host: string, port: number): ClientTLSIdentity | undefined {
    const list = this.rules.getRules()?.clientTLSIdentities ?? []
    return clientTLSIdentityFor(list,host,port)
  }

  /** transaction URL used for breakpoint rule matching */
  private transactionUrl(t: Transaction): string {    return fullUrl({
      scheme: t.request.scheme,
      method: t.request.method,
      host: t.request.host,
      port: t.request.port ?? (t.request.scheme === 'https' || t.request.scheme === 'wss' ? 443 : 80),
      path: t.request.path
    })
  }

  private markBreakpointTool(t: Transaction): void {
    const prev = this.capture.get(t.id)?.tools
    this.capture.update(t.id, {
      tools: {
        breakpoint: true,
        scripted: prev?.scripted ?? false,
        blocked: prev?.blocked ?? false,
        repeated: prev?.repeated ?? false
      }
    })
  }

  /** RelayHooks: pause request until the user resolves the pending breakpoint. */
  private async resolveBreakpointRequest(
    t: Transaction,
    headers: HeaderEntry[],
    body: Buffer
  ): Promise<HookRequestOutcome> {
    const url = this.transactionUrl(t)
    const rule = this.breakpoints.matchRequest(url, t.request.method, body)
    if (!rule) return { headers, body }
    this.markBreakpointTool(t)
    this.capture.setState(t.id, 'breakpoint')
    this.capture.appendNote(t.id, `breakpoint paused request (rule: ${rule.url})`)
    const pending = this.breakpoints.createPending(
      t.id,
      'request',
      url,
      t.request.method,
      headers,
      body.length > 0 ? toBase64(body) : undefined
    )
    const patch = await this.breakpoints.waitFor(pending.id)
    if (!patch) return null // dropped
    if (patch.refuse) {
      return { refuse: true, status: patch.statusCode ?? 503, message: patch.statusMessage ?? 'Refused' }
    }
    const nextHeaders = patch.headers ?? headers
    const nextBody = patch.body ?? body
    this.capture.update(t.id, {
      request: {
        ...t.request,
        headers: nextHeaders,
        body: nextBody.length > 0 ? toBase64(nextBody) : undefined,
        bodySize: nextBody.length
      }
    })
    this.capture.setState(t.id, 'active')
    return { headers: nextHeaders, body: nextBody, url: patch.url, method: patch.method }
  }

  /** RelayHooks: pause response until the user resolves the pending breakpoint. */
  private async resolveBreakpointResponse(
    t: Transaction,
    status: number,
    message: string,
    headers: HeaderEntry[],
    body: Buffer
  ): Promise<HookResponseOutcome> {
    const url = this.transactionUrl(t)
    const complete = this.breakpoints.hasResponseRules() ? await this.capture.getDetailForExport(t.id, 'request') : undefined
    const rule = this.breakpoints.matchResponse(url, t.request.method, Buffer.from(complete?.request.body ?? t.request.body ?? '', 'base64'))
    if (!rule) return { status, message, headers, body }
    this.markBreakpointTool(t)
    this.capture.setState(t.id, 'breakpoint')
    this.capture.appendNote(t.id, `breakpoint paused response (rule: ${rule.url})`)
    const pending = this.breakpoints.createPending(
      t.id,
      'response',
      url,
      t.request.method,
      headers,
      body.length > 0 ? toBase64(body) : undefined,
      status,
      message
    )
    const patch: BreakpointPatch | null = await this.breakpoints.waitFor(pending.id)
    if (patch && rule.delayResponseMs) await new Promise((resolve) => setTimeout(resolve, Math.min(600000, rule.delayResponseMs!)))
    if (!patch) return null // dropped
    if (patch.refuse) {
      return { refuse: true, status: patch.statusCode ?? 503, message: patch.statusMessage ?? 'Refused' }
    }
    const nextStatus = patch.status ?? status
    const nextMessage = patch.statusMessage ?? message
    const nextHeaders = patch.headers ?? headers
    const nextBody = patch.body ?? body
    this.capture.update(t.id, {
      response: {
        ...t.response,
        status: nextStatus,
        statusMessage: nextMessage,
        httpVersion: t.response?.httpVersion ?? '1.1',
        headers: nextHeaders,
        body: nextBody.length > 0 ? toBase64(nextBody) : undefined,
        bodySize: nextBody.length
      }
    })
    this.capture.setState(t.id, 'active')
    return { status: nextStatus, message: nextMessage, headers: nextHeaders, body: nextBody }
  }

  private handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): void {
    const target = req.url ?? ''
    let host: string, port: number
    try { ({ host, port } = parseAuthority(target, 443)) }
    catch { clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return }
    this.openTunnel(clientSocket, host, port, head, {
      via: 'http',
      target,
      httpVersion: req.httpVersion,
      headers: req.headers
    })
  }

  /**
   * Shared tunnel pipeline: HTTP CONNECT and inbound SOCKS5 both ride this
   * path (transaction record, decrypt decision, pass-through or MITM).
   * via==='socks' skips the HTTP 200 preamble and tags rows scheme 'socks'.
   */
  private openTunnel(
    clientSocket: Socket,
    host: string,
    port: number,
    head: Buffer,
    meta: { via: 'http' | 'socks'; target?: string; httpVersion?: string; headers?: IncomingMessage['headers'] },
    resolvedClient?: AttributionResult | null
  ): void {
    const isHttp = meta.via === 'http'
    const target = meta.target ?? `${formatHost(host)}:${port}`
    const localPort = localClientPort(clientSocket)
    const rules = this.rules.getRules()
    const requiresClient = localPort > 0 && rules?.sslBypassApps?.some(name => !rules.sslBypassDisabledApps?.includes(name))
    if (requiresClient && resolvedClient === undefined) {
      // Resolve before deciding to decrypt; a cold process cache must not bypass exclusions.
      void this.attribution.lookupAsync(localPort).then(client => {
        if (!clientSocket.destroyed) this.openTunnel(clientSocket, host, port, head, meta, client)
      }).catch(() => { if (!clientSocket.destroyed) this.openTunnel(clientSocket, host, port, head, meta, null) })
      return
    }
    const clientProcess = resolvedClient?.processName ?? this.attribution.lookup(localPort)?.processName
    const clientInfo = this.attribution.lookupAsync(localPort)
    const shouldIntercept = !(requiresClient && !clientProcess) && this.rules.shouldIntercept(host, port, clientProcess)
    const rowScheme: 'socks' | 'tunnel' = meta.via === 'socks' ? 'socks' : 'tunnel'
    const transaction = this.capture.createTransaction({
      scheme: rowScheme,
      client: clientProcess ? { processName: clientProcess } : undefined,
      request: {
        method: 'CONNECT',
        path: target,
        scheme: rowScheme,
        host,
        port,
        httpVersion: isHttp ? meta.httpVersion ?? '1.1' : 'socks5',
        headers: meta.headers
          ? Object.entries(meta.headers).flatMap(([k, v]) =>
              Array.isArray(v) ? v.map((x) => ({ name: k, value: x })) : v !== undefined ? [{ name: k, value: v }] : []
            )
          : [],
        bodySize: 0
      }
    })
    void clientInfo.then((info) => { if (info) this.capture.update(transaction.id, { client: info }) })
    if (meta.via === 'socks') this.capture.appendNote(transaction.id, 'via inbound SOCKS5')

    const reply200 = (): void => {
      if (isHttp) clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: OpenProxyman\r\n\r\n')
    }

    if (!shouldIntercept) {
      // pass-through tunnel: honor the chained external proxy when enabled,
      // otherwise resolve via the DNS override resolver and connect directly
      reply200()
      clientSocket.pause()
      const openUpstream = async (): Promise<net.Socket> => {
        const ep = externalProxyFor({ rules: this.rules, resolver: this.resolver, externalProxy: this.rules.getRules()?.externalProxy }, host, port)
        if (ep) {
          const upstream = await connectViaExternalProxy(ep, host, port)
          this.trackSocket(upstream)
          return upstream
        }
        const resolved = await this.resolver.resolve(host)
        if (resolved.address !== host) {
          this.capture.appendNote(transaction.id, `DNS override ${host} -> ${resolved.address}`)
        }
        const upstream = net.connect({ host: resolved.address, port })
        this.trackSocket(upstream)
        // error listener attaches in the same synchronous block that creates
        // the socket: an early 'error' (refused / reset before 'connect')
        // must never surface as an uncaught event and crash the process
        upstream.on('error', (err: Error) => {
          this.capture.update(transaction.id, { error: err.message })
          this.capture.setState(transaction.id, 'failure')
          clientSocket.destroy()
        })
        return upstream
      }
      void openUpstream().then((upstream) => {
        if (clientSocket.destroyed) { upstream.destroy(); return }
        // Queue the consumed prefix before piping any later client bytes.
        // Socket.write also queues safely while a direct TCP connect is pending.
        if (head.length) upstream.write(head)
        const connected = (): void => {
          this.capture.setState(transaction.id, 'complete')
        }
        // External proxy handshakes return an already-connected socket.
        if (upstream.connecting) upstream.once('connect', connected)
        else connected()
        // Bidirectional pipe with backpressure: a false return from write()
        // pauses the reading side (pipeline handles pause/resume), and any
        // error or completion tears both ends down cleanly.
        pipeline(clientSocket, upstream, clientSocket, () => {
          clientSocket.destroy()
          upstream.destroy()
        })
        clientSocket.on('error', () => upstream.destroy())
      }).catch((err: Error) => {
        this.capture.update(transaction.id, { error: err.message })
        this.capture.setState(transaction.id, 'failure')
        clientSocket.destroy()
      })
      return
    }

    // Intercept: respond 200, sniff SNI from ClientHello.
    // The socket stays flowing (paused streams never emit 'data'); we buffer
    // the hello bytes in JS until they parse (a few hundred bytes at most).
    reply200()
    this.capture.update(transaction.id, {
      response: { status: 200, statusMessage: 'Connection Established', httpVersion: '1.1', headers: [{ name: 'Proxy-Agent', value: 'OpenProxyman' }], bodySize: 0 }
    })
    const sniffed: Buffer[] = head.length ? [head] : []
    let sniffedLen = head.length
    let proceedArmed = false
    // A client that goes silent before delivering a parseable ClientHello
    // would otherwise wedge this tunnel (and anyone waiting on it) forever:
    // bound the sniff phase and degrade instead of waiting without a limit.
    const sniffWatchdog = setTimeout(() => {
      if (proceedArmed) return
      proceedArmed = true
      clientSocket.off('data', collect)
      const buf = Buffer.concat(sniffed)
      if (buf.length > 0) {
        rawPassthrough(buf)
      } else {
        clientSocket.destroy()
      }
    }, 15_000)
    const disarmSniff = (): void => {
      clearTimeout(sniffWatchdog)
    }
    const tryProceed = (): void => {
      if (proceedArmed) return
      const buf = Buffer.concat(sniffed)
      const hello = buf.length >= 9 ? parseClientHello(buf) : null
      if (hello) {
        proceedArmed = true
        disarmSniff()
        clientSocket.off('data', collect)
        proceed(buf)
      } else if (buf.length > 8192) {
        // Not a TLS ClientHello: degrade to raw passthrough on this tunnel
        proceedArmed = true
        disarmSniff()
        clientSocket.off('data', collect)
        rawPassthrough(buf)
      }
    }
    const collect = (d: Buffer): void => {
      sniffed.push(d)
      sniffedLen += d.length
      if (sniffedLen >= 9) tryProceed()
    }
    const self = this
    /** pending "issuance -> replay -> TLS handshake" watchdog (see proceed) */
    let mitmWatchdog: NodeJS.Timeout | null = null
    /** TLS layer created by proceed; destroyed by the watchdog on stall */
    let tlsSocketRef: tls.TLSSocket | null = null
    const disarmMitm = (): void => {
      if (mitmWatchdog) clearTimeout(mitmWatchdog)
      mitmWatchdog = null
      tlsSocketRef = null
    }
    function rawPassthrough(initial: Buffer): void {
      clientSocket.pause()
      void (async (): Promise<net.Socket> => {
        const ep = externalProxyFor({ rules: self.rules, resolver: self.resolver, externalProxy: self.rules.getRules()?.externalProxy }, host, port)
        if (ep) {
          const upstream = await connectViaExternalProxy(ep, host, port)
          self.trackSocket(upstream)
          return upstream
        }
        const resolved = await self.resolver.resolve(host)
        const upstream = net.connect({ host: resolved.address, port })
        self.trackSocket(upstream)
        // attached synchronously with creation: see the pass-through tunnel note
        upstream.on('error', () => clientSocket.destroy())
        return upstream
      })()
        .then((upstream) => {
          if (clientSocket.destroyed) { upstream.destroy(); return }
          upstream.write(initial)
          // Same bidirectional backpressure pipe as the plain CONNECT tunnel.
          pipeline(clientSocket, upstream, clientSocket, () => {
            clientSocket.destroy()
            upstream.destroy()
          })
          clientSocket.on('error', () => upstream.destroy())
        })
        .catch(() => clientSocket.destroy())
    }

    function proceed(hello: Buffer): void {
      const info = parseClientHello(hello)
      const serverName = info?.serverName ?? host
      transaction.request.host = serverName
      transaction.request.scheme = 'https'
      self.capture.update(transaction.id, {
        request: { ...transaction.request, host: serverName, scheme: 'https' }
      })

      // Leaf issuance is async (thread-pool RSA keygen). The socket would lose
      // bytes in flowing mode without a listener, so stash anything the client
      // sends until the leaf is ready, then replay it into the TLS layer.
      const pendingChunks: Buffer[] = []
      const stash = (d: Buffer): void => {
        pendingChunks.push(d)
      }
      clientSocket.on('data', stash)
      // Bound the whole issuance -> replay -> TLS handshake phase: a keygen or
      // handshake that never settles (or replayed bytes that never reach the
      // TLS layer) must tear the tunnel down instead of wedging it open while
      // the client waits on a ServerHello that will never come. The timer lives
      // in openTunnel scope so onTlsSocket can disarm it when 'secure' fires.
      mitmWatchdog = setTimeout(() => {
        mitmWatchdog = null
        tlsSocketRef?.destroy()
        clientSocket.destroy()
      }, 15_000)
      void self.ca
        .getHostCertificate(serverName, port)
        .then((leaf) => {
          // the client may already be gone (watchdog fired / client aborted):
          // do not spin up a TLS layer on a dead tunnel
          if (clientSocket.destroyed) {
            disarmMitm()
            return
          }
          // all of this is synchronous: no 'data' event can slip between the
          // off() and the TLSSocket taking over the stream
          clientSocket.off('data', stash)
          clientSocket.pause()
          const h2Enabled = shouldServeH2(self.rules.getRules())
          // Hand the TLS side over an in-memory duplex pair: TLSSocket hijacks
          // a net socket's read handle, which strands bytes already buffered
          // at the JS level (unshift would never reach it) and stalls outright
          // on http-server CONNECT sockets. A duplexPair decouples the TLS
          // side from the real socket: replay the consumed ClientHello (+ any
          // chunks that arrived during issuance) into the pair while the real
          // socket is paused, then let the pipeline pump both directions.
          const [clientSide, tlsSide] = duplexPair()
          const tlsSocket = new tls.TLSSocket(tlsSide, {
            isServer: true,
            secureContext: tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }),
            ALPNProtocols: h2Enabled ? ['http/1.1', 'h2'] : ['http/1.1'],
            rejectUnauthorized: false
          })
          tlsSocketRef = tlsSocket
          // Replay BEFORE opening the pipeline: the pipeline would deliver the
          // live client stream too, so a pre-push here would double-deliver the
          // ClientHello (which corrupts the handshake).
          // push() feeds the side's OWN readable (the pair forwards only writes),
          // so the replayed bytes go into tlsSide — consumed by the TLSSocket.
          if (hello.length) tlsSide.push(hello)
          for (const chunk of pendingChunks) tlsSide.push(chunk)
          pipeline(clientSocket, clientSide, clientSocket, () => {
            clientSocket.destroy()
            clientSide.destroy()
          })
          clientSocket.resume()
          onTlsSocket(tlsSocket, h2Enabled, serverName)
        })
        .catch((err) => {
          disarmMitm()
          clientSocket.off('data', stash)
          clientSocket.destroy()
        })
    }

    function onTlsSocket(tlsSocket: tls.TLSSocket, h2Enabled: boolean, serverName: string): void {
      tlsSocket.on('error', () => {
        disarmMitm()
        clientSocket.destroy()
      })
      tlsSocket.on('keylog', (line: Buffer) => self.tlsKeyLog.writeLine(line.toString('latin1')))
      tlsSocket.on('secure', () => {
        disarmMitm()
        // A manually-created server-side TLSSocket never emits 'secureConnect' and
        // Http2Session defers its native handle setup until secureConnecting is
        // false — clear the flag here (tls.Server does the same before emitting
        // 'secureConnection') or an ALPN-h2 session would never consume the socket.
        // (The property is public at runtime; node's typings just omit it.)
        const tlsFlags = tlsSocket as unknown as { secureConnecting: boolean }
        tlsFlags.secureConnecting = false
        const alpn = tlsSocket.alpnProtocol
        self.capture.appendNote(transaction.id, `client TLS established (ALPN: ${alpn || 'none'}), SNI ${serverName}`)

        // HTTP/2 over ALPN: terminate on a dedicated h2 server.
        // Note: 'upgrade' does not exist over h2 -> WebSocket over h2 is not supported.
        if (alpn === 'h2' && h2Enabled) {
          const h2Server = createH2ServerForConnection(self.relay.env, {
            clientProcess,
            clientInfo,
            remoteAddress: clientSocket.remoteAddress
          })
          h2Server.emit('connection', tlsSocket)
          return
        }

        // One HTTP/1.x server instance per decrypted connection
        const httpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
          void self.relay.handleRequest(req, res, {
            scheme: 'https',
            clientProcess,
            clientInfo,
            remoteAddress: clientSocket.remoteAddress,
            viaConnect: true,
            connectHost: serverName,
            connectPort: port
          }).catch(error => { self.emit('log',{level:'error',message:String(error)}); if (!res.headersSent && !res.destroyed) res.writeHead(502).end('Proxy request failed'); else res.destroy() })
        })
        httpServer.on('upgrade', (req: IncomingMessage, upgradedSocket: Socket, head2: Buffer) => {
          void self.handleInterceptedUpgrade(req, upgradedSocket, head2, serverName, port, clientProcess, transaction)
        })
        httpServer.on('clientError', (_e: Error, s: net.Socket) => {
          if (s.writable) s.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        })
        httpServer.emit('connection', tlsSocket)
      })
    }
    // A CONNECT/SOCKS request can already contain a complete ClientHello.
    // Initialize every closure dependency before processing those bytes.
    clientSocket.on('data', collect)
    if (sniffedLen > 0) tryProceed()
  }
  private handlePlainUpgrade(req: IncomingMessage, clientSocket: Socket, head: Buffer): void {
    // ws:// proxy: absolute-URI form
    const url = req.url ?? ''
    let parsed: URL
    try { parsed = new URL(url); if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) throw new Error() }
    catch { clientSocket.destroy(); return }
    const scheme = ['https:', 'wss:'].includes(parsed.protocol) ? 'wss' : 'ws'
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const port = Number(parsed.port) || (scheme === 'wss' ? 443 : 80)
    const pathUrl = parsed.pathname + parsed.search
    const clientPort = localClientPort(clientSocket)
    const clientProcess = this.attribution.lookup(clientPort)?.processName
    this.establishWebSocket(req, clientSocket, head, scheme, host, port, pathUrl, clientProcess, undefined, this.attribution.lookupAsync(clientPort))
  }

  private handleInterceptedUpgrade(
    req: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
    serverName: string,
    port: number,
    clientProcess: string | undefined,
    transaction: Transaction
  ): void {
    void transaction
    this.capture.update(transaction.id, { request: { ...transaction.request, method: (req.method ?? 'GET').toUpperCase(), path: req.url ?? '/', scheme: 'wss', host: serverName, port } })
    void this.establishWebSocket(req, clientSocket, head, 'wss', serverName, port, req.url ?? '/', clientProcess, transaction)
  }

  private establishWebSocket(
    req: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
    scheme: 'ws' | 'wss',
    host: string,
    port: number,
    pathUrl: string,
    clientProcess?: string,
    existingTx?: Transaction,
    clientInfo?: Promise<AttributionResult | null>
  ): void {
    const transaction =
      existingTx ??
      this.capture.createTransaction({
        scheme: scheme === 'ws' ? 'ws' : 'wss',
        contentType: undefined,
        client: clientProcess ? { processName: clientProcess } : undefined,
        request: {
          method: (req.method ?? 'GET').toUpperCase(),
          path: pathUrl,
          scheme: scheme === 'ws' ? 'ws' : 'wss',
          host,
          port,
          httpVersion: req.httpVersion,
          headers: Object.entries(req.headers).flatMap(([k, v]) =>
            Array.isArray(v) ? v.map((x) => ({ name: k, value: x })) : v !== undefined ? [{ name: k, value: v }] : []
          ),
          bodySize: 0
        }
      })
    void clientInfo?.then((client) => { if (client) this.capture.update(transaction.id, { client }) }).catch(() => undefined)
    this.capture.setState(transaction.id, 'active')

    const match = { scheme, host, port, method: req.method ?? 'GET', path: pathUrl }
    if (this.rules.isHidden(match)) this.capture.setHidden(transaction.id)
    const blocked = this.rules.isBlocked(match)
    if (blocked) {
      const status = blocked.statusCode ?? 403
      this.capture.update(transaction.id, { response: { status, statusMessage: 'Blocked', httpVersion: '1.1', headers: [], bodySize: 0 } })
      this.capture.setState(transaction.id, 'complete')
      clientSocket.end(`HTTP/1.1 ${status} Blocked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      return
    }

    const headers = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    headers.host = formatHost(host) + (port && !((scheme === 'wss' && port === 443) || (scheme === 'ws' && port === 80)) ? ':' + port : '')

    const connectOpts: tls.ConnectionOptions & { lookup?: unknown } = {
      rejectUnauthorized: false
    }
    if (scheme === 'wss') {
      const identity = this.matchClientTLSIdentity(host, port)
      if (identity) {
        try {
          connectOpts.cert = fs.readFileSync(identity.certPath)
          connectOpts.key = fs.readFileSync(identity.keyPath)
          if (identity.passphrase) connectOpts.passphrase = identity.passphrase
          this.capture.appendNote(transaction.id, `mTLS client certificate applied (${identity.host})`)
        } catch (err) {
          this.capture.appendNote(transaction.id, `mTLS certificate load failed: ${(err as Error).message}`)
        }
      }
    }

    let connectHost = host
    const self = this
    function sendUpgrade(upstreamSocket: Socket): void {
      let raw = `${req.method ?? 'GET'} ${pathUrl} HTTP/1.1\r\n`
      for (const [k, v] of Object.entries(headers)) {
        if (k.startsWith(':')) continue
        if (Array.isArray(v)) for (const vv of v) raw += `${k}: ${vv}\r\n`
        else if (typeof v === 'string') raw += `${k}: ${v}\r\n`
      }
      raw += '\r\n'
      upstreamSocket.write(raw)
      if (head.length) upstreamSocket.write(head)
      // Wait for 101 — bounded: an upstream that connects but never answers
      // must not wedge this tunnel (and anyone waiting on it) forever.
      const upgradeTimer = setTimeout(() => {
        self.capture.update(transaction.id, { error: 'upstream upgrade timeout' })
        self.capture.setState(transaction.id, 'failure')
        upstreamSocket.destroy()
        clientSocket.destroy()
      }, 15_000)
      upstreamSocket.once('close', () => clearTimeout(upgradeTimer))
      let buf = ''
      const onHandshake = (d: Buffer) => {
        buf += d.toString('latin1')
        if (!buf.includes('\r\n\r\n') && buf.length > 64 * 1024) { upstreamSocket.destroy(new Error('upstream upgrade head too large')); return }
        if (buf.includes('\r\n\r\n')) {
          clearTimeout(upgradeTimer)
          upstreamSocket.off('data', onHandshake)
          const statusLine = buf.split('\r\n')[0]
          const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine)
          const status = statusMatch ? parseInt(statusMatch[1], 10) : 0
          const respHeadersRaw = buf.split('\r\n\r\n')[0].split('\r\n').slice(1)
          const respHeaders = respHeadersRaw.map((line) => {
            const idx = line.indexOf(':')
            return { name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() }
          })
          self.capture.update(transaction.id, {
            response: { status, statusMessage: statusLine.split(' ').slice(2).join(' '), httpVersion: '1.1', headers: respHeaders, bodySize: 0 }
          })
            if (status === 101) {
              // permessage-deflate negotiation? (RSV1-marked frames need inflation for capture)
              const deflate = parsePerMessageDeflate(respHeaders)
              // script onWebSocketMessage hooks switch the pipe to rewrite mode;
              // the scope re-evaluates each WS script per connection so top-level
              // state is per-connection, matching Proxyman
              const wsUrl = fullUrl({ ...match, path: pathUrl || '/' })
              const wsScope = self.scripts.hasWebSocketHooks() ? self.scripts.createWsScope(wsUrl, {flow:scriptFlow(self.capture.get(transaction.id) ?? transaction),handshake:{method:transaction.request.method,headers:transaction.request.headers,status,statusMessage:transaction.response?.statusMessage,responseHeaders:respHeaders}}) : null
              const wsHook: WsMessageHook | undefined = wsScope
                ? (input: Parameters<WsMessageHook>[0]) => wsScope({ ...input, url: wsUrl })
                : undefined
              // replay captured handshake bytes to client then pipe with taps
              clientSocket.write(Buffer.from(buf, 'latin1'))
              self.ws.pipe(clientSocket, upstreamSocket, { transactionId: transaction.id, deflate, hooks: wsHook })
            } else {
            clientSocket.write(Buffer.from(buf, 'latin1'))
            upstreamSocket.once('end', () => self.capture.setState(transaction.id, 'complete'))
            upstreamSocket.pipe(clientSocket)
          }
        }
      }
      upstreamSocket.on('data', onHandshake)
      // External proxy handshakes leave the returned tunnel paused so no
      // origin bytes can be lost before this handshake consumer is attached.
      upstreamSocket.resume()
    }

    function openUpstream(tunnel?: Socket): void {
      const upstreamSocket: Socket =
        scheme === 'wss'
          ? tls.connect({ ...connectOpts, ...(tunnel ? { socket: tunnel } : { host: connectHost, port }), servername: net.isIP(host) ? undefined : host }, () => {
              try { assertServerCertificate(upstreamSocket as tls.TLSSocket,host,port); sendUpgrade(upstreamSocket) } catch (error) { upstreamSocket.destroy(error as Error) }
            })
          : tunnel ?? net.connect({ host: connectHost, port }, () => {
              sendUpgrade(upstreamSocket)
            })
      self.trackSocket(upstreamSocket)
      // First thing after taking the socket: error/close wiring. Both connect
      // styles above only run their callback on SUCCESS, so a failure during
      // TCP connect or the wss TLS handshake would otherwise fire 'error' with
      // no listener at all — an uncaught event that crashes the engine process.
      upstreamSocket.on('error', (err: Error) => {
        self.capture.update(transaction.id, { error: err.message })
        self.capture.setState(transaction.id, 'failure')
        clientSocket.destroy()
      })
      upstreamSocket.on('close', () => {
        clientSocket.destroy()
      })
      clientSocket.on('error', () => upstreamSocket.destroy())
      clientSocket.once('close', () => upstreamSocket.destroy())
      if (scheme === 'wss') {
        rejectDistrustedServer(upstreamSocket as tls.TLSSocket,host,port)
        upstreamSocket.on('keylog', (line: Buffer) => self.tlsKeyLog.writeLine(line.toString('latin1')))
      }
      if (tunnel && scheme === 'ws') sendUpgrade(upstreamSocket)
    }

    void (async (): Promise<void> => {
      // Apply the same include/bypass/PAC routing as HTTP and CONNECT. A
      // proxied name is resolved by the external proxy, not by local DNS.
      const ep = externalProxyFor({ rules: this.rules, resolver: this.resolver, externalProxy: this.rules.getRules()?.externalProxy }, host, port)
      if (ep) {
        const url = `${scheme === 'wss' ? 'https' : 'http'}://${net.isIPv6(host) ? `[${host}]` : host}:${port}${pathUrl}`
        const tunnel = await connectViaExternalProxy(ep, host, port, url)
        this.trackSocket(tunnel)
        if (clientSocket.destroyed) { tunnel.destroy(); return }
        this.capture.appendNote(transaction.id, `WebSocket via external proxy ${ep.protocol} ${ep.host}:${ep.port}`)
        try { openUpstream(tunnel) }
        catch (error) { tunnel.destroy(); throw error }
        return
      }
      try {
        const resolved = await this.resolver.resolve(host)
        if (resolved.address !== host) {
          connectHost = resolved.address
          this.capture.appendNote(transaction.id, `DNS override ${host} -> ${resolved.address}`)
        }
      } catch {
        /* fall back to the hostname */
      }
      if (!clientSocket.destroyed) openUpstream()
    })().catch((err: Error) => {
      this.capture.update(transaction.id, { error: err.message })
      this.capture.setState(transaction.id, 'failure')
      clientSocket.destroy()
    })
  }
}

/** True for PAC autoconfig requests served from the proxy listener. */
function isPacRequest(url: string | undefined): boolean {
  const u = url ?? ''
  return u === '/proxy.pac' || u === '/wpad.dat' || u.endsWith('/proxy.pac') || u.endsWith('/wpad.dat')
}
