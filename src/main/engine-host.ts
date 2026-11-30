// Engine host: wraps the utilityProcess child hosting the proxy engine.
import { app, utilityProcess } from 'electron'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { EngineStatus, TrafficRow, PendingBreakpoint } from '@shared/protocol'
import { ENGINE_RESULT_KEY, type EngineResultCommand } from '@shared/protocol'
import { ClientScanner } from './client-scanner'

export interface EngineInit {
  port: number
  host: string
  dataDir: string
}

type EngineEventListener = (channel: string, ...args: unknown[]) => void

export class EngineHost {
  private child: Electron.UtilityProcess | null = null
  private requestId = 0
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; command?: string }>()
  private ready: Promise<void> | null = null
  /** commands whose unregistered reply was already warned about (warn once) */
  private warnedCommands = new Set<string>()
  /** exit observers (lifecycle: restore system proxy when the engine dies) */
  private exitCallbacks = new Set<() => void>()
  public lastStatus: EngineStatus | null = null
  public caPem = ''
  public scanner: ClientScanner
  private attributionEnabled = true

  constructor(
    private events: EngineEventListener,
    private getDataDir: () => string
  ) {
    this.scanner = new ClientScanner(this.getDataDir(), () => {
      this.events('engine:clients', this.scanner.knownClients())
    })
  }

  /**
   * Fork the engine utility process and wait for its `ready` handshake.
   * Exactly ONE init is sent — the caller's `init` (posted right after fork,
   * before any other traffic). Sending a default here AND the real init from
   * main used to construct ProxyServer twice, the second overwriting the
   * server reference and leaking the first instance.
   */
  spawn(init: EngineInit): Promise<void> {
    if (this.ready) return this.ready
    const ready = new Promise<void>((resolve, reject) => {
      // engine is built as a sibling entry (out/main/engine.js). When this
      // module is code-split into a chunk (e.g. shared with the startup
      // probe entry), __dirname points at chunks/ instead — fall back to the
      // bundle root so the fork path stays correct in both layouts.
      const sibling = path.join(__dirname, 'engine.js')
      const enginePath = fs.existsSync(sibling) ? sibling : path.join(__dirname, '../engine.js')
      this.child = utilityProcess.fork(enginePath, [], {
        serviceName: 'OpenProxyman Engine',
        stdio: 'inherit'
      })
      const child = this.child
      const waitForReady = (message: unknown): void => {
        if (this.child !== child) return
        const msg = message as { type: string; caPem?: string }
        if (msg?.type === 'ready') {
          this.caPem = msg.caPem ?? ''
          this.child?.off('message', waitForReady)
          resolve()
        }
      }
      this.child.on('message', waitForReady)
      this.child.on('message', (message: unknown) => {
        if (this.child === child) this.handleEngineMessage(message)
      })
      this.child.on('exit', (code: number) => {
        if (this.child !== child) return
        this.child = null
        this.lastStatus = null
        this.ready = null
        for (const pending of this.pending.values()) pending.reject(new Error(`Engine exited (${code})`))
        this.pending.clear()
        this.events('engine-exit', code)
        for (const cb of [...this.exitCallbacks]) {
          try {
            cb()
          } catch {
            /* observer errors must not break teardown */
          }
        }
        reject(new Error(`engine exited with code ${code}`))
      })
      try {
        this.child.postMessage({ type: 'init', ...init })
      } catch (error) {
        this.child = null
        child.kill()
        reject(error)
      }
    })
    this.ready = ready
    void ready.catch(() => { if (this.ready === ready) this.ready = null })
    return ready
  }

  /** Observe engine process exit (lifecycle wiring). Returns an unsubscriber. */
  onExit(cb: () => void): () => void {
    this.exitCallbacks.add(cb)
    return () => { this.exitCallbacks.delete(cb) }
  }

  /** Terminate the engine process (tests / teardown). */
  kill(): void {
    this.child?.kill()
  }

  private handleEngineMessage(message: unknown): void {
    const msg = message as {
      type: string
      status?: EngineStatus
      rows?: TrafficRow[]
      ids?: string[]
      pending?: PendingBreakpoint
      log?: { level: string; message: string; script?: string; text?: string; at?: number }
      requestId?: number
      error?: string
    }
    switch (msg?.type) {
      case 'pacRequest':
        this.events('engine:pacRequest', msg)
        break
      case 'cleanup':
        this.events('engine:cleanup', msg)
        break
      case 'status':
        this.lastStatus = msg.status ?? null
        this.events('engine:status', msg.status)
        break
      case 'rows':
        this.events('engine:rows', msg.rows)
        this.scanner.observeClients((msg.rows ?? []).flatMap((row) => row.client ? [row.client] : []))
        break
      case 'removed':
        this.events('engine:removed', msg.ids)
        break
      case 'reset':
        this.events('engine:reset')
        break
      case 'breakpoint':
        this.events('engine:breakpoint', msg.pending)
        break
      case 'log':
        this.events('engine:log', msg.log)
        break
      case 'scriptLog':
        this.events('engine:scriptLog', msg.log)
        break
      case 'accessControlPrompt': {
        const p = msg as unknown as { id: number; ip: string }
        this.events('engine:accessControlPrompt', { id: p.id, ip: p.ip })
        break
      }
      case 'detail':
      case 'detailUpdate':
      case 'composeResult':
      case 'filterSearchResult':
      case 'exportLogFlowsResult':
      case 'listFlowsResult':
      case 'closeWebSocketResult':
      case 'startResult':
      case 'stopResult':
      case 'scriptResetStateResult':
      case 'regenerateCertificateResult': {
        if (msg.requestId !== undefined) {
          const pendingReq = this.pending.get(msg.requestId)
          if (pendingReq) {
            this.pending.delete(msg.requestId)
            if (typeof msg.error === 'string') pendingReq.reject(new Error(msg.error))
            else pendingReq.resolve(this.resultOf(pendingReq.command, msg as unknown as Record<string, unknown>))
          }
        }
        break
      }
      default:
        break
    }
  }

  /**
   * Extract a request's reply payload from the message via the
   * ENGINE_RESULT_KEY table (src/shared/protocol.ts) instead of guessing
   * fields. `command` is the `type:` the request was sent with; a command
   * missing from the table warns once and resolves undefined.
   */
  private resultOf(command: string | undefined, msg: Record<string, unknown>): unknown {
    const key = command !== undefined && command in ENGINE_RESULT_KEY ? ENGINE_RESULT_KEY[command as EngineResultCommand] : undefined
    if (key !== undefined) return msg[key]
    if (command !== undefined && !this.warnedCommands.has(command)) {
      this.warnedCommands.add(command)
      console.warn(
        `[engine-host] engine reply for command "${command}" has no ENGINE_RESULT_KEY entry — resolving undefined; declare the reply's result field in src/shared/protocol.ts`
      )
    }
    return undefined
  }

  send(message: Record<string, unknown>): void {
    this.child?.postMessage(message)
  }

  request<T>(message: Record<string, unknown>): Promise<T> {
    if (!this.child) return Promise.reject(new Error('Engine is not running'))
    const id = ++this.requestId
    const t = message.type
    const command = typeof t === 'string' ? t : undefined
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error('engine request timeout'))
        }
      }, command === 'compose' ? Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) + 5000 : 2147483647 : 30000)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T) },
        reject: (error) => { clearTimeout(timer); reject(error) }, command
      })
      try {
        this.send({ ...message, requestId: id })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  /** Client attribution for the Apps sidebar + icon resolution. */
  async attribute(localPort: number): Promise<{ processName?: string; displayName?: string; pid?: number; icon?: string } | null> {
    return this.scanner.attribute(localPort)
  }

  getDataDirectory(): string {
    return this.getDataDir()
  }

  appVersion(): string {
    return app.getVersion()
  }
}
