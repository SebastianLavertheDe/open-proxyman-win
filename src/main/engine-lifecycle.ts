import { availablePort } from '../shared/available-port'
// Engine startup/shutdown lifecycle — shared by the app main process and the
// startup probe (out/main/probe.js, run under Electron) so the production
// code path itself is under automated test:
//   - start is AWAITABLE: system-proxy takeover happens only after the
//     engine confirms its listener is up; a bind failure returns {ok:false}
//     without touching the system proxy
//   - when the engine process exits while the proxy is still overridden,
//     the system proxy is restored automatically
import type { EngineHost } from './engine-host'

/** Minimal system-proxy surface used here (real manager or test spy). */
export interface SystemProxyLike {
  readonly isOverridden: boolean
  override(host: string, port: number, bypassList?: string[]): Promise<boolean>
  restore(): Promise<unknown>
}

export interface EngineLifecycleDeps {
  engine: EngineHost
  systemProxy: SystemProxyLike
  getSettings: () => { listenPort?: number; listenHost?: string; autoOverrideSystemProxy?: boolean; autoSelectAvailablePort?: boolean; autoSelectPortAtLaunch?: boolean; httpMode?: 'system' | 'all' | 'localhost' } | null | undefined
  dataDir: () => string
  /** custom-certificate payload pushed to the engine right after spawn */
  customCerts?: () => unknown
  rules?: () => { bypassHosts?: string[] } | null
  /** automated-harness opt-out: never touch the real system proxy */
  noSystemProxy?: boolean
}

export interface EngineStartResult {
  ok: boolean
  overridden: boolean
  error?: string
  port?: number
}

/**
 * Awaitable engine start. The engine reports its own bind result
 * (startResult): a port conflict reaches the caller as {ok:false} INSTEAD of
 * crashing the engine process while the system proxy had already been
 * repointed at it.
 */
export async function startEngineWithLifecycle(
  deps: EngineLifecycleDeps,
  opts: { port?: number; host?: string; overrideSystemProxy?: boolean }
): Promise<EngineStartResult> {
  const settings = deps.getSettings()
  let port = opts?.port ?? settings?.listenPort ?? 9090
  const host = settings?.httpMode === 'localhost' ? '127.0.0.1' : settings?.httpMode === 'all' ? '0.0.0.0' : opts?.host ?? settings?.listenHost ?? '127.0.0.1'
  if (settings?.autoSelectAvailablePort || settings?.autoSelectPortAtLaunch) port = await availablePort(settings.autoSelectPortAtLaunch ? 0 : port, host)
  await deps.engine.spawn({
    port,
    host,
    dataDir: deps.dataDir()
  })
  if (settings) deps.engine.send({ type: 'settings', settings })
  const rules = deps.rules?.()
  if (rules) deps.engine.send({ type: 'rules', rules })
  const certs = deps.customCerts?.()
  if (certs !== undefined) deps.engine.send({ type: 'customCerts', payload: certs })
  const start = (await deps.engine.request<{ ok: boolean; error?: string; port?: number }>({ type: 'start', port, host }).catch((err: Error) => ({
    ok: false,
    error: err.message
  }))) as { ok: boolean; error?: string; port?: number }
  if (!start?.ok) {
    return { ok: false, overridden: false, error: start?.error ?? 'engine start failed' }
  }
  port = start.port ?? port
  let overridden = false
  const wantOverride = opts?.overrideSystemProxy ?? settings?.autoOverrideSystemProxy ?? true
  // Test harness opt-out: never touch the real system proxy in automated runs
  if (wantOverride && !deps.noSystemProxy) {
    overridden = await deps.systemProxy.override(host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host, port, rules?.bypassHosts)
    deps.engine.send({ type: 'systemProxy', overridden })
  }
  return { ok: true, overridden, port }
}

/**
 * Restore the system proxy when the engine process dies while it is still
 * overridden — otherwise traffic keeps routing into a dead proxy.
 */
export function wireEngineExitRestore(deps: EngineLifecycleDeps): void {
  deps.engine.onExit(() => {
    if (deps.systemProxy.isOverridden) {
      void deps.systemProxy
        .restore()
        .catch(() => undefined)
        .then(() => {
          deps.engine.send({ type: 'systemProxy', overridden: false })
        })
    }
  })
}
