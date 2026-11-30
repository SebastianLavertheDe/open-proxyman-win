import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrafficRow, Transaction } from '@shared/protocol'

const mocks = vi.hoisted(() => ({ search: vi.fn() }))
vi.mock('../../src/renderer/src/api', () => ({ api: { engineFilterSearch: mocks.search } }))
import { TrafficStore } from '../../src/renderer/src/store/traffic'

type Clause = { field: string; op: string; value: string }
type Result = { key: string; ids: string[] }[]
const clause = (value: string): Clause => ({ field: 'body', op: 'contains', value })
const result = (value: string, ids: string[]): Result => [{ key: JSON.stringify(clause(value)), ids }]
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const row = (id: string): TrafficRow => ({
  id, seq: 1, state: 'complete', startedAt: 1,
  request: { method: 'GET', scheme: 'http', host: 'fixture.test', path: '/' + id, httpVersion: '1.1', headers: [], bodySize: 0 }
})
const local = (id: string, body: string): Transaction => ({ ...row(id), request: { ...row(id).request, body: Buffer.from(body).toString('base64') } })
let store: TrafficStore
const visible = () => store.filteredRows.map(row => row.id)
async function settle() {
  await vi.dynamicImportSettled()
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
async function start(value: string) {
  store.setFilter({ text: 'body contains ' + value })
  await vi.advanceTimersByTimeAsync(350)
  await settle()
}

beforeEach(async () => {
  vi.useFakeTimers()
  mocks.search.mockReset().mockResolvedValue([])
  store = new TrafficStore()
  store.applyRows([row('a'), row('b')])
  await vi.advanceTimersByTimeAsync(50)
})
afterEach(async () => {
  store.reset()
  await settle()
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('renderer body search lifecycle', () => {
  it.each(['result', 'error'])('ignores a stale query A %s after switching to query B', async outcome => {
    const a = deferred<Result>(), b = deferred<Result>()
    mocks.search.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    await start('alpha')
    await start('beta')
    expect(mocks.search).toHaveBeenCalledTimes(1)
    const version = store.state.version
    if (outcome === 'result') a.resolve(result('alpha', ['a']))
    else a.reject(new Error('stale alpha failure'))
    await settle()
    expect(store.state.version).toBe(version)
    expect(store.state.filterSearchError).toBeNull()
    await vi.advanceTimersByTimeAsync(350)
    await settle()
    expect(mocks.search).toHaveBeenLastCalledWith([clause('beta')])
    b.resolve(result('beta', ['b']))
    await settle()
    expect(visible()).toEqual(['b'])
    expect(store.state.filterSearchError).toBeNull()
  })

  it('coalesces changes during an in-flight search and reruns only the latest query', async () => {
    const first = deferred<Result>(), next = deferred<Result>()
    let active = 0, peak = 0
    mocks.search.mockImplementationOnce(() => { active++; peak = Math.max(peak, active); return first.promise.finally(() => { active-- }) })
      .mockImplementationOnce(() => { active++; peak = Math.max(peak, active); return next.promise.finally(() => { active-- }) })
    await start('alpha')
    store.applyRows([row('c')])
    await vi.advanceTimersByTimeAsync(400)
    await start('beta')
    await start('gamma')
    expect(mocks.search).toHaveBeenCalledTimes(1)
    first.resolve(result('alpha', ['a']))
    await settle()
    await vi.advanceTimersByTimeAsync(350)
    await settle()
    expect(mocks.search).toHaveBeenCalledTimes(2)
    expect(mocks.search).toHaveBeenLastCalledWith([clause('gamma')])
    next.resolve(result('gamma', ['c']))
    await settle()
    expect(peak).toBe(1)
    expect(visible()).toEqual(['c'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.search).toHaveBeenCalledTimes(2)
  })

  it('reruns the same body query after rows arrive during its current search', async () => {
    const first = deferred<Result>()
    mocks.search.mockReturnValueOnce(first.promise).mockResolvedValueOnce(result('needle', ['a', 'c']))
    await start('needle')
    store.applyRows([row('c')])
    await vi.advanceTimersByTimeAsync(400)
    expect(mocks.search).toHaveBeenCalledTimes(1)
    first.resolve(result('needle', ['a']))
    await settle()
    await vi.advanceTimersByTimeAsync(350)
    await settle()
    expect(mocks.search).toHaveBeenCalledTimes(2)
    expect(mocks.search).toHaveBeenLastCalledWith([clause('needle')])
    expect(visible()).toEqual(['a', 'c'])
  })

  it.each(['result', 'error'])('ignores an in-flight %s after reset and can search new rows', async outcome => {
    const first = deferred<Result>()
    mocks.search.mockReturnValueOnce(first.promise)
    await start('needle')
    store.reset()
    const version = store.state.version
    if (outcome === 'result') first.resolve(result('needle', ['a']))
    else first.reject(new Error('late reset failure'))
    await settle()
    expect(store.state.version).toBe(version)
    expect(store.state.rows).toEqual([])
    expect(store.state.filterSearchError).toBeNull()
    mocks.search.mockResolvedValueOnce(result('needle', ['fresh']))
    store.applyRows([row('fresh')])
    await vi.advanceTimersByTimeAsync(50)
    await start('needle')
    expect(visible()).toEqual(['fresh'])
  })

  it('clears a visible error on filter changes and exposes successful retry results', async () => {
    mocks.search.mockRejectedValueOnce(new Error('search offline')).mockResolvedValueOnce(result('beta', ['b']))
    await start('alpha')
    expect(store.state.filterSearchError).toContain('search offline')
    store.setFilter({ text: 'body contains beta' })
    expect(store.state.filterSearchError).toBeNull()
    await vi.advanceTimersByTimeAsync(350)
    await settle()
    expect(visible()).toEqual(['b'])
    expect(store.state.filterSearchError).toBeNull()
  })

  it('recovers after a failed query when new traffic triggers the same query again', async () => {
    mocks.search.mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValueOnce(result('needle', ['c']))
    await start('needle')
    expect(store.state.filterSearchError).toContain('temporary failure')
    store.applyRows([row('c')])
    await vi.advanceTimersByTimeAsync(400)
    await settle()
    expect(mocks.search).toHaveBeenCalledTimes(2)
    expect(store.state.filterSearchError).toBeNull()
    expect(visible()).toEqual(['c'])
  })

  it('combines local imported body matches with engine matches, without trusting engine IDs for local bodies', async () => {
    store.loadTransactions([local('local-hit', 'has needle'), local('local-miss', 'other text')])
    mocks.search.mockResolvedValueOnce(result('needle', ['b', 'local-miss']))
    await start('needle')
    expect(visible()).toEqual(['b', 'local-hit'])
    expect(mocks.search).toHaveBeenCalledExactlyOnceWith([clause('needle')])
  })

  it('clears the previous search failure when resetting all traffic', async () => {
    mocks.search.mockRejectedValueOnce(new Error('old failed search'))
    await start('alpha')
    expect(store.state.filterSearchError).toContain('old failed search')
    store.reset()
    expect(store.state.filterSearchError).toBeNull()
    expect(store.filteredRows).toEqual([])
  })
})
