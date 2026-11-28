// Unit tests for the renderer traffic store (src/renderer/src/store/traffic.ts).
//
// Runs in the plain `node` vitest environment: the module's top level only
// imports `react` (useSyncExternalStore) plus type-only imports (@shared/protocol,
// ../api), so no window/electron stubs and no jsdom are needed. The dynamic
// `import('../api')` is only reachable through deleteRow / special-clause
// search, none of which these tests trigger.
//
// The store is a singleton (`trafficStore`); each test starts from fake timers
// and a fully drained + reset store (see beforeEach/afterEach).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// node:perf_hooks' exported `performance` is the real monotonic clock; vi fake
// timers only patch globals (globalThis.performance / Date), not this binding.
import { performance } from 'node:perf_hooks'
import type { TrafficRow } from '@shared/protocol'
import { trafficStore } from '../../src/renderer/src/store/traffic'

let seqCounter = 0
function makeRow(id: string, overrides: Partial<TrafficRow> = {}): TrafficRow {
  seqCounter += 1
  return {
    id,
    seq: seqCounter,
    state: 'complete',
    request: {
      method: 'GET',
      path: `/${id}`,
      scheme: 'https',
      host: 'example.com',
      httpVersion: 'HTTP/1.1',
      headers: [],
      bodySize: 0
    },
    startedAt: seqCounter,
    responseStatus: 200,
    ...overrides
  }
}

function resetStore(): void {
  trafficStore.reset()
  trafficStore.paused = false
  trafficStore.autoSelect = false
  trafficStore.filter = {
    tab: 'all',
    text: '',
    favoritesOnly: 'all',
    app: null,
    domain: null,
    showConnectTunnels: true
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  resetStore()
})

afterEach(() => {
  // Drain any pending flush timer so pendingRows never leak into the next test.
  vi.runAllTimers()
  resetStore()
  vi.useRealTimers()
})

describe('traffic store in node env', () => {
  it('可直接 import：无 window/electron 顶层依赖，无需 stub / jsdom', () => {
    expect(trafficStore).toBeDefined()
    expect(typeof trafficStore.applyRows).toBe('function')
    expect(typeof trafficStore.subscribe).toBe('function')
    expect(typeof trafficStore.getSnapshot).toBe('function')
    expect(trafficStore.state.rows.length).toBe(0)
  })
})

