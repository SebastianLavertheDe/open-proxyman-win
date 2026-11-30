import { afterEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({ scopes: new Map<string, string>(), seq: 0 }))
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events')
  return { Worker: class extends EventEmitter {
    postMessage(message: { id: number; op: string; payload?: { url?: string; scopeId?: string; input?: unknown } }): void {
      let result: unknown = {}
      if (message.op === 'createWsScope') {
        const scopeId = String(++fake.seq)
        fake.scopes.set(scopeId, message.payload?.url ?? '')
        result = { scopeId }
      } else if (message.op === 'releaseWsScope') fake.scopes.delete(message.payload?.scopeId ?? '')
      else if (message.op === 'setScripts') result = { counts: { total: 1, ws: true, request: false, response: false }, compileErrors: [] }
      queueMicrotask(() => this.emit('message', { id: message.id, ok: true, result }))
    }
    async terminate(): Promise<number> { return 0 }
  } }
})

const { ScriptRunner } = await import('../../src/engine/scripting-host')
let runner: InstanceType<typeof ScriptRunner> | undefined
afterEach(async () => { await runner?.dispose(); runner = undefined; fake.scopes.clear() })

describe('WebSocket script scope ownership', () => {
  it('releases scopes closed before the creation reply or the first message', async () => {
    runner = new ScriptRunner()
    runner.setScripts([{ id: 'ws', name: 'WebSocket hook', enabled: true, code: 'function onWebSocketMessage(message) { return message }' }])
    for (let i = 0; i < 100; i++) {
      const scope = runner.createWsScope('ws://fixture.invalid/' + i)!
      scope.dispose()
      scope.dispose()
    }
    await vi.waitFor(() => expect(fake.scopes.size).toBe(0))
  })
  it('closed scopes fail open without issuing another worker call', async () => {
    runner = new ScriptRunner()
    runner.setScripts([{ id: 'ws', name: 'WebSocket hook', enabled: true, code: 'function onWebSocketMessage(message) { return message }' }])
    const scope = runner.createWsScope('ws://fixture.invalid/')!
    await vi.waitFor(() => expect(fake.scopes.size).toBe(1))
    scope.dispose()
    const payload = Buffer.from('unchanged')
    const output = await scope({ direction: 'send', isBinary: false, payload })
    expect(output.payload).toEqual(payload)
    expect(output.ran).toBe(false)
    await vi.waitFor(() => expect(fake.scopes.size).toBe(0))
  })
})
