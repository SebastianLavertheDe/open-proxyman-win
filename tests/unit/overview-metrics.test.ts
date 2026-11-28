import { describe, expect, it, vi } from 'vitest'
import type { TrafficRow } from '../../src/shared/protocol'
import { aggregateOverview } from '../../src/renderer/src/components/OverviewTab'

const row = (id: string, duration: number, extra: Partial<TrafficRow> = {}): TrafficRow => ({
  id, seq: 1, state: 'complete', duration, startedAt: 1_795_600_000_000,
  request: { method: 'GET', scheme: 'https', host: 'example.test', path: '/', headers: [], bodySize: 1024, httpVersion: '1.1' },
  response: { status: 200, statusMessage: 'OK', headers: [], bodySize: 2048, httpVersion: '1.1' },
  client: { processName: 'browser.exe' }, ...extra
})

describe('overview metrics', () => {
  it('keeps byte totals and unique sources across more than the five displayed sources', () => {
    const rows = Array.from({ length: 8 }, (_, index) => row(String(index), (index + 1) * 100, { client: { processName: `app-${index}` } }))
    const result = aggregateOverview(rows)
    expect(result.total).toBe(8)
    expect(result.appCount).toBe(8)
    expect(result.apps).toHaveLength(5)
    expect(result.uploaded).toBe(8192)
    expect(result.downloaded).toBe(16384)
    expect(result.averageDuration).toBe(450)
    expect(result.p95).toBe(800)
  })

  it('does not treat an open stream as a finished duration', () => {
    const result = aggregateOverview([row('done', 100), row('open', 60000, { state: 'active', responseIncomplete: true })])
    expect(result.inProgress).toBe(1)
    expect(result.status.s2).toBe(1)
    expect(result.averageDuration).toBe(100)
    expect(result.slowest.map(item => item.id)).toEqual(['done'])
  })

  it('keeps histogram counts exact for a large session', () => {
    const result = aggregateOverview(Array.from({length:6001}, (_, index) => row(String(index), 10)))
    expect(result.buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(6001)
    expect(result.buckets.reduce((sum, bucket) => sum + bucket.download, 0)).toBe(result.downloaded)
  })

  it('keeps recent requests on the chart and returns finite empty metrics', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_795_600_005_000)
      const result = aggregateOverview([row('one', 20), row('two', 30)])
      expect(result.buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(2)
      expect(result.bucketMs).toBeGreaterThanOrEqual(5000)
      const empty = aggregateOverview([])
      expect(empty.averageDuration).toBe(0)
      expect(empty.p95).toBe(0)
      expect(empty.appCount).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
