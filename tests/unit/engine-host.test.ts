import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ fork: vi.fn() }))
vi.mock('electron', () => ({ app: { getVersion: () => 'test' }, utilityProcess: { fork: mocks.fork } }))
vi.mock('../../src/main/client-scanner', () => ({ ClientScanner: class { observeClients = vi.fn(); knownClients = () => [] } }))
import { EngineHost } from '../../src/main/engine-host'

class Child extends EventEmitter {
  postMessage = vi.fn()
  kill = vi.fn(() => this.emit('exit', 0))
}
const init = { port: 9090, host: '127.0.0.1', dataDir: 'fixture' }
let children: Child[], host: EngineHost
beforeEach(() => {
  vi.useFakeTimers()
  children = []
  mocks.fork.mockReset().mockImplementation(() => { const child = new Child(); children.push(child); return child })
  host = new EngineHost(vi.fn(), () => 'fixture')
})
afterEach(() => { host.kill(); vi.useRealTimers() })
async function ready() {
  const started = host.spawn(init)
  children.at(-1)!.emit('message', { type: 'ready', caPem: 'fixture-ca' })
  await started
  return children.at(-1)!
}
function id(child: Child, index = -1): number { return child.postMessage.mock.calls.at(index)![0].requestId }

describe('EngineHost request lifecycle', () => {
  it('shares concurrent spawn and sends exactly one caller-provided init', async () => {
    const first = host.spawn(init), second = host.spawn({ ...init, port: 8080 })
    expect(second).toBe(first)
    expect(mocks.fork).toHaveBeenCalledTimes(1)
    expect(children[0].postMessage.mock.calls).toEqual([[{ type: 'init', ...init }]])
    children[0].emit('message', { type: 'ready', caPem: 'certificate' })
    await Promise.all([first, second])
    expect(host.caPem).toBe('certificate')
  })
  it('rejects startup on an early exit and permits another spawn', async () => {
    const first = host.spawn(init), failed = expect(first).rejects.toThrow('engine exited with code 7')
    children[0].emit('exit', 7)
    await failed
    await ready()
    expect(mocks.fork).toHaveBeenCalledTimes(2)
  })
  it('associates reverse-order replies with the correct command and ignores unknown and duplicate replies', async () => {
    const child = await ready()
    const detail = host.request({ type: 'getDetail', id: 'a' }), detailId = id(child)
    const search = host.request({ type: 'filterSearch' }), searchId = id(child)
    child.emit('message', { type: 'detail', requestId: 999, transaction: 'unknown' })
    child.emit('message', { type: 'filterSearchResult', requestId: searchId, results: ['match'] })
    child.emit('message', { type: 'filterSearchResult', requestId: searchId, results: ['duplicate'] })
    child.emit('message', { type: 'detail', requestId: detailId, transaction: { id: 'a' } })
    await expect(search).resolves.toEqual(['match'])
    await expect(detail).resolves.toEqual({ id: 'a' })
    expect(vi.getTimerCount()).toBe(0)
  })
  it('times ordinary requests out at 30 seconds and ignores their late reply while serving another request', async () => {
    const child = await ready()
    const first = host.request({ type: 'getDetail' }), firstId = id(child)
    const failed = expect(first).rejects.toThrow('engine request timeout')
    await vi.advanceTimersByTimeAsync(29_999)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await failed
    const next = host.request({ type: 'getDetail' }), nextId = id(child)
    child.emit('message', { type: 'detail', requestId: firstId, transaction: 'late' })
    child.emit('message', { type: 'detail', requestId: nextId, transaction: 'current' })
    await expect(next).resolves.toBe('current')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('gives Compose its explicit timeout plus five seconds', async () => {
    await ready()
    const pending = host.request({ type: 'compose', timeoutMs: 31_000 })
    const failed = expect(pending).rejects.toThrow('engine request timeout')
    await vi.advanceTimersByTimeAsync(35_999)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await failed
  })
  it.each([undefined, 0, -1])('does not apply the ordinary 30-second deadline to Compose with timeout %s', async timeoutMs => {
    const child = await ready()
    const pending = host.request({ type: 'compose', timeoutMs }), requestId = id(child)
    await vi.advanceTimersByTimeAsync(60_000)
    child.emit('message', { type: 'composeResult', requestId, transaction: 'completed' })
    await expect(pending).resolves.toBe('completed')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('rejects an error reply, clears its deadline and keeps other requests usable', async () => {
    const child = await ready()
    const pending = host.request({ type: 'getDetail' }), failed = expect(pending).rejects.toThrow('read failed')
    child.emit('message', { type: 'detail', requestId: id(child), error: 'read failed' })
    await failed
    expect(vi.getTimerCount()).toBe(0)
    const next = host.request({ type: 'stop' })
    child.emit('message', { type: 'stopResult', requestId: id(child), result: { ok: true } })
    await expect(next).resolves.toEqual({ ok: true })
  })
  it('rejects every pending request immediately on exit and removes all deadlines', async () => {
    const child = await ready()
    const first = expect(host.request({ type: 'getDetail' })).rejects.toThrow('Engine exited (9)')
    const second = expect(host.request({ type: 'compose' })).rejects.toThrow('Engine exited (9)')
    child.emit('exit', 9)
    await Promise.all([first, second])
    expect(vi.getTimerCount()).toBe(0)
    await expect(host.request({ type: 'stop' })).rejects.toThrow('Engine is not running')
    await ready()
  })
  it('cleans the pending request when postMessage throws synchronously and recovers', async () => {
    const child = await ready()
    child.postMessage.mockImplementationOnce(() => { throw new Error('could not clone') })
    await expect(host.request({ type: 'getDetail', value: () => {} })).rejects.toThrow('could not clone')
    expect(vi.getTimerCount()).toBe(0)
    const next = host.request({ type: 'getDetail' })
    child.emit('message', { type: 'detail', requestId: id(child), transaction: 'recovered' })
    await expect(next).resolves.toBe('recovered')
  })
  it('allows retry after fork itself throws', async () => {
    mocks.fork.mockImplementationOnce(() => { throw new Error('fork failed') })
    await expect(host.spawn(init)).rejects.toThrow('fork failed')
    await ready()
    expect(mocks.fork).toHaveBeenCalledTimes(2)
  })
  it('terminates a child whose init message cannot be sent and permits startup retry', async () => {
    mocks.fork.mockImplementationOnce(() => {
      const child = new Child(); children.push(child)
      child.postMessage.mockImplementationOnce(() => { throw new Error('init failed') })
      return child
    })
    await expect(host.spawn(init)).rejects.toThrow('init failed')
    expect(children[0].kill).toHaveBeenCalledTimes(1)
    await ready()
    expect(mocks.fork).toHaveBeenCalledTimes(2)
  })
  it('ignores old process messages and repeated exit events after a replacement has started', async () => {
    const old = await ready()
    old.emit('exit', 1)
    const child = await ready(), pending = host.request({ type: 'getDetail' }), requestId = id(child)
    old.emit('message', { type: 'ready', caPem: 'obsolete-ca' })
    old.emit('message', { type: 'detail', requestId, transaction: 'obsolete' })
    old.emit('exit', 2)
    child.emit('message', { type: 'detail', requestId, transaction: 'current' })
    await expect(pending).resolves.toBe('current')
    expect(host.caPem).toBe('fixture-ca')
    expect(vi.getTimerCount()).toBe(0)
  })
})
