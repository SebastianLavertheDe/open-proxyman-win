import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventEmitter } from 'node:events'
import type { RpcRequest } from '../../src/engine/scripting-host'
import type { ScriptEntry, ScriptEnvironment } from '../../src/shared/protocol'
import { HOOK_TIMEOUT_MS } from '../../src/engine/scripting'

type WorkerDouble = EventEmitter & {
  messages: RpcRequest[]
  throwOps: Set<string>
  terminate: ReturnType<typeof vi.fn>
  reply(message: RpcRequest, result?: unknown): void
  replyBoot(): void
}
const fake = vi.hoisted(() => ({ workers: [] as WorkerDouble[], autoBoot: true }))
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events')
  return { Worker: class extends EventEmitter {
    messages: RpcRequest[] = []
    throwOps = new Set<string>()
    terminate = vi.fn(async () => 0)
    constructor() { super(); fake.workers.push(this) }
    postMessage(message: RpcRequest): void {
      if (this.throwOps.has(message.op)) throw new Error('cannot clone hook input')
      this.messages.push(message)
      if (fake.autoBoot && !message.op.startsWith('run')) queueMicrotask(() => this.reply(message))
    }
    reply(message: RpcRequest, result: unknown = {}): void {
      if (message.op === 'setScripts' && arguments.length < 2) {
        const entries = (message.payload as { entries: ScriptEntry[] }).entries
        const enabled = entries.some(entry => entry.enabled)
        result = { counts: { total: enabled ? 1 : 0, request: enabled, response: enabled, ws: enabled }, compileErrors: [] }
      }
      this.emit('message', { id: message.id, ok: true, result })
    }
    replyBoot(): void {
      for (const message of this.messages.filter(message => !message.op.startsWith('run'))) this.reply(message)
    }
  } }
})

const { ScriptRunner } = await import('../../src/engine/scripting-host')
let runner: InstanceType<typeof ScriptRunner> | undefined
const backstop = HOOK_TIMEOUT_MS + 1000
const requestInput = () => ({ method: 'POST', url: 'https://fixture.invalid/', headers: [{ name: 'X-Input', value: 'original' }], body: Buffer.from([0, 255, 128, 13, 10]) })
const responseInput = () => ({ ...requestInput(), body: Buffer.from([129, 0, 10, 255]), headers: [{ name: 'X-Response', value: 'separate' }], status: 202, statusMessage: 'Accepted' })
const wsInput = () => ({ direction: 'send' as const, isBinary: true, payload: Buffer.from([255, 0, 129]) })
const script: ScriptEntry = { id: 'enabled', name: 'Enabled script', enabled: true, code: 'function onBeforeRequest(request) { return request }' }
function configuredRunner(): InstanceType<typeof ScriptRunner> {
  const configured = new ScriptRunner()
  configured.setScripts([script])
  return configured
}
async function flush(): Promise<void> { for (let i = 0; i < 8; i++) await Promise.resolve() }
async function start(): Promise<WorkerDouble> {
  runner = configuredRunner()
  await runner.warmup()
  return fake.workers[0]
}