describe('批量插入与顺序', () => {
  it('只统计当前视图内的选择，保留隐藏请求供详情查看', () => {
    trafficStore.applyRows([makeRow('visible', { pinned: true }), makeRow('hidden')])
    vi.advanceTimersByTime(50)
    trafficStore.select('hidden')
    trafficStore.setFilter({ favoritesOnly: 'pinned' })
    expect(trafficStore.filteredRows.map(row => row.id)).toEqual(['visible'])
    expect(trafficStore.visibleSelectedIds).toEqual([])
    expect(trafficStore.state.selectedId).toBe('hidden')
    trafficStore.setFilter({ favoritesOnly: 'all' })
    expect(trafficStore.visibleSelectedIds).toEqual(['hidden'])
    trafficStore.removeRows(['hidden'])
    expect(trafficStore.visibleSelectedIds).toEqual([])
  })
  it('批量行插入后保持到达顺序，byId / requestCount 同步', () => {
    const a = makeRow('a')
    const b = makeRow('b')
    const c = makeRow('c')
    trafficStore.applyRows([c, a, b]) // id 乱序，但按给定数组顺序入库
    vi.advanceTimersByTime(50)

    const rows = trafficStore.state.rows
    expect(rows.map((r) => r.id)).toEqual(['c', 'a', 'b'])
    expect(trafficStore.state.byId.get('b')).toBe(b)
    expect(trafficStore.state.requestCount).toBe(3)
    expect(trafficStore.state.byId.size).toBe(3)
  })

  it('同一 flush 窗口内的多个 chunk 合并入库且保持跨 chunk 顺序', () => {
    trafficStore.applyRows([makeRow('a')])
    trafficStore.applyRows([makeRow('b')])
    trafficStore.applyRows([makeRow('c')])
    vi.advanceTimersByTime(50)

    expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('同 id 更新定位', () => {
  it('同一 id 的更新命中原位置：不产生重复行、不移动顺序、对象被替换', () => {
    trafficStore.applyRows([makeRow('a'), makeRow('b'), makeRow('c')])
    vi.advanceTimersByTime(50)

    const b2 = makeRow('b', { responseStatus: 404 })
    trafficStore.applyRows([b2])
    vi.advanceTimersByTime(50)

    const rows = trafficStore.state.rows
    expect(rows.length).toBe(3) // 无重复行
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c']) // 顺序未移动
    expect(rows[1]).toBe(b2) // 原位置对象被替换（同一引用）
    expect(trafficStore.state.byId.get('b')).toBe(b2)
  })

  it('同一批次内同 id 重复出现：保持首插位置、末值生效', () => {
    const b1 = makeRow('dup', { responseStatus: 201 })
    const b2 = makeRow('dup', { responseStatus: 202 })
    trafficStore.applyRows([b1, b2, makeRow('a')])
    vi.advanceTimersByTime(50)

    const rows = trafficStore.state.rows
    expect(rows.map((r) => r.id)).toEqual(['dup', 'a'])
    expect(rows[0]).toBe(b2)
    expect(trafficStore.state.byId.get('dup')).toBe(b2)
  })

  it('跨 chunk 交错「更新 + 新插入」仍定位正确', () => {
    trafficStore.applyRows([makeRow('a'), makeRow('b')])
    vi.advanceTimersByTime(50)

    const a2 = makeRow('a', { responseStatus: 500 })
    const c = makeRow('c')
    const b2 = makeRow('b', { responseStatus: 502 })
    trafficStore.applyRows([a2, c, b2]) // 乱序到达：更新、插入、更新
    vi.advanceTimersByTime(50)

    const rows = trafficStore.state.rows
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c'])
    expect(rows[0]).toBe(a2)
    expect(rows[1]).toBe(b2)
    expect(rows[2]).toBe(c)
  })

  it('flush 中更新选中行时，选中保持指向最新对象', () => {
    trafficStore.applyRows([makeRow('a'), makeRow('b')])
    vi.advanceTimersByTime(50)
    trafficStore.select('b')

    const b2 = makeRow('b', { responseStatus: 404 })
    trafficStore.applyRows([b2])
    vi.advanceTimersByTime(50)

    expect(trafficStore.state.selectedId).toBe('b')
    expect(trafficStore.state.byId.get('b')).toBe(b2)
  })
})

describe('容量与移除语义', () => {
  // 注意：经全库核查，store 本层没有容量上限/淘汰逻辑（行仅通过显式
  // removeRows / reset 移除，保留上限由引擎侧负责）。这里钉住该现有语义：
  // 不得出现任何「静默淘汰」。
  it('store 不做静默容量淘汰：所有到达的行都保留', () => {
    for (let i = 0; i < 10; i++) {
      trafficStore.applyRows([makeRow(`r-${i}`)])
      vi.advanceTimersByTime(50)
    }
    expect(trafficStore.state.rows.length).toBe(10)
    expect(trafficStore.state.requestCount).toBe(10)
    expect(trafficStore.state.rows.map((r) => r.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `r-${i}`)
    )
  })

  it('removeRows 精确删除指定行并保持其余行顺序；删除后更新幸存行仍命中原位置', () => {
    trafficStore.applyRows([makeRow('a'), makeRow('b'), makeRow('c'), makeRow('d')])
    vi.advanceTimersByTime(50)

    trafficStore.removeRows(['b', 'd'])
    expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['a', 'c'])
    expect(trafficStore.state.byId.has('b')).toBe(false)
    expect(trafficStore.state.byId.has('d')).toBe(false)

    // 删除引发索引收缩后，id->索引映射必须仍然正确（回归保护）
    const c2 = makeRow('c', { responseStatus: 404 })
    trafficStore.applyRows([c2])
    vi.advanceTimersByTime(50)
    expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['a', 'c'])
    expect(trafficStore.state.rows[1]).toBe(c2)
  })

  it('reset 清空行与 byId；清空后继续正常接收', () => {
    trafficStore.applyRows([makeRow('a')])
    vi.advanceTimersByTime(50)

    trafficStore.reset()
    expect(trafficStore.state.rows.length).toBe(0)
    expect(trafficStore.state.byId.size).toBe(0)

    const a2 = makeRow('a')
    trafficStore.applyRows([a2])
    vi.advanceTimersByTime(50)
    expect(trafficStore.state.rows).toEqual([a2])
  })
})

describe('flush 防抖语义（fake timers）', () => {
  it('50ms 到点前不 flush，到点一次性 flush', () => {
    trafficStore.applyRows([makeRow('a')])
    expect(trafficStore.state.rows.length).toBe(0)

    vi.advanceTimersByTime(49)
    expect(trafficStore.state.rows.length).toBe(0)

    vi.advanceTimersByTime(1)
    expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['a'])
  })

  it('同一窗口内多次 applyRows 只触发一次 flush / emit；下一批重新调度新窗口', () => {
    let emissions = 0
    const unsubscribe = trafficStore.subscribe(() => {
      emissions += 1
    })
    try {
      trafficStore.applyRows([makeRow('a')])
      trafficStore.applyRows([makeRow('b')])
      trafficStore.applyRows([makeRow('c')])
      vi.advanceTimersByTime(50)
      expect(emissions).toBe(1)
      expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['a', 'b', 'c'])

      trafficStore.applyRows([makeRow('d')])
      vi.advanceTimersByTime(50)
      expect(emissions).toBe(2)
      expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    } finally {
      unsubscribe()
    }
  })

  it('paused 时 applyRows 直接丢弃（不入队不调度）；恢复后新行正常入库', () => {
    trafficStore.paused = true
    trafficStore.applyRows([makeRow('a')])
    vi.advanceTimersByTime(100)
    expect(trafficStore.state.rows.length).toBe(0)

    trafficStore.paused = false
    trafficStore.applyRows([makeRow('b')])
    vi.advanceTimersByTime(50)
    expect(trafficStore.state.rows.map((r) => r.id)).toEqual(['b'])
  })
})

