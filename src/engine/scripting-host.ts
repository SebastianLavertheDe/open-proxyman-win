import { urlPatternToRegExp } from './rules'
// ScriptRunner host facade: the public scripting API consumers use, backed by
// a dedicated worker_threads Worker (entry: scripting-worker.ts) that runs the
// node:vm execution core (ScriptRunnerCore in scripting.ts). Rationale: a
// synchronous `while (true) {}` (or a native blocking call) inside a script
// hook can never be interrupted in-process — it pins the whole engine event
// loop and the proxy freezes. Inside the worker such a hang blocks only the
// worker thread: the host enforces an RPC round-trip backstop of
// HOOK_TIMEOUT_MS + 1000ms, terminates and respawns the worker, re-applies the
// last scripts/environments/toolEnabled state, and resolves the pending call
// exactly the way the in-process withTimeout rejection path did — the hook is
// recorded in the output `errors` array (surfaced as a transaction note) and
// the request proceeds unmutated. One hung request costs one hook; the proxy
// keeps flowing.
//
// RPC protocol over worker parentPort (structured clone):
//   host → worker: { id, op, payload }
//   worker → host: { id, ok: true, result } | { id, ok: false, error }
//   worker → host events: { event: 'scriptLog', level, script, text }
//                         { event: 'hookStart', script, hook }   (pre-invocation)
// Ops: init, setScripts, setEnvironments, setToolEnabled, runOnConnect,
//      runBeforeRequest, runBeforeResponse, runOnWebSocketMessage,
//      createWsScope, runWsMessage.
import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { HeaderEntry, ScriptEntry, ScriptEnvironment } from '@shared/protocol'
import { HOOK_TIMEOUT_MS, entriesToRecord, recordToEntries } from './scripting'
import type {
  ScriptConnectInput,
  ScriptConnectOutput,
  ScriptRunInput,
  ScriptRunOutput,
  ScriptResponseRunInput,
  ScriptResponseRunOutput,
  ScriptWsMessageInput,
  ScriptWsMessageOutput
} from './scripting'

/** Which hook label an RPC op runs (host-side failure attribution). */
const HOOK_OPS: Record<string, string> = {
  runOnConnect: 'onConnect',
  runBeforeRequest: 'onBeforeRequest',
  runBeforeResponse: 'onBeforeResponse',
  runOnWebSocketMessage: 'onWebSocketMessage',
  runWsMessage: 'onWebSocketMessage'
}

/** RPC round-trip backstop: the worker's own withTimeout (HOOK_TIMEOUT_MS)
 * bounds async hook hangs; a *synchronous* hang blocks the worker thread, so
 * nothing will ever answer — the host gives it HOOK_TIMEOUT_MS plus 1s of
 * scheduling slack before killing it. */
const RPC_BACKSTOP_MS = HOOK_TIMEOUT_MS + 1_000

export interface RpcRequest {
  id: number
  op: string
  payload?: unknown
}

export interface RpcResponse {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

/** Same shape as scripting.ts hookCounts (mirrored host-side after each sync). */
interface HookCounts {
  total: number
  request: boolean
  response: boolean
  ws: boolean
}

const ZERO_COUNTS: HookCounts = { total: 0, request: false, response: false, ws: false }

interface Pending {
  op: string
  payload: unknown
  inventoryRevision?: number
  /** resolve the awaiting caller exactly once (timeout, exit, response) */
  settle: (value: unknown) => void
}

/** One live worker connection plus its in-flight RPC bookkeeping. */
interface Conn {
  worker: Worker
  pendings: Map<number, Pending>
  /** boot RPCs of the spawn sequence (init + state resync) — awaited by
   * warmup() so traffic never starts before the script inventory is live */
  boot: Promise<unknown>[]
  /** last hook the worker entered (pre-invocation hookStart event) — lets the
   * host attribute a dead-worker failure to a concrete script name */
  lastHook: { script: string; hook: string } | null
  /** set while the host is tearing the worker down (exit handler must no-op) */
  killed: boolean
}

/** structured clone hands Uint8Array views across the boundary — normalize
 * back to Buffer (byte comparison, not instanceof, is what matters). */
function asBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  return Buffer.alloc(0)
}

