import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock('node:worker_threads', () => ({ Worker: function (...args: unknown[]) { return mocks.create(...args) } }))
class Worker extends EventEmitter {
  postMessage = vi.fn()
  ref = vi.fn()
  unref = vi.fn()
  terminate = vi.fn(() => Promise.resolve(0))
}
let workers: Worker[], tasks: typeof import('../../src/main/background-tasks')
const outcome = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as Error }))
const input = (filePath = 'fixture.json') => ({ filePath })
beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  workers = []
  mocks.create.mockReset().mockImplementation(() => { const worker = new Worker(); workers.push(worker); return worker })
  tasks = await import('../../src/main/background-tasks')
})
afterEach(() => { tasks.stopBackgroundTasks(); vi.useRealTimers() })

describe('background task queue lifecycle', () => {
  it('serializes tasks and continues after normal and business-error replies', async () => {
    const first = outcome(tasks.runBackgroundTask('readJson', input('first')))
    const second = outcome(tasks.runBackgroundTask('readJson', input('second')))
    const third = tasks.runBackgroundTask('readJson', input('third'))
    expect(workers[0].postMessage).toHaveBeenCalledTimes(1)
    workers[0].emit('message', { ok: true, value: 'first result' })
    expect(workers[0].postMessage.mock.calls.at(-1)![0].input.filePath).toBe('second')
    workers[0].emit('message', { ok: false, error: 'invalid file' })
    workers[0].emit('message', { ok: true, value: 'third result' })
    expect((await first).value).toBe('first result')
    expect((await second).error?.message).toBe('invalid file')
    await expect(third).resolves.toBe('third result')
    expect(vi.getTimerCount()).toBe(0)
  })
  it.each(['error', 'exit'])('recovers queued work in a new worker after %s and ignores old-worker events', async event => {
    const first = outcome(tasks.runBackgroundTask('readJson', input('failed')))
    const second = tasks.runBackgroundTask('readJson', input('recovered'))
    const old = workers[0]
    old.emit(event, event === 'error' ? new Error('worker crashed') : 7)
    await Promise.resolve()
    expect((await first).error?.message).toMatch(/worker crashed|Background worker exited \(7\)/)
    expect(workers).toHaveLength(2)
    old.emit('message', { ok: true, value: 'late' }); old.emit('exit', 9)
    workers[1].emit('message', { ok: true, value: 'recovered' })
    await expect(second).resolves.toBe('recovered')
    expect(workers).toHaveLength(2)
    expect(old.terminate).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('times out at ten seconds and waits for termination before running the next task', async () => {
    const first = outcome(tasks.runBackgroundTask('readJson', input('slow')))
    const second = tasks.runBackgroundTask('readJson', input('next'))
    let terminated!: (code: number) => void
    workers[0].terminate.mockReturnValue(new Promise(resolve => { terminated = resolve }))
    await vi.advanceTimersByTimeAsync(9_999)
    expect(workers[0].terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect((await first).error?.message).toBe('Background task exceeded 10 seconds')
    expect(workers).toHaveLength(1)
    workers[0].emit('exit', 1); workers[0].emit('message', { ok: true, value: 'late' })
    terminated(0); await Promise.resolve()
    expect(workers).toHaveLength(2)
    workers[1].emit('message', { ok: true, value: 'next result' })
    await expect(second).resolves.toBe('next result')
  })
  it('does not let new submissions bypass a worker termination already in progress', async () => {
    const first = outcome(tasks.runBackgroundTask('readJson', input()))
    let terminated!: (code: number) => void
    workers[0].terminate.mockReturnValue(new Promise(resolve => { terminated = resolve }))
    await vi.advanceTimersByTimeAsync(10_000)
    await first
    const next = tasks.runBackgroundTask('readJson', input('after timeout'))
    expect(workers).toHaveLength(1)
    terminated(0); await Promise.resolve()
    workers[1].emit('message', { ok: true, value: 'next' })
    await expect(next).resolves.toBe('next')
  })
  it('accepts one active plus sixteen queued jobs, rejects overflow and accepts work after a slot frees', async () => {
    const pending = Array.from({ length: 17 }, (_, index) => tasks.runBackgroundTask('readJson', input(String(index))))
    await expect(tasks.runBackgroundTask('readJson', input('overflow'))).rejects.toThrow('queue is full')
    workers[0].emit('message', { ok: true, value: 0 })
    pending.push(tasks.runBackgroundTask('readJson', input('new')))
    for (let index = 1; index < 18; index++) workers[0].emit('message', { ok: true, value: index })
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 18 }, (_, index) => index))
    expect(workers).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('recovers after postMessage throws a structured clone error', async () => {
    mocks.create.mockImplementationOnce(() => {
      const worker = new Worker(); workers.push(worker)
      worker.postMessage.mockImplementationOnce(() => { throw new DOMException('Cannot clone', 'DataCloneError') })
      return worker
    })
    await expect(tasks.runBackgroundTask('writeJson', { filePath: 'bad', value: () => {} })).rejects.toThrow('Cannot clone')
    expect(vi.getTimerCount()).toBe(0)
    const next = tasks.runBackgroundTask('readJson', input())
    workers[0].emit('message', { ok: true, value: 'healthy' })
    await expect(next).resolves.toBe('healthy')
  })
  it('stop rejects active and queued work, clears timers, refuses future work and ignores late events', async () => {
    const pending = [outcome(tasks.runBackgroundTask('readJson', input('active'))), outcome(tasks.runBackgroundTask('readJson', input('queued')))]
    tasks.stopBackgroundTasks(); tasks.stopBackgroundTasks()
    expect((await Promise.all(pending)).map(result => result.error?.message)).toEqual(['Application is closing', 'Application is closing'])
    expect(vi.getTimerCount()).toBe(0)
    await expect(tasks.runBackgroundTask('readJson', input())).rejects.toThrow('Application is closing')
    workers[0].emit('message', { ok: true }); workers[0].emit('exit', 0); workers[0].emit('error', new Error('late'))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(workers).toHaveLength(1)
    expect(workers[0].terminate).toHaveBeenCalledTimes(1)
  })
  it('stop during timeout termination never revives queued work', async () => {
    const pending = [outcome(tasks.runBackgroundTask('readJson', input())), outcome(tasks.runBackgroundTask('readJson', input('queued')))]
    let terminated!: (code: number) => void
    workers[0].terminate.mockReturnValue(new Promise(resolve => { terminated = resolve }))
    await vi.advanceTimersByTimeAsync(10_000)
    tasks.stopBackgroundTasks(); terminated(0); await Promise.resolve()
    const result = await Promise.all(pending)
    expect(result[0].error?.message).toContain('10 seconds')
    expect(result[1].error?.message).toBe('Application is closing')
    expect(workers).toHaveLength(1)
  })
  it('does not replay a job whose Worker constructor threw when the next caller retries', async () => {
    mocks.create.mockImplementationOnce(() => { throw new Error('cannot create worker') })
    await expect(tasks.runBackgroundTask('readJson', input('failed'))).rejects.toThrow('cannot create worker')
    const next = tasks.runBackgroundTask('readJson', input('new'))
    expect(workers[0].postMessage.mock.calls[0][0].input.filePath).toBe('new')
    workers[0].emit('message', { ok: true, value: 'new result' })
    await expect(next).resolves.toBe('new result')
  })
  it('continues queued work even if termination rejects', async () => {
    const first = outcome(tasks.runBackgroundTask('readJson', input('failed')))
    const next = tasks.runBackgroundTask('readJson', input('next'))
    workers[0].terminate.mockRejectedValueOnce(new Error('already exited'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await first).error?.message).toContain('10 seconds')
    workers[1].emit('message', { ok: true, value: 'recovered' })
    await expect(next).resolves.toBe('recovered')
  })
})