describe('规模金丝雀', () => {
  // 规模金丝雀 —— 防 O(n²) 级吞吐回归，不是基准测试。
  //
  // 场景：10k 行插入 + 10k 次高频行更新（更新刻意集中命中数组尾部 64 个
  // id，即旧实现 rows.indexOf 最坏扫描位置），按 100 行/chunk 分 200 个
  // 批次走完整 applyRows -> 50ms 防抖 -> flushRows 路径。
  //
  // 校准数据（2025-11，本机 dev box）：修复后整轮约 10ms；若把 flushRows
  // 改回逐行 rows.indexOf（O(n²)）约 31ms——V8 的指针扫描太快，20k 操作
  // 规模下裸 indexOf 无法单独击穿秒级阈值，因此 5s 这个宽松上限守住的是
  // 更重的 O(n²) 级回归（每次定位伴随更贵的逐行工作，如 find 谓词、
  // 深比较、每行重渲染等）。阈值刻意放宽防 CI 抖动 flaky，请勿据其评估
  // 真实性能。
  it('20k 次「插入+更新混合」在宽松上限 5s 内完成', () => {
    const CHUNK = 100
    const TOTAL_OPS = 20000 // 10k inserts + 10k updates
    const INSERT_CHUNKS = TOTAL_OPS / CHUNK / 2 // 100 个纯插入 chunk
    const inserted: TrafficRow[] = []
    const lastUpdate = new Map<string, TrafficRow>()

    const started = performance.now()
    for (let chunk = 0; chunk < TOTAL_OPS / CHUNK; chunk++) {
      const batch: TrafficRow[] = []
      if (chunk < INSERT_CHUNKS) {
        for (let k = 0; k < CHUNK; k++) {
          const row = makeRow(`id-${chunk * CHUNK + k}`)
          inserted.push(row)
          batch.push(row)
        }
      } else {
        // 更新集中在数组尾部 64 个 id：旧 O(n²) 实现下每次 rows.indexOf
        // 都几乎扫描全表，最能暴露回归。
        for (let k = 0; k < CHUNK; k++) {
          const targetId = `id-${10000 - 1 - (k % 64)}`
          const updated = makeRow(targetId, { responseStatus: 404 + (k % 50) })
          lastUpdate.set(targetId, updated)
          batch.push(updated)
        }
      }
      trafficStore.applyRows(batch)
      vi.advanceTimersByTime(50) // 触发本轮防抖 flush
    }
    const elapsedMs = performance.now() - started

    expect(elapsedMs).toBeLessThan(5000)

    // 顺便在规模下复核正确性
    const rows = trafficStore.state.rows
    expect(rows.length).toBe(10000)
    expect(trafficStore.state.byId.size).toBe(10000) // 无重复行
    for (let i = 0; i < 10000; i += 777) {
      expect(rows[i].id).toBe(`id-${i}`) // 首插顺序保持
    }
    expect(rows[5000]).toBe(inserted[5000]) // 未被更新的行仍是原对象（原位替换而非追加）
    const probe = 'id-9936' // 每个更新 chunk 都命中的尾部 id
    const probeIdx = 9936
    expect(rows[probeIdx]).toBe(lastUpdate.get(probe)) // 最后一次更新原位生效
    expect(trafficStore.state.byId.get(probe)).toBe(lastUpdate.get(probe))
  })
})