/** Revive Buffers inside a hook output payload (byte-identical to the core's). */
function normalizeHookOutput(op: string, result: unknown): unknown {
  if (result == null || typeof result !== 'object') return result
  const r = result as Record<string, unknown>
  if (op === 'runOnConnect') return r
  if (op === 'runWsMessage' || op === 'runOnWebSocketMessage') {
    const revive = (list: unknown): unknown =>
      Array.isArray(list)
        ? list.map((inj) => {
            const w = (inj ?? {}) as Record<string, unknown>
            return { ...w, data: asBuffer(w.data) }
          })
        : list
    return { ...r, payload: asBuffer(r.payload), toClient: revive(r.toClient), toServer: revive(r.toServer) }
  }
  if (op === 'runBeforeRequest' || op === 'runBeforeResponse') return { ...r, body: asBuffer(r.body) }
  return r
}

/** Structured-clone-safe input normalization before postMessage (Buffers may
 * arrive as plain Uint8Array views when relay code re-wrapped them). */
function normalizeHookInput(input: unknown): unknown {
  if (input == null || typeof input !== 'object') return input
  const r = input as Record<string, unknown>
  if (typeof r.payload === 'string' || r.payload instanceof Buffer || r.payload instanceof Uint8Array) {
    return { ...r, payload: asBuffer(r.payload) }
  }
  if (r.body instanceof Buffer || r.body instanceof Uint8Array) {
    return { ...r, body: asBuffer(r.body) }
  }
  return r
}

/**
 * Public scripting facade (identical surface to the former in-process
 * ScriptRunner): proxies every call to the worker over RPC, mirrors the
 * synchronous predicates (hasScripts/has*Scripts/hasWebSocketHooks) and the
 * master `toolEnabled` switch host-side, and enforces the kill/respawn
 * backstop. Constructing it spawns nothing; the worker starts lazily on the
 * first RPC (rules application / first hook use).
 */
export class ScriptRunner {
  private conn: Conn | null = null
  private seq = 0
  /** host-side mirrors of the worker state (re-applied after a respawn) */
  private modulesDir: string | null = null
  private lastEntries: ScriptEntry[] = []
  private inventoryRevision = 0
  private lastEnvironments: ScriptEnvironment[] = []
  private lastActiveEnvironmentId?: string
  private executionMode: 'first' | 'all' = 'first'
  private _toolEnabled: boolean | undefined = undefined
  /** last-known hook inventory + compile errors (worker answers async) */
  private counts: HookCounts = ZERO_COUNTS
  private compileErrors: string[] = []
  /** receives sandbox console output (forwarded scriptLog events) */
  private logSink: ((level: 'log' | 'warn' | 'error', script: string, text: string) => void) | null = null
  /** WS scopes handed out (scope id resolved asynchronously from the worker) */
  private wsScopeSeq = 0
  private wsScopePending = new Map<number, Promise<{ scopeId?: string | null } | null>>()
  /** set by dispose(): suppresses the warm respawn until the next real use */
  private disposed = false
  /** Startup owns its bounded retry rather than the background respawn path. */
  private warmupTask: Promise<void> | null = null

  constructor(modulesDir?: string) {
    if (modulesDir) this.modulesDir = modulesDir
  }

  /** Wire the sink that receives script console.log output (Console Log panel). */
  setLogSink(sink: ((level: 'log' | 'warn' | 'error', script: string, text: string) => void) | null): void {
    this.logSink = sink
  }

  /** Wire the directory that `require()` resolves user modules from. */
  setModulesDir(dir: string): void {
    this.modulesDir = dir
    if (this.conn) void this.call('init', { modulesDir: dir })
  }

  async resetSharedState(): Promise<void> { if (this.conn || this.hasConfiguredScripts()) await this.call('resetSharedState', {}) }
  setExecutionMode(mode: 'first' | 'all'): void {
    this.executionMode = mode === 'all' ? 'all' : 'first'
    if (this.conn) void this.call('setExecutionMode', { mode: this.executionMode })
  }

  getModulesDir(): string | null {
    return this.modulesDir
  }

