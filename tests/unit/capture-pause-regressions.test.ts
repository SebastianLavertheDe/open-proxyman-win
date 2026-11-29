import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CaptureStore } from '../../src/engine/capture'
import { MAX_BODY_BYTES } from '../../src/shared/limits'
import { parseAuthority, parseHttpTarget } from '../../src/shared/url'

const stores: CaptureStore[] = []
const create = () => {
  const rowsBatch = vi.fn()
  const store = new CaptureStore({ rowsBatch, removed() {}, reset() {}, breakpoint() {} })
  stores.push(store)
  const transaction = store.createTransaction({ scheme: 'http', request: { scheme: 'http', method: 'GET', host: 'fixture.test', port: 80, path: '/', httpVersion: '1.1', headers: [], bodySize: 0 } })
  store.update(transaction.id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
  return { store, transaction, rowsBatch }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => { for (const store of stores.splice(0)) { store.clear(false); store.disposeStorage() }; vi.useRealTimers() })

describe('recording pause retains a safe snapshot', () => {
  it('still applies user annotations and emits them while dropping network patches', () => {
    const { store, transaction, rowsBatch } = create()
    store.setRecording(false)
    store.update(transaction.id, { comment: 'investigate', pinned: true, response: { status: 201, statusMessage: 'secret', httpVersion: '1.1', headers: [], bodySize: 0 } })
    vi.advanceTimersByTime(50)
    expect(store.get(transaction.id)).toMatchObject({ comment: 'investigate', pinned: true, response: { status: 200 } })
    expect(rowsBatch).toHaveBeenLastCalledWith([expect.objectContaining({ comment: 'investigate', pinned: true })])
  })

  it('cannot recapture paused data through a later buffered write or a retained relay reference', async () => {
    const { store, transaction } = create()
    store.setResponseBody(transaction.id, Buffer.from('before'))
    store.setRecording(false)
    transaction.request.headers.push({ name: 'authorization', value: 'secret received while paused' })
    store.appendRawBody(transaction.id, 'response', Buffer.from('paused-secret'))
    store.setRecording(true)
    store.setResponseBody(transaction.id, Buffer.from('before-paused-secret-after'))
    store.update(transaction.id, { request: transaction.request })
    expect(store.getDetail(transaction.id)?.request.headers).toEqual([])
    expect(Buffer.from(store.getDetail(transaction.id)?.response?.body ?? '', 'base64').toString()).toBe('before')
    await expect(store.getDetailForExport(transaction.id)).rejects.toThrow('Recording was paused')
    const fresh = store.createTransaction({ scheme: 'http', request: { ...transaction.request, headers: [] } })
    expect(store.get(fresh.id)).toBeDefined()
  })

  it.each([true, false])('resumes safe rows and the terminal state when completion during pause is %s', completeWhilePaused => {
    const { store, transaction, rowsBatch } = create()
    store.setResponseBody(transaction.id, Buffer.from('before'))
    vi.advanceTimersByTime(50)
    rowsBatch.mockClear()

    store.setRecording(false)
    transaction.request.headers.push({ name: 'authorization', value: 'paused-secret' })
    store.appendRawBody(transaction.id, 'response', Buffer.from('paused-secret'))
    store.update(transaction.id, { response: { status: 201, statusMessage: 'paused-secret', httpVersion: '1.1', headers: [], bodySize: 13 } })
    if (completeWhilePaused) store.setState(transaction.id, 'complete')
    vi.advanceTimersByTime(50)
    expect(rowsBatch).not.toHaveBeenCalled()

    store.setRecording(true)
    store.setResponseBody(transaction.id, Buffer.from('before-paused-secret-after'))
    vi.advanceTimersByTime(50)
    expect(rowsBatch).toHaveBeenLastCalledWith([expect.objectContaining({ id: transaction.id, state: completeWhilePaused ? 'complete' : 'active' })])
    if (!completeWhilePaused) {
      store.setState(transaction.id, 'failure')
      vi.advanceTimersByTime(50)
      expect(rowsBatch).toHaveBeenLastCalledWith([expect.objectContaining({ id: transaction.id, state: 'failure' })])
    }
    expect(JSON.stringify(rowsBatch.mock.calls)).not.toContain('paused-secret')
    expect(store.getDetail(transaction.id)?.request.headers).toEqual([])
    expect(Buffer.from(store.getDetail(transaction.id)?.response?.body ?? '', 'base64').toString()).toBe('before')
  })
})

describe('memory capture caps are explicit', () => {
  it.each(['buffered', 'stream', 'raw'] as const)('refuses a complete export after %s response truncation', async method => {
    const { store, transaction } = create()
    const bytes = Buffer.alloc(MAX_BODY_BYTES + 1, 120)
    if (method === 'buffered') store.setResponseBody(transaction.id, bytes)
    if (method === 'stream') store.appendBody(transaction.id, 'response', bytes, bytes.length)
    if (method === 'raw') { store.beginRawBody(transaction.id); store.appendRawBody(transaction.id, 'response', bytes); store.finishRawBody(transaction.id, 'response') }
    expect(store.getDetail(transaction.id)?.response?.bodyStorage).toMatchObject({ complete: false, capturedBytes: MAX_BODY_BYTES })
    await expect(store.getDetailForExport(transaction.id)).rejects.toThrow('in-memory capture limit')
  })
})

it.each([
  ['example.test:80', 443, 'example.test', 80],
  ['[::1]:80', 443, '::1', 80],
  ['[::1]', 443, '::1', 443],
  ['::1', 80, '::1', 80]
] as const)('parses %s without dropping an explicit default HTTP port', (authority, fallback, host, port) => {
  expect(parseAuthority(authority, fallback)).toEqual({ host, port })
})

it('parses a script or breakpoint IPv6 retarget including query-only URLs', () => {
  expect(parseHttpTarget('http://[::1]:8080?q=1')).toEqual({ scheme: 'http', host: '::1', port: 8080, path: '/?q=1' })
  expect(parseHttpTarget('file:///tmp/fixture')).toBeNull()
})
