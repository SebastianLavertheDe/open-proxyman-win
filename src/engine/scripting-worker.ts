// Scripting worker entry: runs the node:vm script execution core
// (ScriptRunnerCore) inside a dedicated worker_threads Worker spawned by the
// engine process (host facade: scripting-host.ts). A synchronous endless loop
// or native blocking call in a script hook can then only pin THIS thread; the
// host enforces an RPC round-trip backstop, terminates the wedged worker and
// respawns a fresh one with the last-known scripts/environments/switch state,
// so the proxy process itself never freezes.
//
// Serves the RPC contract over parentPort (structured clone):
//   { id, op, payload } → { id, ok: true, result } | { id, ok: false, error }
// plus async events: { event: 'scriptLog', level, script, text } (sandbox
// console output → host sink) and { event: 'hookStart', script, hook } fired
// right before each hook invocation (the host uses it to attribute a
// dead-worker failure to the concrete script in its synthesized fail-open
// output). Ops: init, setScripts, setEnvironments, setToolEnabled,
// runOnConnect, runBeforeRequest, runBeforeResponse, runOnWebSocketMessage,
// createWsScope (returns a scope id), runWsMessage(scopeId, input).
import { parentPort } from 'node:worker_threads'
import { ScriptRunnerCore } from './scripting'
import type { ScriptEntry } from '@shared/protocol'
import type {
  ScriptConnectInput,
  ScriptRunInput,
  ScriptResponseRunInput,
  ScriptWsMessageInput,
  ScriptWsMessageOutput
} from './scripting'
import type { RpcRequest, RpcResponse } from './scripting-host'

const port = parentPort
if (!port) throw new Error('scripting-worker must run inside a worker_threads Worker')

const core = new ScriptRunnerCore()

// sandbox console output crosses back to the host sink as scriptLog events
core.setLogSink((level, script, text) => {
  port.postMessage({ event: 'scriptLog', level, script, text })
})
// pre-invocation notice: lets the host name the script that wedged the thread
core.setHookStartListener((script, hook) => {
  port.postMessage({ event: 'hookStart', script, hook })
})

/** Per-connection WS scopes (createWsScope re-evaluates sources in a fresh
 * sandbox inside this worker; per-connection top-level state is preserved). */
const wsScopes = new Map<string, (input: ScriptWsMessageInput) => Promise<ScriptWsMessageOutput>>()
let wsScopeSeq = 0

/** structured clone may deliver plain Uint8Array views — the core's byte
 * comparisons (.equals) need Buffer instances. */
function asBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  return Buffer.alloc(0)
}

function normalizeInput<T>(input: unknown): T {
  const r = { ...((input ?? {}) as Record<string, unknown>) }
  if ('requestBody' in r) r['requestBody'] = asBuffer(r['requestBody'])
  if ('body' in r) r['body'] = asBuffer(r['body'])
  if ('payload' in r) r['payload'] = asBuffer(r['payload'])
  return r as T
}

/** Revive Buffers inside outputs the core returns (body/payload/WsInject). */
function normalizeOutput(result: unknown): unknown {
  if (result == null || typeof result !== 'object') return result
  const r = { ...(result as Record<string, unknown>) }
  if ('body' in r) r['body'] = asBuffer(r['body'])
  if ('payload' in r) r['payload'] = asBuffer(r['payload'])
  for (const key of ['toClient', 'toServer']) {
    if (Array.isArray(r[key])) {
      r[key] = (r[key] as unknown[]).map((inj) => ({ ...(inj as Record<string, unknown>), data: asBuffer((inj as Record<string, unknown>)['data']) }))
    }
  }
  return r
}

/** Pass-through WS output (used when a scope vanished with a respawned worker;
 * the host has already failed the original call open by then). */
function emptyWsOutput(input: ScriptWsMessageInput): ScriptWsMessageOutput {
  return { ran: false, dropped: false, payload: input.payload, logs: [], errors: [], close: false, toClient: [], toServer: [] }
}

async function handle(op: string, payload: Record<string, unknown> | undefined): Promise<unknown> {
  switch (op) {
    case 'resetSharedState': core.resetSharedState(); return {}
    case 'setExecutionMode': core.setExecutionMode(payload?.mode === 'all' ? 'all' : 'first'); return {}
    case 'init':
      core.setModulesDir(String((payload ?? {})['modulesDir'] ?? ''))
      return {}
    case 'setScripts': {
      core.setScripts(((payload ?? {})['entries'] as ScriptEntry[]) ?? [])
      return { compileErrors: core.getCompileErrors(), counts: core.hookCounts() }
    }
    case 'setEnvironments': {
      const p = payload ?? {}
      core.setEnvironments((p['environments'] as Parameters<ScriptRunnerCore['setEnvironments']>[0]) ?? [], p['activeEnvironmentId'] as string | undefined)
      return {}
    }
    case 'setToolEnabled':
      core.toolEnabled = (payload ?? {})['value'] as boolean | undefined
      return {}
    case 'runOnConnect':
      return normalizeOutput(await core.runOnConnect(normalizeInput<ScriptConnectInput>((payload ?? {})['input'])))
    case 'runBeforeRequest':
      return normalizeOutput(await core.runBeforeRequest(normalizeInput<ScriptRunInput>((payload ?? {})['input'])))
    case 'runBeforeResponse':
      return normalizeOutput(await core.runBeforeResponse(normalizeInput<ScriptResponseRunInput>((payload ?? {})['input'])))
    case 'runOnWebSocketMessage':
      return normalizeOutput(await core.runOnWebSocketMessage(normalizeInput<ScriptWsMessageInput>((payload ?? {})['input'])))
    case 'createWsScope': {
      const metadata = (payload ?? {})['metadata'] as import('./scripting').ScriptWsMetadata | undefined
      if (metadata?.handshake?.body) metadata.handshake.body = asBuffer(metadata.handshake.body)
      if (metadata?.handshake?.responseBody) metadata.handshake.responseBody = asBuffer(metadata.handshake.responseBody)
      const scope = core.createWsScope(String((payload ?? {})['url'] ?? ''), metadata)
      if (!scope) return { scopeId: null }
      const scopeId = `ws-${++wsScopeSeq}`
      wsScopes.set(scopeId, scope)
      return { scopeId }
    }
    case 'runWsMessage': {
      const p = payload ?? {}
      const scopeId = String(p['scopeId'] ?? '')
      const scope = wsScopes.get(scopeId)
      if (!scope) return emptyWsOutput(normalizeInput<ScriptWsMessageInput>(p['input']))
      return normalizeOutput(await scope(normalizeInput<ScriptWsMessageInput>(p['input'])))
    }
    case 'releaseWsScope':
      wsScopes.delete(String(payload?.['scopeId'] ?? ''))
      return {}
    default:
      throw new Error(`unknown scripting op: ${op}`)
  }
}

port.on('message', (msg: RpcRequest) => {
  const { id, op } = msg ?? ({} as RpcRequest)
  void handle(op, (msg ?? {}).payload as Record<string, unknown> | undefined)
    .then((result) => {
      port.postMessage({ id, ok: true, result } as RpcResponse)
    })
    .catch((err: Error) => {
      port.postMessage({ id, ok: false, error: err?.message ?? String(err) } as RpcResponse)
    })
})
