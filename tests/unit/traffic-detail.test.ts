// Unit tests for the unified detail reader (utils/trafficDetail.ts).
//
// The module reads window.proxy at import time (via ../api), so `window` is
// stubbed BEFORE the dynamic imports below. Covers the round-10 contract:
// manual saves/exports fetch EVERYTHING (no silent budget truncation), and
// locally imported rows resolve without an engine round-trip.
import { describe, expect, it, vi } from 'vitest'
import type { Transaction } from '@shared/protocol'

const engineGetDetail = vi.fn()
vi.stubGlobal('window', { proxy: { engineGetDetail } })

const { trafficStore } = await import('../../src/renderer/src/store/traffic')
const { getDetailForSave, getDetailsForIds } = await import('../../src/renderer/src/utils/trafficDetail')

const makeTx = (id: string, bodyBytes: number): Transaction => ({
  id,
  seq: 1,
  state: 'complete',
  startedAt: 1,
  request: {
    method: 'GET',
    path: '/' + id,
    scheme: 'http',
    host: 'example.com',
    httpVersion: 'http/1.1',
    headers: [],
    bodySize: bodyBytes,
    body: bodyBytes > 0 ? Buffer.alloc(bodyBytes, 0x61).toString('base64') : undefined
  }
})

describe('getDetailForSave (local cache first, engine fallback)', () => {
  it('resolves imported rows from localDetails without an engine call', async () => {
    engineGetDetail.mockClear()
    trafficStore.reset()
    trafficStore.loadTransactions([makeTx('imp-1', 10)])
    const detail = await getDetailForSave('imp-1')
    expect(detail?.id).toBe('imp-1')
    expect(engineGetDetail).not.toHaveBeenCalled()
  })

  it('falls back to the engine for live rows and to null when missing', async () => {
    trafficStore.reset()
    engineGetDetail.mockResolvedValueOnce(makeTx('live-1', 5))
    const detail = await getDetailForSave('live-1')
    expect(detail?.id).toBe('live-1')
    engineGetDetail.mockRejectedValueOnce(new Error('gone'))
    expect(await getDetailForSave('live-1')).toBeNull()
  })
})

describe('getDetailsForIds (complete vs budgeted fetch)', () => {
  it('autosave preserves explicitly incomplete previews while full export still rejects them', async () => {
    trafficStore.reset()
    engineGetDetail.mockReset()
    const partial = makeTx('paused', 8)
    partial.request.bodyStorage = { diskBacked: false, bytes: 20, capturedBytes: 8, complete: false, previewTruncated: true, error: 'Recording was paused' }
    engineGetDetail.mockImplementation((_id: string, full: boolean) => full ? Promise.reject(new Error('Recording was paused')) : Promise.resolve(partial))
    const saved = await getDetailsForIds(['paused'], { maxBytes: 1024 * 1024, allowIncomplete: true })
    expect(saved.details).toEqual([partial])
    expect(saved.truncated).toBe(true)
    expect(saved.details[0].request.bodyStorage?.complete).toBe(false)
    await expect(getDetailsForIds(['paused'])).rejects.toThrow('Recording was paused')
  })
  it('without maxBytes fetches EVERYTHING — no silent truncation (manual save)', async () => {
    trafficStore.reset()
    engineGetDetail.mockReset()
    // three 20 MiB transactions: the old budget dropped all but one
    const big = makeTx('big-1', 20 * 1024 * 1024)
    engineGetDetail.mockImplementation((id: string) => Promise.resolve(id === 'big-1' ? big : makeTx(id, 1024)))
    const { details, truncated } = await getDetailsForIds(['big-1', 'small-2', 'small-3'])
    expect(details).toHaveLength(3)
    expect(truncated).toBe(false)
    expect(details[0].id).toBe('big-1')
  })

  it('with maxBytes skips oversized singles, keeps the rest, reports truncated (autosave)', async () => {
    trafficStore.reset()
    engineGetDetail.mockReset()
    const big = makeTx('big-1', 20 * 1024 * 1024)
    engineGetDetail.mockImplementation((id: string) => Promise.resolve(id === 'big-1' ? big : makeTx(id, 1024)))
    // a 20 MiB single must not block the whole snapshot: it is skipped,
    // everything that fits is kept, and `truncated` marks the result partial
    const r = await getDetailsForIds(['big-1', 'small-2', 'small-3'], { maxBytes: 1024 * 1024 })
    expect(r.truncated).toBe(true)
    expect(r.details.map((d) => d.id)).toEqual(['small-2', 'small-3'])
    // with a budget everything fits, nothing is truncated
    const r2 = await getDetailsForIds(['big-1', 'small-2', 'small-3'])
    expect(r2.truncated).toBe(false)
    expect(r2.details).toHaveLength(3)
  })

  it('skips ids that resolve to null without failing the fetch', async () => {
    trafficStore.reset()
    engineGetDetail.mockReset()
    engineGetDetail.mockImplementation((id: string) => (id === 'ghost' ? Promise.resolve(null) : Promise.resolve(makeTx(id, 0))))
    const { details, truncated } = await getDetailsForIds(['a', 'ghost', 'b'])
    expect(details.map((d) => d.id)).toEqual(['a', 'b'])
    expect(truncated).toBe(false)
  })
})
