// Unit lock-in for the capture store body/eviction semantics:
//  - appendBody() must base64-encode LOSSLESSLY across non-aligned chunks. The
//    old per-chunk `chunk.toString('base64') + accumulate` corrupted bodies
//    whenever accumulated bytes were not a multiple of 3 (base64 is only
//    string-concatenable on 3-byte-aligned input).
//  - Capacity eviction (evictIfNeeded) must exempt pinned/saved/commented rows
//    and evict the oldest unprotected rows instead; when everything is
//    protected the store may temporarily exceed MAX_TRANSACTIONS.
import { describe, it, expect } from 'vitest'
import { gzipSync } from 'node:zlib'
import { CaptureStore, type CaptureSink } from '../../src/engine/capture'
import type { Transaction } from '@shared/protocol'

function makeStore(): { store: CaptureStore; removedIds: string[] } {
  const removedIds: string[] = []
  const sink: CaptureSink = {
    rowsBatch: () => undefined,
    removed: (ids) => removedIds.push(...ids),
    reset: () => undefined,
    breakpoint: () => undefined
  }
  return { store: new CaptureStore(sink), removedIds }
}

let txSeq = 0

describe('bounded search and detail revisions', () => {
  it('yields while decoding compressed request bodies and searches their full contents', async () => {
    const { store } = makeStore()
    const id = createTx(store)
    const raw = Buffer.alloc(8 * 1024 * 1024, 65)
    raw.write('prefix-needle', 0)
    raw.write('tail-needle', raw.length - 11)
    store.update(id, { request: { ...store.get(id)!.request, headers: [{ name: 'content-encoding', value: 'gzip' }] } })
    const compressed = gzipSync(raw)
    store.setRequestBody(id, compressed.toString('base64'), compressed.length)
    let yielded = false
    setImmediate(() => { yielded = true })
    const hits = await store.filterSearch([{ field: 'body', op: 'contains', value: 'prefix-needle' }, { field: 'body', op: 'contains', value: 'tail-needle' }])
    expect(yielded).toBe(true)
    expect(hits[0].ids).toEqual([id])
    expect(hits[1].ids).toEqual([id])
  })
  it('changes detail revisions only on mutation, not on reads', () => {
    const { store } = makeStore()
    const id = createTx(store)
    const revision = store.detailVersion(id)
    store.getDetail(id)
    expect(store.detailVersion(id)).toBe(revision)
    store.appendNote(id, 'updated')
    expect(store.detailVersion(id)).toBeGreaterThan(revision)
  })
  it('keeps protected stream payloads charged after clearing other rows', () => {
    const { store } = makeStore()
    const id = createTx(store)
    store.update(id, { pinned: true })
    store.appendWsFrame(id, { direction: 'receive', opcode: 1, masked: false, payloadLength: 1, data: 'a'.repeat(32 * 1024 * 1024), timestamp: 1 })
    store.clear(true)
    store.appendWsFrame(id, { direction: 'receive', opcode: 1, masked: false, payloadLength: 1, data: 'a', timestamp: 2 })
    expect(store.get(id)!.wsFrames).toHaveLength(1)
  })
})
function createTx(store: CaptureStore): string {
  const t = store.createTransaction({
    request: {
      method: 'GET',
      path: `/tx-${++txSeq}`,
      scheme: 'http',
      host: 'test.local',
      port: 80,
      httpVersion: '1.1',
      headers: [],
      bodySize: 0
    },
    scheme: 'http'
  })
  return t.id
}

/** Deterministic pseudo-random byte buffer (reproducible across runs). */
function fillerBytes(len: number, seed: number): Buffer {
  const out = Buffer.alloc(len)
  let x = seed * 2654435761 + 1013904223
  for (let i = 0; i < len; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x & 0xff
  }
  return out
}