  setEnvironments(environments: ScriptEnvironment[], activeEnvironmentId?: string): void {
    // snapshot first: a lazy spawn triggered below must resync the new state
    this.lastEnvironments = Array.isArray(environments) ? environments : []
    this.lastActiveEnvironmentId = activeEnvironmentId
    if (this.conn) void this.call('setEnvironments', { environments: this.lastEnvironments, activeEnvironmentId })
  }

  /** Compile and cache scripts in the worker; failures arrive asynchronously
   * and are cached for getCompileErrors()/flushCompileErrors(). */
  setScripts(entries: ScriptEntry[]): void {
    this.lastEntries = Array.isArray(entries) ? entries : []
    this.inventoryRevision++
    const total = this.lastEntries.filter(entry => entry.enabled).length
    // Until compilation is acknowledged, preserve every possible hook path.
    // Otherwise a first request/WS upgrade can skip newly installed scripts.
    this.counts = total ? { total, request: true, response: true, ws: true } : ZERO_COUNTS
    if (!this.hasConfiguredScripts()) {
      this.compileErrors = []
    }
    // Empty inventories are common: a plain proxy must not require a worker.
    // Existing workers still receive empty inventories to clear old scripts.
    if (this.conn || this.hasConfiguredScripts()) void this.call('setScripts', { entries: this.lastEntries })
  }

  private hasConfiguredScripts(): boolean { return this.lastEntries.some(entry => entry.enabled) }

  getCompileErrors(): string[] {
    return [...this.compileErrors]
  }

  /** master switch (CLI `scripting off`); absent = enabled */
  get toolEnabled(): boolean | undefined {
    return this._toolEnabled
  }

  set toolEnabled(value: boolean | undefined) {
    this._toolEnabled = value
    if (this.conn) void this.call('setToolEnabled', { value })
  }

  hasScripts(): boolean {
    return this._toolEnabled !== false && this.counts.total > 0
  }

  /** True when any enabled script hooks the response phase (forces buffering). */
  hasResponseScripts(): boolean {
    return this._toolEnabled !== false && this.counts.response
  }

  /** True when any enabled script hooks the request phase (forces buffering). */
  hasRequestScripts(): boolean {
    return this._toolEnabled !== false && this.counts.request
  }

  /** True when any enabled script hooks WS messages (enables frame-rewrite mode). */
  hasWebSocketHooks(): boolean {
    return this._toolEnabled !== false && this.counts.ws
  }

  /** Run every applicable script's onConnect; applies request retargeting. */
  async runOnConnect(input: ScriptConnectInput): Promise<ScriptConnectOutput> {
    if (!this.hasConfiguredScripts()) return { ran: false, host: input.host, port: input.port, scheme: input.scheme, logs: [], errors: [] }
    return (await this.call('runOnConnect', { input: normalizeHookInput(input) })) as ScriptConnectOutput
  }

  /** Run every applicable script's onBeforeRequest against the request. */
  async runBeforeRequest(input: ScriptRunInput): Promise<ScriptRunOutput> {
    if (!this.hasConfiguredScripts()) return { ran: false, headers: input.headers, body: input.body, logs: [], errors: [] }
    return (await this.call('runBeforeRequest', { input: normalizeHookInput(input) })) as ScriptRunOutput
  }

  async runMockResponse(input: ScriptResponseRunInput): Promise<ScriptResponseRunOutput | null> {
    if (this.toolEnabled === false || !this.lastEntries.some((entry) => entry.enabled && entry.mockApi && (!entry.url || urlPatternToRegExp(entry.url, entry.isRegex).test(input.url)))) return null
    const out = await this.runBeforeResponse({ ...input, mockOnly: true })
    if (!out.ran || out.errors.length) { if(out.errors.length) this.logSink?.('error', 'Mock API', out.errors.join('; ')); return null }
    return out
  }

  /** Run every applicable script's onBeforeResponse against the response. */
  async runBeforeResponse(input: ScriptResponseRunInput): Promise<ScriptResponseRunOutput> {
    if (!this.hasConfiguredScripts()) return { ran: false, status: input.status, statusMessage: input.statusMessage, headers: input.headers, body: input.body, logs: [], errors: [] }
    return (await this.call('runBeforeResponse', { input: normalizeHookInput(input) })) as ScriptResponseRunOutput
  }