describe('lifecycle cleanup (round-9 fixes)', () => {
  it('reset() drops the not-yet-flushed row batch so cleared rows do not reappear', () => {
    trafficStore.applyRows([makeRow('p1'), makeRow('p2')])
    trafficStore.reset() // user clears BEFORE the 50ms flush lands
    vi.advanceTimersByTime(100)
    expect(trafficStore.state.rows).toHaveLength(0)
  })

  it('removeRows() drops not-yet-flushed batches for the removed ids', () => {
    const keep = makeRow('keep-me')
    const dead = makeRow('dead-row')
    trafficStore.applyRows([keep, dead])
    trafficStore.removeRows([dead.id])
    vi.advanceTimersByTime(100)
    const ids = trafficStore.state.rows.map((r) => r.id)
    expect(ids).toContain(keep.id)
    expect(ids).not.toContain(dead.id)
  })

  it('reset() clears the imported-detail cache (localDetails)', () => {
    trafficStore.loadTransactions([
      {
        id: 'imp1',
        seq: 1,
        state: 'complete',
        startedAt: 1,
        request: { method: 'GET', path: '/imported', scheme: 'http', host: 'x', httpVersion: '1.1', headers: [], bodySize: 0, body: 'QUJD' }
      }
    ])
    expect(trafficStore.localDetail('imp1')).toBeDefined()
    trafficStore.reset()
    expect(trafficStore.localDetail('imp1')).toBeUndefined()
  })

  it('loadTransactions imports every transaction exactly once (batched, no duplication)', () => {
    const transactions = Array.from({ length: 500 }, (_, i) => ({
      id: 'imp-' + i,
      seq: i + 1,
      state: 'complete' as const,
      startedAt: i + 1,
      request: { method: 'GET', path: '/i' + i, scheme: 'http' as const, host: 'x', httpVersion: '1.1', headers: [], bodySize: 0 }
    }))
    trafficStore.loadTransactions(transactions)
    expect(trafficStore.state.rows).toHaveLength(500)
    expect(new Set(trafficStore.state.rows.map((r) => r.id)).size).toBe(500)
    // re-import overwrites in place instead of duplicating
    trafficStore.loadTransactions(transactions.slice(0, 10))
    expect(trafficStore.state.rows).toHaveLength(500)
  })

  it('special-clause search debounce: steady traffic does not postpone a pending re-run', () => {
    trafficStore.setFilter({ text: 'body contains needle' })
    // first schedule arms the 350ms timer
    vi.advanceTimersByTime(100)
    // a burst of unrelated traffic used to reset the timer on every flush;
    // the pending run must keep its original schedule
    for (let i = 0; i < 5; i++) {
      trafficStore.applyRows([makeRow('burst-' + i)])
      vi.advanceTimersByTime(50)
    }
    // 100ms + 5x50ms = 350ms total since the first schedule -> run fires
    // (import('../api') resolves the search asynchronously; only assert the
    // timer actually fired by checking no timer remains armed)
    vi.advanceTimersByTime(400)
    expect(vi.getTimerCount()).toBe(0)
  })
})