beforeEach(() => {
  fake.workers.length = 0
  fake.autoBoot = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(async () => {
  await runner?.dispose()
  runner = undefined
  vi.useRealTimers()
})

describe('scripting worker fault recovery', () => {
  it.each([[], [{ ...script, enabled: false }]])('does not start a worker for an inactive inventory: %j', async entries => {
    runner = new ScriptRunner()
    runner.setEnvironments([{ id: 'prod', name: 'Production', vars: { target: 'fixture' } }], 'prod')
    runner.toolEnabled = true
    runner.setExecutionMode('all')
    runner.setScripts(entries)
    await runner.warmup()
    await runner.resetSharedState()
    const input = requestInput(), response = responseInput(), websocket = wsInput()
    expect(await runner.runOnConnect({ url: input.url, host: 'fixture.invalid', port: 443, scheme: 'https' })).toMatchObject({ ran: false, host: 'fixture.invalid', port: 443, errors: [] })
    expect(await runner.runBeforeRequest(input)).toMatchObject({ ran: false, body: input.body, errors: [] })
    expect(await runner.runBeforeResponse(response)).toMatchObject({ ran: false, body: response.body, status: response.status, errors: [] })
    expect(await runner.runOnWebSocketMessage(websocket)).toMatchObject({ ran: false, payload: websocket.payload, errors: [] })
    expect(runner.createWsScope('wss://fixture.invalid/')).toBeNull()
    expect(fake.workers).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    runner.setScripts([script])
    await runner.warmup()
    expect(fake.workers).toHaveLength(1)
    expect(fake.workers[0].messages).toContainEqual(expect.objectContaining({ op: 'setEnvironments', payload: { environments: [{ id: 'prod', name: 'Production', vars: { target: 'fixture' } }], activeEnvironmentId: 'prod' } }))
    expect(runner.hasRequestScripts()).toBe(true)
  })

  it('replays the cached disabled tool switch, then enables scripting on the same worker', async () => {
    runner = new ScriptRunner()
    runner.toolEnabled = false
    runner.setEnvironments([{ id: 'dev', name: 'Development', vars: { key: 'value' } }], 'dev')
    expect(fake.workers).toHaveLength(0)
    runner.setScripts([script])
    await runner.warmup()
    const worker = fake.workers[0]
    expect(worker.messages).toContainEqual(expect.objectContaining({ op: 'setToolEnabled', payload: { value: false } }))
    expect(runner.hasRequestScripts()).toBe(false)
    runner.toolEnabled = true
    await flush()
    expect(runner.hasRequestScripts()).toBe(true)
    expect(worker.messages.at(-1)).toMatchObject({ op: 'setToolEnabled', payload: { value: true } })
    expect(fake.workers).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resets an existing worker even while every script is disabled', async () => {
    const worker = await start()
    runner!.setScripts([{ ...script, enabled: false }])
    await flush()
    await runner!.resetSharedState()
    expect(worker.messages.filter(message => message.op === 'resetSharedState')).toHaveLength(1)
    runner!.setScripts([script])
    await runner!.warmup()
    expect(worker.messages.slice(-2).map(message => message.op)).toEqual(['resetSharedState', 'setScripts'])
    expect(fake.workers).toHaveLength(1)
    expect(runner!.hasRequestScripts()).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('captures the first WebSocket after request-only scripts change, before the latest inventory acknowledgement', async () => {
    const worker = await start()
    fake.autoBoot = false
    const requestOnly = { counts: { total: 1, request: true, response: false, ws: false }, compileErrors: [] }
    runner!.setScripts([{ ...script, id: 'request-only' }])
    worker.reply(worker.messages.at(-1)!, requestOnly)
    expect(runner!.hasWebSocketHooks()).toBe(false)
    runner!.setScripts([{ ...script, id: 'another-request' }])
    const obsoleteInventory = worker.messages.at(-1)!
    runner!.setScripts([{ ...script, id: 'websocket', code: 'function onWebSocketMessage(ctx) { ctx.setPayload("rewritten") }' }])
    const latestInventory = worker.messages.at(-1)!
    expect(runner!.hasWebSocketHooks()).toBe(true)
    expect(runner!.hasResponseScripts()).toBe(true)
    // A slow reply for the prior configuration cannot close the first-WS gate.
    worker.reply(obsoleteInventory, requestOnly)
    expect(runner!.hasWebSocketHooks()).toBe(true)
    const scope = runner!.createWsScope('wss://fixture.invalid/')!
    expect(scope).not.toBeNull()
    worker.reply(worker.messages.at(-1)!, { scopeId: 'first-websocket' })
    const output = scope(wsInput())
    await flush()
    const message = worker.messages.at(-1)!
    expect(message).toMatchObject({ op: 'runWsMessage', payload: { scopeId: 'first-websocket' } })
    worker.reply(message, { ran: true, dropped: false, payload: new Uint8Array(Buffer.from('rewritten')), logs: [], errors: [] })
    expect((await output).payload).toEqual(Buffer.from('rewritten'))
    worker.reply(latestInventory, { counts: { total: 1, request: false, response: false, ws: true }, compileErrors: [] })
    expect(runner!.hasRequestScripts()).toBe(false)
    expect(runner!.hasResponseScripts()).toBe(false)
    expect(runner!.hasWebSocketHooks()).toBe(true)
    scope.dispose()
    await flush()
    worker.reply(worker.messages.at(-1)!)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['request', 'response'] as const)('keeps the first HTTP %s hook enabled while a cold worker compiles scripts', async phase => {
    fake.autoBoot = false
    runner = configuredRunner()
    const worker = fake.workers[0]
    expect(runner.hasScripts()).toBe(true)
    expect(phase === 'request' ? runner.hasRequestScripts() : runner.hasResponseScripts()).toBe(true)
    const pending = phase === 'request' ? runner.runBeforeRequest(requestInput()) : runner.runBeforeResponse(responseInput())
    const message = worker.messages.at(-1)!
    expect(message.op).toBe(phase === 'request' ? 'runBeforeRequest' : 'runBeforeResponse')
    expect(worker.messages.slice(0, -1).some(prior => prior.op === 'setScripts')).toBe(true)
    worker.reply(message, { ran: true, headers: [{ name: 'X-Installed', value: 'first-request' }], body: new Uint8Array([255, 1, 0]), status: 203, statusMessage: 'Modified', logs: [], errors: [] })
    expect(await pending).toMatchObject({ ran: true, headers: [{ name: 'X-Installed', value: 'first-request' }], body: Buffer.from([255, 1, 0]), errors: [] })
    worker.replyBoot()
    expect(vi.getTimerCount()).toBe(0)
  })
  it.each(['exit', 'timeout'] as const)('settles all concurrent hook calls once after %s and keeps their binary input', async fault => {
    const worker = await start()
    const request = requestInput(), response = responseInput(), websocket = wsInput()
    const settled = [vi.fn(), vi.fn(), vi.fn()]
    const pending = [
      runner!.runBeforeRequest(request).then(out => { settled[0](out); return out }),
      runner!.runBeforeResponse(response).then(out => { settled[1](out); return out }),
      runner!.runOnWebSocketMessage(websocket).then(out => { settled[2](out); return out })
    ]
    const oldRequests = worker.messages.filter(message => message.op.startsWith('run'))
    if (fault === 'exit') worker.emit('exit', 1)
    else await vi.advanceTimersByTimeAsync(backstop)
    const [requestOut, responseOut, wsOut] = await Promise.all(pending)
    expect(requestOut).toMatchObject({ body: request.body, headers: request.headers, ran: true })
    expect(responseOut).toMatchObject({ body: response.body, headers: response.headers, status: 202, statusMessage: 'Accepted', ran: true })
    expect(wsOut).toMatchObject({ payload: websocket.payload, dropped: false, ran: false })
    for (const output of [requestOut, responseOut, wsOut]) expect(output.errors.join(' ')).toMatch(fault === 'exit' ? /exited unexpectedly/ : /timed out|unresponsive/)
    expect(fake.workers).toHaveLength(2)
    for (const message of oldRequests) worker.reply(message, { body: Buffer.from('stale'), payload: Buffer.from('stale') })
    worker.emit('exit', 1)
    await flush()
    await vi.advanceTimersByTimeAsync(backstop * 2)
    for (const callback of settled) expect(callback).toHaveBeenCalledTimes(1)
    expect(fake.workers).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)

    const fresh = requestInput()
    const next = runner!.runBeforeRequest(fresh)
    const replacement = fake.workers[1]
    const message = replacement.messages.at(-1)!
    // An unsolicited or duplicate reply from the retired connection cannot settle this call.
    const freshSettled = vi.fn()
    void next.then(freshSettled)
    worker.emit('message', { id: message.id, ok: true, result: { body: Buffer.from('wrong') } })
    await flush()
    expect(freshSettled).not.toHaveBeenCalled()
    replacement.reply(message, { ran: true, headers: fresh.headers, body: new Uint8Array([1, 2, 255]), logs: [], errors: [] })
    expect((await next).body).toEqual(Buffer.from([1, 2, 255]))
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])('replays every configuration before warmup and the first request (toolEnabled=%s)', async enabled => {
    const worker = await start()
    const scripts: ScriptEntry[] = [{ id: 'script', name: 'configured', enabled: true, code: 'function onBeforeRequest() {}' }]
    const environments: ScriptEnvironment[] = [{ id: 'prod', name: 'Production', vars: { origin: 'https://fixture.invalid' } }]
    runner!.setModulesDir('fixture-modules')
    runner!.setScripts(scripts)
    runner!.setEnvironments(environments, 'prod')
    runner!.setExecutionMode('all')
    runner!.toolEnabled = enabled
    await flush()
    fake.autoBoot = false
    worker.emit('exit', 1)
    const replacement = fake.workers[1]
    expect(replacement.messages.map(message => [message.op, message.payload])).toEqual([
      ['init', { modulesDir: 'fixture-modules' }],
      ['setScripts', { entries: scripts }],
      ['setExecutionMode', { mode: 'all' }],
      ['setEnvironments', { environments, activeEnvironmentId: 'prod' }],
      ['setToolEnabled', { value: enabled }]
    ])
    let warmed = false
    const warming = runner!.warmup().then(() => { warmed = true })
    await flush()
    expect(warmed).toBe(false)
    replacement.replyBoot()
    await warming
    expect(runner!.hasRequestScripts()).toBe(enabled)
    expect(runner!.hasResponseScripts()).toBe(enabled)
    expect(runner!.hasWebSocketHooks()).toBe(enabled)
    const input = requestInput(), next = runner!.runBeforeRequest(input)
    replacement.reply(replacement.messages.at(-1)!, { ...input, ran: enabled, logs: [], errors: [] })
    expect(await next).toMatchObject({ body: input.body, ran: enabled })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['exit', 'timeout'] as const)('waits for the replacement boot after %s during warmup', async fault => {
    fake.autoBoot = false
    runner = configuredRunner()
    let warmed = false
    const warming = runner.warmup().then(() => { warmed = true })
    if (fault === 'exit') fake.workers[0].emit('exit', 1)
    else await vi.advanceTimersByTimeAsync(backstop)
    await flush()
    expect(warmed).toBe(false)
    fake.workers[1].replyBoot()
    await warming
    expect(warmed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['exit', 'timeout'] as const)('rejects bounded warmup after consecutive %s failures and permits an explicit retry', async fault => {
    fake.autoBoot = false
    runner = configuredRunner()
    let outcome: unknown
    const warming = runner.warmup().then(() => { outcome = 'ready' }, error => { outcome = error })
    for (let attempt = 0; attempt < 2; attempt++) {
      if (fault === 'exit') fake.workers[attempt].emit('exit', 1)
      else await vi.advanceTimersByTimeAsync(backstop)
      await flush()
    }
    expect(fake.workers).toHaveLength(2)
    await warming
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toMatch(/initialize.*2 attempts/)
    expect(vi.getTimerCount()).toBe(0)
    for (const old of fake.workers) {
      old.emit('exit', 1)
      old.replyBoot()
    }
    await vi.advanceTimersByTimeAsync(backstop * 3)
    expect(fake.workers).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
    fake.autoBoot = true
    await runner.warmup()
    expect(fake.workers).toHaveLength(3)
    const input = requestInput(), next = runner.runBeforeRequest(input)
    fake.workers[2].reply(fake.workers[2].messages.at(-1)!, { ...input, ran: true, logs: [], errors: [] })
    expect(await next).toMatchObject({ body: input.body, errors: [] })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails a structured-clone error open without leaking its timer and accepts the next call', async () => {
    const worker = await start()
    worker.throwOps.add('runBeforeRequest')
    const input = requestInput()
    expect(await runner!.runBeforeRequest(input)).toMatchObject({ body: input.body, headers: input.headers, errors: [expect.stringContaining('cannot clone hook input')] })
    expect(vi.getTimerCount()).toBe(0)
    worker.throwOps.clear()
    const next = runner!.runBeforeRequest(input)
    worker.reply(worker.messages.at(-1)!, { ...input, ran: true, logs: [], errors: [] })
    expect(await next).toMatchObject({ body: input.body, errors: [] })
    expect(fake.workers).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['exit', 'timeout'] as const)('does not respawn after dispose races with %s, but explicit reuse boots again', async fault => {
    const worker = await start()
    const input = requestInput(), pending = runner!.runBeforeRequest(input)
    const disposed = runner!.dispose()
    if (fault === 'exit') worker.emit('exit', 1)
    else await vi.advanceTimersByTimeAsync(backstop)
    await disposed
    expect(await pending).toMatchObject({ body: input.body, errors: [expect.stringContaining('disposed')] })
    expect(fake.workers).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    await runner!.warmup()
    expect(fake.workers).toHaveLength(2)
    const next = runner!.runBeforeRequest(input)
    const replacement = fake.workers[1]
    replacement.reply(replacement.messages.at(-1)!, { ...input, ran: true, logs: [], errors: [] })
    expect(await next).toMatchObject({ body: input.body, errors: [] })
  })

  it('does not revive a disposed runner when an in-progress warmup settles', async () => {
    fake.autoBoot = false
    runner = configuredRunner()
    const warming = runner.warmup()
    await runner.dispose()
    fake.workers[0].emit('exit', 1)
    await warming
    await vi.advanceTimersByTimeAsync(backstop * 2)
    expect(fake.workers).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