  /** Run applicable scripts' onWebSocketMessage against one complete message. */
  async runOnWebSocketMessage(input: ScriptWsMessageInput): Promise<ScriptWsMessageOutput> {
    if (!this.hasConfiguredScripts()) return { ran: false, dropped: false, payload: input.payload, logs: [], errors: [] }
    return (await this.call('runOnWebSocketMessage', { input: normalizeHookInput(input) })) as ScriptWsMessageOutput
  }

  /**
   * Per-connection WS scope. The original API resolved the scope synchronously;
   * across RPC the scope id arrives asynchronously, so a scope handle is
   * always returned once any WS script is installed and message calls await
   * the worker's scope decision (no match → byte-identical pass-through).
   */
  createWsScope(url: string, metadata?: import('./scripting').ScriptWsMetadata): (((input: ScriptWsMessageInput) => Promise<ScriptWsMessageOutput>) & { dispose(): void }) | null {
    if (!this.hasConfiguredScripts()) return null
    const seq = ++this.wsScopeSeq
    const conn = this.ensure()
    const decision = this.track(conn, ++this.seq, 'createWsScope', { url, metadata }) as Promise<{ scopeId?: string | null } | null>
    this.wsScopePending.set(seq, decision)
    void decision.finally(() => this.wsScopePending.delete(seq))
    let disposed = false
    const run = async (input: ScriptWsMessageInput): Promise<ScriptWsMessageOutput> => {
      const resolved = await decision
      const scopeId = resolved?.scopeId
      if (!scopeId || disposed || conn.killed || this.conn !== conn) {
        return { ran: false, dropped: false, payload: input.payload, logs: [], errors: [] }
      }
      const out = await this.track(conn, ++this.seq, 'runWsMessage', { scopeId, input: normalizeHookInput(input) })
      return normalizeHookOutput('runWsMessage', out) as ScriptWsMessageOutput
    }
    return Object.assign(run, { dispose: (): void => {
      if (disposed) return
      disposed = true
      void decision.then((resolved) => {
        if (resolved?.scopeId && !conn.killed && this.conn === conn) {
          void this.track(conn, ++this.seq, 'releaseWsScope', { scopeId: resolved.scopeId })
        }
      })
    } })
  }

  /** Log lines collected by compile-time failures, surfaced via capture notes. */
  flushCompileErrors(): string[] {
    const out = this.compileErrors
    this.compileErrors = []
    return out
  }

  /** Terminate the worker (ProxyServer stop / engine teardown). The next call
   * lazily respawns + resyncs, so stop()/start() cycles keep scripting alive. */
  async dispose(): Promise<void> {
    this.disposed = true
    const conn = this.conn
    this.conn = null
    this.wsScopePending.clear()
    if (!conn) return
    this.killConn(conn, 'scripting worker disposed')
    await conn.worker.terminate().catch(() => undefined)
  }

  /* ------------------------------------------------------------------ */
  /* worker lifecycle + RPC                                              */

  /** Spawn the worker if needed and replay the host-side state snapshot. */
  private ensure(): Conn {
    if (this.conn) return this.conn
    this.disposed = false // any real use re-arms the lazy spawn
    const worker = new Worker(path.join(__dirname, 'scripting-worker.js'))
    const conn: Conn = { worker, pendings: new Map(), boot: [], lastHook: null, killed: false }
    this.conn = conn
    worker.on('message', (msg: RpcResponse & { event?: string }) => this.onMessage(conn, msg))
    worker.on('exit', () => this.onExit(conn))
    worker.on('error', () => {
      /* uncaught worker exception: the following 'exit' settles pendings */
    })
    // replay order mirrors ProxyServer.setRules: init → scripts → env → switch
    conn.boot.push(this.track(conn, ++this.seq, 'init', { modulesDir: this.modulesDir }))
    conn.boot.push(this.track(conn, ++this.seq, 'setScripts', { entries: this.lastEntries }))
    conn.boot.push(this.track(conn, ++this.seq, 'setExecutionMode', { mode: this.executionMode }))
    if (this.lastEnvironments.length > 0 || this.lastActiveEnvironmentId !== undefined) {
      conn.boot.push(
        this.track(conn, ++this.seq, 'setEnvironments', {
          environments: this.lastEnvironments,
          activeEnvironmentId: this.lastActiveEnvironmentId
        })
      )
    }
    conn.boot.push(this.track(conn, ++this.seq, 'setToolEnabled', { value: this._toolEnabled }))
    return conn
  }