describe('CaptureStore.appendBody base64 precision', () => {
  it('round-trips non-aligned chunk boundaries exactly (response direction)', () => {
    const { store } = makeStore()
    const id = createTx(store)
    store.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })

    // deliberately non-3-byte-aligned chunk sizes, including tiny 1-2 byte chunks
    const sizes = [1, 2, 5, 3, 4, 7, 11, 1023, 1024, 1025, 1, 2]
    const chunks = sizes.map((n, i) => fillerBytes(n, i + 1))
    const full = Buffer.concat(chunks)
    const totalLen = full.length

    for (let i = 0; i < chunks.length; i++) {
      store.appendBody(id, 'response', chunks[i], totalLen)
      // exactness must hold at EVERY intermediate step, not only at the end
      const soFar = Buffer.concat(chunks.slice(0, i + 1))
      const body = store.get(id)!.response!.body ?? ''
      expect(Buffer.from(body, 'base64').equals(soFar), `mismatch after chunk ${i}`).toBe(true)
    }
    expect(Buffer.from(store.get(id)!.response!.body ?? '', 'base64').equals(full)).toBe(true)
    expect(store.get(id)!.response!.bodySize).toBe(totalLen)
  })

  it('round-trips non-aligned chunks on the request direction too', () => {
    const { store } = makeStore()
    const id = createTx(store)
    const chunks = [fillerBytes(5, 7), fillerBytes(1, 8), fillerBytes(2, 9), fillerBytes(64, 10)]
    const full = Buffer.concat(chunks)
    chunks.forEach((c, i) => store.appendBody(id, 'request', c, full.length))
    expect(Buffer.from(store.get(id)!.request.body ?? '', 'base64').equals(full)).toBe(true)
    expect(store.get(id)!.request.bodySize).toBe(full.length)
  })

  it('matches base64 of the full concatenation byte-for-byte', () => {
    const { store } = makeStore()
    const id = createTx(store)
    store.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
    const chunks = [fillerBytes(97, 3), fillerBytes(4096, 4), fillerBytes(131, 5)]
    const full = Buffer.concat(chunks)
    chunks.forEach((c) => store.appendBody(id, 'response', c, full.length))
    expect(store.get(id)!.response!.body).toBe(full.toString('base64'))
  })

  it('getDetail() composes the same exact body mid-stream', () => {
    const { store } = makeStore()
    const id = createTx(store)
    const part1 = fillerBytes(7, 11)
    store.appendBody(id, 'request', part1, 13)
    const detail: Transaction | undefined = store.getDetail(id)
    expect(Buffer.from(detail!.request.body ?? '', 'base64').equals(part1)).toBe(true)
  })

  it('keeps the 24MiB per-body cap, measured in ACTUAL accumulated bytes (fixed)', () => {
    const { store } = makeStore()
    const id = createTx(store)
    const CAP = 24 * 1024 * 1024
    // FIXED: a declared total beyond the cap no longer pins bodySize to the cap
    store.appendBody(id, 'request', fillerBytes(10, 21), CAP + 5)
    expect(store.get(id)!.request.bodySize).toBe(10)
    // real overflow: the chunk overshooting the remaining room is truncated at
    // exactly CAP actual bytes...
    store.appendBody(id, 'request', fillerBytes(CAP, 23), CAP)
    expect(store.get(id)!.request.bodySize).toBe(CAP)
    const bodyAtCap = store.get(id)!.request.body
    expect(Buffer.from(bodyAtCap ?? '', 'base64')).toHaveLength(CAP)
    // ...and further chunks are dropped once the cap is truly reached
    store.appendBody(id, 'request', fillerBytes(10, 22), 10)
    expect(store.get(id)!.request.body).toBe(bodyAtCap)
    expect(store.get(id)!.request.bodySize).toBe(CAP)
  })
})

describe('CaptureStore.evictIfNeeded pinned/saved exemption', () => {
  const MAX = 20000

  function bulkCreate(store: CaptureStore, n: number): string[] {
    const ids: string[] = []
    for (let i = 0; i < n; i++) ids.push(createTx(store))
    return ids
  }

  it('evicts the oldest unprotected rows and keeps pinned ones', () => {
    const { store, removedIds } = makeStore()
    const ids = bulkCreate(store, MAX)
    // pin BEFORE capacity overflows (eviction fires inside createTransaction)
    for (const id of ids.slice(0, 5)) store.get(id)!.pinned = true

    const next = bulkCreate(store, 3) // each create evicts one more unprotected row

    // the 5 pinned (oldest) survive; the next-oldest 3 unprotected are gone
    for (const id of ids.slice(0, 5)) expect(store.get(id), `pinned ${id} evicted`).toBeDefined()
    for (const id of ids.slice(5, 8)) expect(store.get(id), `oldest unprotected ${id} kept`).toBeUndefined()
    expect(removedIds).toEqual(ids.slice(5, 8))
    expect(store.list().length).toBe(MAX)
    for (const id of next) expect(store.get(id)).toBeDefined()
  })

  it('keeps saved/commented rows like clear(keepComments) does', () => {
    const { store, removedIds } = makeStore()
    const ids = bulkCreate(store, MAX)
    store.get(ids[0])!.saved = true
    store.get(ids[1])!.comment = 'keep me'

    bulkCreate(store, 1) // excess = 1

    expect(store.get(ids[0])).toBeDefined()
    expect(store.get(ids[1])).toBeDefined()
    expect(removedIds.length).toBe(1)
    expect(removedIds[0]).toBe(ids[2]) // first unprotected row
  })

  it('allows temporary over-capacity when every other row is protected', () => {
    const { store, removedIds } = makeStore()
    const ids = bulkCreate(store, MAX)
    for (const id of ids) store.get(id)!.pinned = true

    const next = bulkCreate(store, 1) // the created row is never its own eviction candidate

    expect(removedIds).toEqual([])
    expect(store.list().length).toBe(MAX + 1) // documented temporary over-capacity
    for (const id of next) expect(store.get(id)).toBeDefined()
  })

  it('never evicts protected rows: unprotected newcomers evict each other FIFO instead', () => {
    const { store, removedIds } = makeStore()
    const ids = bulkCreate(store, MAX)
    for (const id of ids) store.get(id)!.pinned = true

    const next = bulkCreate(store, 3)

    // the pinned backlog is untouched; over-capacity stays bounded at MAX+1
    for (const id of ids) expect(store.get(id), `pinned ${id} evicted`).toBeDefined()
    expect(store.get(next[0])).toBeUndefined()
    expect(store.get(next[1])).toBeUndefined()
    expect(store.get(next[2])).toBeDefined()
    expect(removedIds).toEqual([next[0], next[1]])
    expect(store.list().length).toBe(MAX + 1)
  })
})
