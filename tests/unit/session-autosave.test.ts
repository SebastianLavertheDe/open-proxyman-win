import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  effect: undefined as undefined | (() => void | (() => void)),
  quit: undefined as undefined | ((id: unknown) => void),
  rows: [] as { id: string }[],
  details: vi.fn(),
  save: vi.fn(),
  prepared: vi.fn(),
  ready: vi.fn(),
  off: vi.fn()
}))
// Run the effect through a tiny host so the actual hook wiring and cleanup are
// covered in the node environment, without introducing a DOM test dependency.
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (effect: () => void | (() => void)) => { mocks.effect = effect }
}))
vi.mock('../../src/renderer/src/store/traffic', () => ({ trafficStore: { state: { get rows() { return mocks.rows } } } }))
vi.mock('../../src/renderer/src/utils/trafficDetail', () => ({ getDetailsForIds: mocks.details }))
vi.mock('../../src/renderer/src/api', () => ({ api: {
  sessionAutosave: mocks.save,
  sessionPreparedQuit: mocks.prepared,
  sessionAutosaveReady: mocks.ready,
  on: (event: string, handler: (id: unknown) => void) => {
    expect(event).toBe('session:prepareQuit')
    mocks.quit = handler
    return mocks.off
  }
} }))
import { MAX_AUTOSAVE_BYTES, useSessionAutosave } from '../../src/renderer/src/hooks/useSessionAutosave'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve() }
let unmount: (() => void) | undefined
function mount(busy = { current: false }) {
  useSessionAutosave(busy)
  unmount = mocks.effect!() as () => void
  return busy
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(123456)
  vi.clearAllMocks()
  mocks.rows = [{ id: 'one' }]
  mocks.details.mockResolvedValue({ details: [{ id: 'one' }], bytes: 4096, truncated: false })
  mocks.save.mockResolvedValue({ ok: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  unmount?.()
  unmount = undefined
  await settle()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('session autosave scheduling and quit handshake', () => {
  it('waits for the periodic write, takes a fresh final snapshot and acknowledges only after its write', async () => {
    const periodic = deferred<{ ok: boolean }>(), final = deferred<{ ok: boolean }>()
    mocks.save.mockImplementationOnce(() => periodic.promise).mockImplementationOnce(() => final.promise)
    const busy = mount()
    expect(mocks.ready).toHaveBeenCalledWith(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(busy.current).toBe(true)
    mocks.quit!(41)
    await settle()
    expect(mocks.details).toHaveBeenCalledTimes(1)
    expect(mocks.prepared).not.toHaveBeenCalled()
    mocks.rows.push({ id: 'new-before-quit' })
    periodic.resolve({ ok: true })
    await settle()
    expect(mocks.details.mock.calls[1][0]).toEqual(['one', 'new-before-quit'])
    expect(mocks.save).toHaveBeenCalledTimes(2)
    expect(mocks.prepared).not.toHaveBeenCalled()
    final.resolve({ ok: true })
    await settle()
    expect(mocks.prepared).toHaveBeenCalledExactlyOnceWith(41)
    expect(busy.current).toBe(false)
  })

  it('skips periodic writes while manual saving is busy, but waits for it before final saving', async () => {
    const busy = mount({ current: true })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.details).not.toHaveBeenCalled()
    mocks.quit!(42)
    await vi.advanceTimersByTimeAsync(60)
    expect(mocks.details).not.toHaveBeenCalled()
    expect(mocks.prepared).not.toHaveBeenCalled()
    busy.current = false
    await vi.advanceTimersByTimeAsync(20)
    expect(mocks.details).toHaveBeenCalledOnce()
    expect(mocks.prepared).toHaveBeenCalledExactlyOnceWith(42)
    expect(busy.current).toBe(false)
  })

  it('serializes two quit snapshots queued behind a periodic write and acknowledges each ID after its own write', async () => {
    const writes = Array.from({ length: 3 }, () => deferred<{ ok: boolean }>())
    let inFlight = 0, peakInFlight = 0
    mocks.save.mockImplementation(() => {
      const index = mocks.save.mock.calls.length - 1
      inFlight++
      peakInFlight = Math.max(peakInFlight, inFlight)
      return writes[index].promise.finally(() => { inFlight-- })
    })
    const busy = mount()
    await vi.advanceTimersByTimeAsync(30_000)
    mocks.quit!(51)
    mocks.quit!(52)
    await settle()
    expect(mocks.save).toHaveBeenCalledTimes(1)
    expect(mocks.prepared).not.toHaveBeenCalled()

    writes[0].resolve({ ok: true })
    await settle()
    expect(mocks.save).toHaveBeenCalledTimes(2)
    expect(busy.current).toBe(true)
    expect(mocks.prepared).not.toHaveBeenCalled()

    writes[1].resolve({ ok: true })
    await settle()
    expect(mocks.prepared.mock.calls).toEqual([[51]])
    await vi.advanceTimersByTimeAsync(20)
    expect(mocks.save).toHaveBeenCalledTimes(3)
    expect(busy.current).toBe(true)
    expect(mocks.prepared.mock.calls).toEqual([[51]])

    writes[2].resolve({ ok: true })
    await settle()
    expect(mocks.prepared.mock.calls).toEqual([[51], [52]])
    expect(peakInFlight).toBe(1)
    expect(inFlight).toBe(0)
    expect(busy.current).toBe(false)
  })

  it('reports a failed forced write to every quit waiter and allows a later quit to retry', async () => {
    const failedWrite = deferred<{ ok: boolean }>()
    mocks.save.mockReturnValueOnce(failedWrite.promise)
    const busy = mount()
    mocks.quit!(61)
    await settle()
    expect(mocks.save).toHaveBeenCalledOnce()
    expect(busy.current).toBe(true)
    mocks.quit!(62)
    await settle()
    expect(mocks.save).toHaveBeenCalledOnce()
    failedWrite.reject(new Error('forced disk failure'))
    await settle()
    expect(mocks.prepared.mock.calls).toEqual([
      [61, 'Error: forced disk failure'],
      [62, 'Error: forced disk failure']
    ])
    expect(busy.current).toBe(false)

    mocks.quit!(63)
    await settle()
    expect(mocks.save).toHaveBeenCalledTimes(2)
    expect(mocks.prepared).toHaveBeenLastCalledWith(63)
    expect(busy.current).toBe(false)
  })

  it.each(['rejected-result', 'exception', 'detail-exception'])('reports %s to the quit handshake, releases busy and can save again', async kind => {
    if (kind === 'rejected-result') mocks.save.mockResolvedValueOnce({ ok: false })
    else if (kind === 'exception') mocks.save.mockRejectedValueOnce(new Error('disk failed'))
    else mocks.details.mockRejectedValueOnce(new Error('detail failed'))
    const busy = mount()
    mocks.quit!(43)
    await settle()
    expect(mocks.prepared).toHaveBeenCalledTimes(1)
    expect(mocks.prepared.mock.calls[0]).toEqual([43, expect.stringMatching(/could not be written|disk failed|detail failed/)])
    expect(busy.current).toBe(false)
    mocks.quit!(44)
    await settle()
    expect(mocks.prepared).toHaveBeenLastCalledWith(44)
    expect(busy.current).toBe(false)
  })

  it.each(['rejected-result', 'exception'])('retries the next periodic snapshot after %s', async kind => {
    if (kind === 'rejected-result') mocks.save.mockResolvedValueOnce({ ok: false })
    else mocks.save.mockRejectedValueOnce(new Error('disk failed'))
    const busy = mount()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(busy.current).toBe(false)
    expect(console.warn).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.save).toHaveBeenCalledTimes(2)
    expect(mocks.prepared).not.toHaveBeenCalled()
    expect(busy.current).toBe(false)
  })

  it('does not overlap slow periodic snapshots', async () => {
    const details = deferred<{ details: unknown[]; bytes: number; truncated: boolean }>()
    mocks.details.mockReturnValueOnce(details.promise)
    mount()
    await vi.advanceTimersByTimeAsync(90_000)
    expect(mocks.details).toHaveBeenCalledOnce()
    details.resolve({ details: [], bytes: 0, truncated: false })
    await settle()
    expect(mocks.save).toHaveBeenCalledOnce()
  })

  it('unmounts subscriptions and timers and never writes a detail read that finishes after unmount', async () => {
    const details = deferred<{ details: unknown[]; bytes: number; truncated: boolean }>()
    mocks.details.mockReturnValueOnce(details.promise)
    const busy = mount()
    await vi.advanceTimersByTimeAsync(30_000)
    unmount!()
    unmount = undefined
    expect(mocks.off).toHaveBeenCalledOnce()
    expect(mocks.ready.mock.calls).toEqual([[true], [false]])
    details.resolve({ details: [{ id: 'late' }], bytes: 4096, truncated: false })
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.details).toHaveBeenCalledOnce()
    expect(busy.current).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('takes only the last 300 rows with a 48 MiB budget and forwards snapshot truncation', async () => {
    mocks.rows = Array.from({ length: 305 }, (_, i) => ({ id: String(i) }))
    const transactions = [{ id: 'kept' }]
    mocks.details.mockResolvedValue({ details: transactions, bytes: 47 * 1024 * 1024, truncated: true })
    mount()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(MAX_AUTOSAVE_BYTES).toBe(48 * 1024 * 1024)
    expect(mocks.details).toHaveBeenCalledExactlyOnceWith(mocks.rows.slice(5).map(row => row.id), { maxBytes: MAX_AUTOSAVE_BYTES, allowIncomplete: true })
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith({ savedAt: Date.now(), transactions, truncated: true })
  })
})