  /**
   * Resolve once the (lazily spawned) worker has booted and re-applied the
   * last-known scripts/environments/switch state. ProxyServer.start() awaits
   * this so the first request after the listener is up always sees the
   * compiled script inventory.
   */
  warmup(): Promise<void> {
    if (this.warmupTask) return this.warmupTask
    if (!this.hasConfiguredScripts()) return Promise.resolve()
    const task = this.bootForTraffic()
    this.warmupTask = task
    const clear = (): void => { if (this.warmupTask === task) this.warmupTask = null }
    void task.then(clear, clear)
    return task
  }

  private async bootForTraffic(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const conn = this.ensure()
      await Promise.all(conn.boot)
      // Fail-open boot RPCs do not prove readiness: wait for one replacement.
      // dispose() settles those RPCs too, and must never restart startup.
      if (this.disposed || !this.hasConfiguredScripts() || (this.conn === conn && !conn.killed)) return
    }
    await this.dispose()
    throw new Error('Scripting worker failed to initialize after 2 attempts')
  }

  /** Issue one RPC on the current (or freshly spawned) worker. Never rejects:
   * failures resolve into the caller's fail-open output. */
  private call(op: string, payload?: unknown): Promise<unknown> {
    const conn = this.ensure()
    const id = ++this.seq
    return this.track(conn, id, op, payload)
  }

  /** Register + send one RPC; resolves with the result, a synthesized
   * fail-open output, or null (non-hook ops) on worker failure. */
  private track(conn: Conn, id: number, op: string, payload: unknown): Promise<unknown> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        conn.pendings.delete(id)
        resolve(this.failResult(op, payload, conn.lastHook))
        this.killConn(conn, `scripting worker unresponsive for ${op} (>${RPC_BACKSTOP_MS}ms); respawned`)
      }, RPC_BACKSTOP_MS)
      conn.pendings.set(id, {
        op,
        payload,
        inventoryRevision: op === 'setScripts' ? this.inventoryRevision : undefined,
        settle: (value: unknown) => {
          clearTimeout(timer)
          resolve(value)
        }
      })
      this.post(conn, { id, op, payload })
    })
  }

  private post(conn: Conn, msg: RpcRequest): void {
    try {
      conn.worker.postMessage(msg)
    } catch (err) {
      // structured-clone failure (or dead worker): fail the op open
      const pending = conn.pendings.get((msg as unknown as { id: number }).id)
      if (pending) {
        conn.pendings.delete((msg as unknown as { id: number }).id)
        pending.settle(this.failResult(pending.op, pending.payload, conn.lastHook, (err as Error).message))
      }
    }
  }

  private onMessage(conn: Conn, msg: RpcResponse & { event?: string }): void {
    if (msg && msg.event === 'scriptLog') {
      const e = msg as unknown as { level: 'log' | 'warn' | 'error'; script: string; text: string }
      try {
        this.logSink?.(e.level, e.script, e.text)
      } catch {
        /* ignore */
      }
      return
    }
    if (msg && msg.event === 'hookStart') {
      const e = msg as unknown as { script: string; hook: string }
      conn.lastHook = { script: e.script, hook: e.hook }
      return
    }
    const res = msg as RpcResponse
    const pending = conn.pendings.get(res?.id)
    if (!pending) return
    conn.pendings.delete(res.id)
    if (res.ok && pending.op === 'setScripts' && pending.inventoryRevision === this.inventoryRevision) {
      // refresh the host-side hook inventory + compile-error cache (mirrors
      // ScriptRunnerCore state; also refreshed by every respawn resync)
      const r = (res.result ?? null) as { compileErrors?: string[]; counts?: HookCounts } | null
      this.compileErrors = Array.isArray(r?.compileErrors) ? (r?.compileErrors as string[]) : []
      this.counts = r?.counts ?? ZERO_COUNTS
    }
    pending.settle(res.ok ? normalizeHookOutput(pending.op, res.result) : this.failResult(pending.op, pending.payload, conn.lastHook, res.error))
  }

  /** Unexpected worker death: fail every in-flight call open, respawn + resync. */
  private onExit(conn: Conn): void {
    if (conn.killed) return
    for (const [id, pending] of conn.pendings) {
      conn.pendings.delete(id)
      pending.settle(this.failResult(pending.op, pending.payload, conn.lastHook, 'scripting worker exited unexpectedly'))
    }
    if (this.conn === conn) this.conn = null
    try {
      this.logSink?.('error', 'script-worker', 'scripting worker exited unexpectedly; state re-synced on respawn')
    } catch {
      /* ignore */
    }
    // warm respawn so the next request hits a ready worker (skipped post-dispose)
    if (!this.disposed && !this.warmupTask && this.hasConfiguredScripts()) void this.ensure()
  }

  /** Terminate a wedged/disposed worker, fail everything pending open, and
   * asynchronously respawn + resync (snapshot re-sent by ensure()). */
  private killConn(conn: Conn, reason: string): void {
    if (conn.killed) return
    conn.killed = true
    for (const [id, pending] of conn.pendings) {
      conn.pendings.delete(id)
      pending.settle(this.failResult(pending.op, pending.payload, conn.lastHook, reason))
    }
    if (this.conn === conn) this.conn = null
    try {
      this.logSink?.('warn', 'script-worker', reason)
    } catch {
      /* ignore */
    }
    void conn.worker.terminate().catch(() => undefined)
    // warm respawn so the next request hits a ready worker (skipped post-dispose)
    if (!this.disposed && !this.warmupTask && this.hasConfiguredScripts()) void this.ensure()
  }

  /**
   * The fail-open resolution of a hook call, byte-identical to the in-process
   * withTimeout rejection path: the core's catch blocks push
   * `script "X" <hook>: <message>` into the output `errors` array and the
   * mutation accumulators keep the untouched input (consumers append the
   * errors as a transaction note and forward the flow unchanged). The script
   * name comes from the worker's pre-invocation hookStart event. Non-hook ops
   * resolve null (callers keep their last-known state).
   */
  private failResult(op: string, payload: unknown, lastHook: Conn['lastHook'], error?: string): unknown {
    const hook = HOOK_OPS[op]
    if (!hook) return null
    const input = ((payload ?? {}) as { input?: Record<string, unknown> }).input ?? {}
    const scriptName = lastHook && lastHook.hook === hook ? lastHook.script : 'unknown'
    const message =
      error ??
      `${scriptName} ${hook} timed out after ${HOOK_TIMEOUT_MS}ms`
    const errors = [`script "${scriptName}" ${hook}: ${message}`]
    switch (op) {
      case 'runOnConnect':
        return {
          ran: true,
          host: input.host,
          port: input.port,
          scheme: input.scheme,
          logs: [],
          errors
        }
      case 'runBeforeRequest': {
        const headers = (input.headers as HeaderEntry[]) ?? []
        return {
          ran: true,
          headers: recordToEntries(entriesToRecord(headers)),
          body: asBuffer(input.body),
          logs: [],
          errors
        }
      }
      case 'runBeforeResponse': {
        const headers = (input.headers as HeaderEntry[]) ?? []
        return {
          ran: true,
          status: input.status,
          statusMessage: input.statusMessage,
          headers: recordToEntries(entriesToRecord(headers)),
          body: asBuffer(input.body),
          logs: [],
          errors
        }
      }
      default:
        // WS scopes: `ran` only flips after a hook completes, so a kill keeps
        // the message pass-through (raw wire bytes) exactly like today.
        return {
          ran: false,
          dropped: false,
          payload: asBuffer(input.payload),
          logs: [],
          errors,
          close: false,
          toClient: [],
          toServer: []
        }
    }
  }
}
