// capture.ts pure parts: parseQueryParams, toRow shape, filterSearch string
// matcher (matchSearchStr indirectly), FIFO eviction, and the appendBody /
// raw-body base64 accumulation paths.
//
// appendBody SPEC tests may be RED: the correct behavior is that base64
// accumulation survives ANY chunk boundary (esp. non-3-byte-aligned). If a
// parallel fix lands, these must turn GREEN; if they fail, the fix is pending.
import { describe, it, expect, vi } from 'vitest'
import * as zlib from 'node:zlib'
import { CaptureStore, toRow, parseQueryParams, headersToEntries, toBase64, type CaptureSink } from '../../src/engine/capture'
import type { Transaction, TrafficRow } from '@shared/protocol'

const makeSink = (): CaptureSink & {
  rowsBatch: ReturnType<typeof vi.fn>
  removed: ReturnType<typeof vi.fn>
  reset: ReturnType<typeof vi.fn>
  breakpoint: ReturnType<typeof vi.fn>
} => ({
  rowsBatch: vi.fn(),
  removed: vi.fn(),
  reset: vi.fn(),
  breakpoint: vi.fn()
})

const makeReq = (overrides: Partial<Transaction['request']> = {}): Transaction['request'] => ({
  method: 'GET',
  path: '/index.html',
  scheme: 'http',
  host: 'example.com',
  httpVersion: 'http/1.1',
  headers: [],
  bodySize: 0,
  ...overrides
})

const createStore = () => {
  const sink = makeSink()
  const store = new CaptureStore(sink)
  return { sink, store }
}

describe('parseQueryParams', () => {
  it('returns {} when the path has no query string', () => {
    expect(parseQueryParams('/plain')).toEqual({})
    expect(parseQueryParams('/')).toEqual({})
  })

  it('parses simple key=value pairs', () => {
    expect(parseQueryParams('/p?a=1&b=2')).toEqual({ a: '1', b: '2' })
  })

  it('percent-decodes keys and values, + means space in values', () => {
    expect(parseQueryParams('/p?na%20me=va%20lue')).toEqual({ 'na me': 'va lue' })
    expect(parseQueryParams('/p?q=hello+world')).toEqual({ q: 'hello world' })
  })

  it('value-less keys map to empty string', () => {
    expect(parseQueryParams('/p?flag&b')).toEqual({ flag: '', b: '' })
  })

  it('keeps raw text on malformed percent escapes', () => {
    expect(parseQueryParams('/p?bad=%zz&ok=%41')).toEqual({ bad: '%zz', ok: 'A' })
  })

  it('last duplicate key wins', () => {
    expect(parseQueryParams('/p?a=first&a=second')).toEqual({ a: 'second' })
  })

  it('ignores empty pairs (double ampersands)', () => {
    expect(parseQueryParams('/p?a=1&&b=2&')).toEqual({ a: '1', b: '2' })
  })

  it('strips the fragment before parsing: #hash is not part of the query (fixed)', () => {
    // FIXED: everything after '#' used to be glued onto the last value.
    expect(parseQueryParams('/p?a=1#frag/x')).toEqual({ a: '1' })
    expect(parseQueryParams('/p?a=1#x?b=2')).toEqual({ a: '1' })
    expect(parseQueryParams('/p#no-query')).toEqual({})
    expect(parseQueryParams('/p?a=1&b=2#anchor')).toEqual({ a: '1', b: '2' })
    // a percent-encoded hash is data, not a fragment delimiter
    expect(parseQueryParams('/p?a=one%23two')).toEqual({ a: 'one#two' })
  })
})

describe('headersToEntries / toBase64', () => {
  it('splits array header values into one entry per value and skips undefined', () => {
    expect(
      headersToEntries({
        'Set-Cookie': ['a=1', 'b=2'],
        Accept: 'text/html',
        'X-Missing': undefined
      })
    ).toEqual([
      { name: 'Set-Cookie', value: 'a=1' },
      { name: 'Set-Cookie', value: 'b=2' },
      { name: 'Accept', value: 'text/html' }
    ])
  })

  it('toBase64 encodes buffers', () => {
    expect(toBase64(Buffer.from('hi', 'utf8'))).toBe('aGk=')
  })
})

describe('toRow', () => {
  it('projects the row shape: request subset, no bodies, client icon dropped', () => {
    const t: Transaction = {
      id: 't1',
      seq: 7,
      state: 'complete',
      startedAt: 1700000000000,
      duration: 321,
      comment: 'hello',
      highlight: 2,
      pinned: true,
      saved: false,
      contentType: 'application/json',
      client: { processName: 'chrome.exe', pid: 42, icon: 'base64png', displayName: 'Chrome' },
      request: {
        method: 'POST',
        path: '/submit',
        scheme: 'https',
        host: 'api.com',
        port: 8443,
        httpVersion: 'http/2',
        headers: [{ name: 'A', value: '1' }],
        body: 'Ym9keQ==',
        bodySize: 5
      },
      response: {
        status: 404,
        statusMessage: 'Not Found',
        httpVersion: 'http/1.1',
        headers: [{ name: 'B', value: '2' }],
        body: 'cmF3',
        bodySize: 3,
        incomplete: true
      }
    }
    const row: TrafficRow = toRow(t)
    expect(row.id).toBe('t1')
    expect(row.seq).toBe(7)
    expect(row.state).toBe('complete')
    expect(row.request).toEqual({
      method: 'POST',
      path: '/submit',
      scheme: 'https',
      host: 'api.com',
      port: 8443,
      httpVersion: 'http/2',
      headers: [{ name: 'A', value: '1' }],
      bodySize: 5
    })
    expect('body' in row.request).toBe(false) // rows never carry bodies
    expect(row.response).toEqual({
      status: 404,
      statusMessage: 'Not Found',
      httpVersion: 'http/1.1',
      headers: [{ name: 'B', value: '2' }],
      bodySize: 3,
      incomplete: true
    })
    expect('body' in (row.response ?? {})).toBe(false)
    expect(row.responseStatus).toBe(404)
    expect(row.responseIncomplete).toBe(true)
    expect(row.client).toEqual({ processName: 'chrome.exe', pid: 42, displayName: 'Chrome', bundleId: undefined })
    expect('icon' in (row.client ?? {})).toBe(false)
    expect(row.comment).toBe('hello')
    expect(row.highlight).toBe(2)
    expect(row.pinned).toBe(true)
    expect(row.saved).toBe(false)
    expect(row.duration).toBe(321)
    expect(row.contentType).toBe('application/json')
  })

  it('omits response fields when there is no response yet', () => {
    const row = toRow({
      id: 't2',
      seq: 1,
      state: 'active',
      startedAt: 1,
      request: makeReq()
    })
    expect(row.response).toBeUndefined()
    expect(row.responseStatus).toBeUndefined()
    expect(row.responseIncomplete).toBeUndefined()
    expect(row.client).toBeUndefined()
    expect(row.comment).toBeUndefined()
  })
})

describe('CaptureStore.filterSearch (matchSearchStr via the public API)', () => {
  type TxOverrides = { path?: string; headers?: { name: string; value: string }[]; reqBody?: string; resBody?: string; resHeaders?: { name: string; value: string }[] }
  const txWith = (store: CaptureStore, overrides: TxOverrides): string => {
    const t = store.createTransaction({
      request: makeReq({
        path: overrides.path ?? '/p',
        headers: overrides.headers ?? [],
        ...(overrides.reqBody !== undefined ? { body: Buffer.from(overrides.reqBody, 'utf8').toString('base64') } : {})
      }),
      scheme: 'http'
    })
    if (overrides.resBody !== undefined || overrides.resHeaders !== undefined) {
      store.update(t.id, {
        response: {
          status: 200,
          statusMessage: 'OK',
          httpVersion: 'http/1.1',
          headers: overrides.resHeaders ?? [],
          ...(overrides.resBody !== undefined ? { body: Buffer.from(overrides.resBody, 'utf8').toString('base64') } : {}),
          bodySize: 0
        }
      })
    }
    return t.id
  }

  const idsFor = async (store: CaptureStore, clauses: { field: string; op: string; value: string }[]): Promise<string[]> =>
    (await store.filterSearch(clauses)).flatMap((r) => r.ids)

  it('body contains searches the decoded body text case-insensitively', async () => {
    const { store } = createStore()
    txWith(store, { reqBody: 'Hello World' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'body', op: 'contains', value: 'hello w' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'body', op: 'contains', value: 'nope' }])).toEqual([])
  })

  it('body searches gzip bodies after decoding (content-encoding header honored)', async () => {
    const { store } = createStore()
    const gz = zlib.gzipSync(Buffer.from('compressed needle', 'utf8')).toString('base64')
    store.createTransaction({
      request: makeReq({ path: '/gz', headers: [{ name: 'Content-Encoding', value: 'gzip' }], body: gz }),
      scheme: 'http'
    })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'body', op: 'contains', value: 'NEEDLE' }])).toEqual([t.id])
  })

  it('body matches the composite "requestBody\nresponseBody" text for exact (=) matches', async () => {
    const { store } = createStore()
    txWith(store, { reqBody: 'abc', resBody: 'def' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'body', op: '=', value: 'abc\ndef' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'body', op: '=', value: 'abc' }])).toEqual([]) // full text only
  })

  it('header.<name> clauses hit request first then response, case-insensitive', async () => {
    const { store } = createStore()
    txWith(store, { headers: [{ name: 'X-Token', value: 'sekret' }] })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'header.x-token', op: 'contains', value: 'SEK' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'header.x-other', op: 'contains', value: 'sek' }])).toEqual([])
  })

  it('header.<name> falls back to the response headers', async () => {
    const { store } = createStore()
    txWith(store, { resHeaders: [{ name: 'X-Rep', value: 'resp-value' }] })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'header.x-rep', op: '=', value: 'resp-value' }])).toEqual([t.id])
  })

  it('query.<name> clauses parse the request path', async () => {
    const { store } = createStore()
    txWith(store, { path: '/search?q=OpenProxy&page=2' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'query.q', op: '=', value: 'openproxy' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'query.page', op: '=', value: '2' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'query.missing', op: '=', value: '' }])).toEqual([t.id]) // missing key -> ''
    expect(await idsFor(store, [{ field: 'query.missing', op: '!=', value: '' }])).toEqual([])
  })

  it('ops: != / !contains / =~ / !~ behave like the renderer filter', async () => {
    const { store } = createStore()
    txWith(store, { path: '/p?q=abc' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'query.q', op: '!=', value: 'xyz' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'query.q', op: '!contains', value: 'zzz' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'query.q', op: '=~', value: '^a.c$' }])).toEqual([t.id])
    expect(await idsFor(store, [{ field: 'query.q', op: '!~', value: '^a.c$' }])).toEqual([])
  })

  it('invalid regex in =~ / !~ matches nothing (no rows pass)', async () => {
    const { store } = createStore()
    txWith(store, { path: '/p?q=abc' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'query.q', op: '=~', value: '(' }])).toEqual([])
    expect(await idsFor(store, [{ field: 'query.q', op: '!~', value: '(' }])).toEqual([])
  })

  it('unknown ops match nothing', async () => {
    const { store } = createStore()
    txWith(store, { path: '/p?q=abc' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'query.q', op: '~~', value: 'abc' }])).toEqual([])
    expect(await idsFor(store, [{ field: 'query.q', op: '>', value: 'abc' }])).toEqual([])
  })

  it('unknown clause fields are skipped entirely', async () => {
    const { store } = createStore()
    txWith(store, { path: '/p?q=abc' })
    const [t] = store.list()
    expect(await idsFor(store, [{ field: 'bogus', op: 'contains', value: 'x' }])).toEqual([])
  })

  it('caches per clause-set while the data version is unchanged; mutations invalidate', async () => {
    const { store } = createStore()
    txWith(store, { path: '/p?q=abc' })
    const [t] = store.list()
    const clauses = [{ field: 'query.q', op: '=', value: 'abc' }]
    const first = await store.filterSearch(clauses)
    const second = await store.filterSearch(clauses)
    expect(second).toBe(first) // same array instance = cache hit
    store.appendNote(t.id, 'bump version')
    const third = await store.filterSearch(clauses)
    expect(third).not.toBe(first)
    expect(third[0].ids).toEqual(first[0].ids)
  })

  it('empty clause list returns []', async () => {
    const { store } = createStore()
    expect(await store.filterSearch([])).toEqual([])
  })
})

describe('CaptureStore FIFO eviction (pinned/saved/commented are exempt)', () => {
  it('evicts the OLDEST UNPROTECTED transactions beyond 20000 entries; pinned rows survive', () => {
    // semantics (fixed): capacity eviction skips pinned/saved/commented rows
    // and drops the oldest unprotected ones instead.
    vi.useFakeTimers()
    try {
      const { store, sink } = createStore()
      const pinned = store.createTransaction({ request: makeReq({ path: '/pinned' }), scheme: 'http' })
      store.update(pinned.id, { pinned: true })
      const oldUnprotected = store.createTransaction({ request: makeReq({ path: '/old' }), scheme: 'http' })
      for (let i = 0; i < 20000; i++) {
        store.createTransaction({ request: makeReq({ path: '/p' + i }), scheme: 'http' })
      }
      // 20002 total -> 2 evicted (one per insert past the cap), always the
      // oldest UNPROTECTED rows: /old then /p0
      expect(store.get(pinned.id)).toBeDefined()
      expect(store.get(oldUnprotected.id)).toBeUndefined()
      const list = store.list()
      expect(list).toHaveLength(20000)
      expect(list[0].request.path).toBe('/pinned')
      expect(list[1].request.path).toBe('/p1')
      expect(sink.removed).toHaveBeenCalledTimes(2)
      expect(sink.removed).toHaveBeenCalledWith([oldUnprotected.id])
    } finally {
      vi.useRealTimers()
    }
  })

  it('at exactly 20000 entries nothing is evicted', () => {
    const { store } = createStore()
    const first = store.createTransaction({ request: makeReq({ path: '/keep' }), scheme: 'http' })
    for (let i = 0; i < 19999; i++) {
      store.createTransaction({ request: makeReq(), scheme: 'http' })
    }
    expect(store.list()).toHaveLength(20000)
    expect(store.get(first.id)).toBeDefined()
  })

  it('setRecording(false) stops storing new transactions and queuing their rows', () => {
    const { store, sink } = createStore()
    store.setRecording(false)
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    expect(store.get(t.id)).toBeUndefined()
    expect(store.list()).toHaveLength(0)
    expect(sink.rowsBatch).not.toHaveBeenCalled()
  })
})

describe('appendBody: base64 accumulation', () => {
  const withRequest = () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    return { store, id: t.id }
  }

  it('control case: 3-byte-aligned chunks accumulate without corruption (GREEN today)', () => {
    const { store, id } = withRequest()
    const payload = Buffer.from('ABCDEFGHI', 'utf8') // 9 bytes
    store.appendBody(id, 'request', payload.subarray(0, 3), payload.length)
    store.appendBody(id, 'request', payload.subarray(3, 6), payload.length)
    store.appendBody(id, 'request', payload.subarray(6), payload.length)
    const body = store.get(id)!.request.body!
    expect(Buffer.from(body, 'base64').equals(payload)).toBe(true)
    expect(body).toBe(payload.toString('base64'))
    expect(store.get(id)!.request.bodySize).toBe(9)
  })

  it('control case: a single append of the whole body is correct', () => {
    const { store, id } = withRequest()
    const payload = Buffer.from('0123456789', 'utf8')
    store.appendBody(id, 'request', payload, payload.length)
    expect(store.get(id)!.request.body).toBe(payload.toString('base64'))
  })

  it('[SPEC] non-3-aligned chunk boundaries must not corrupt the accumulated base64', () => {
    // CORRECT behavior spec: chunk-wise base64 concat is only valid when every
    // chunk size is a multiple of 3. The store must accumulate raw bytes (or
    // otherwise handle padding) so arbitrary stream chunking round-trips.
    const { store, id } = withRequest()
    const payload = Buffer.from('0123456789', 'utf8') // 10 bytes, split 1/2/3/4
    store.appendBody(id, 'request', payload.subarray(0, 1), payload.length)
    store.appendBody(id, 'request', payload.subarray(1, 3), payload.length)
    store.appendBody(id, 'request', payload.subarray(3, 6), payload.length)
    store.appendBody(id, 'request', payload.subarray(6), payload.length)
    const body = store.get(id)!.request.body!
    expect(body).toBe(payload.toString('base64')) // SPEC: may be RED
    expect(Buffer.from(body, 'base64').equals(payload)).toBe(true) // SPEC: may be RED
  })

  it('[SPEC] a single unaligned final chunk (7 bytes after aligned ones) must round-trip', () => {
    const { store, id } = withRequest()
    const payload = Buffer.from('nine-bytes!!', 'utf8') // 12 bytes: 3+3+... split 3/2/7
    store.appendBody(id, 'request', payload.subarray(0, 3), payload.length)
    store.appendBody(id, 'request', payload.subarray(3, 5), payload.length)
    store.appendBody(id, 'request', payload.subarray(5), payload.length)
    const body = store.get(id)!.request.body!
    expect(Buffer.from(body, 'base64').equals(payload)).toBe(true) // SPEC: may be RED
  })

  it('appends to the response side when a response exists', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    store.update(t.id, {
      response: { status: 200, statusMessage: 'OK', httpVersion: 'http/1.1', headers: [], bodySize: 0 }
    })
    const payload = Buffer.from('0123456789', 'utf8')
    store.appendBody(t.id, 'response', payload, payload.length)
    const body = store.get(t.id)!.response!.body!
    expect(body).toBe(payload.toString('base64'))
    expect(store.get(t.id)!.response!.bodySize).toBe(10)
  })

  it('silently ignores response chunks when no response object exists yet', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    expect(() => store.appendBody(t.id, 'response', Buffer.from('x'), 1)).not.toThrow()
    expect(store.get(t.id)!.response).toBeUndefined()
    expect(store.get(t.id)!.response?.body).toBeUndefined()
  })

  it('body cap keys off ACTUAL accumulated bytes, not the declared totalLen (fixed)', () => {
    // FIXED: a declared total beyond the cap used to pin bodySize to the cap
    // and silently drop every later chunk even when only a few real bytes had
    // arrived. bodySize now tracks the real accumulated bytes; the 24MiB cap
    // truncates actual overflow.
    const { store, id } = withRequest()
    const cap = 24 * 1024 * 1024
    store.appendBody(id, 'request', Buffer.from('small', 'utf8'), cap + 5)
    expect(store.get(id)!.request.bodySize).toBe(5)
    store.appendBody(id, 'request', Buffer.from('more', 'utf8'), cap + 5)
    const full = Buffer.from('smallmore', 'utf8')
    expect(store.get(id)!.request.body).toBe(full.toString('base64'))
    expect(store.get(id)!.request.bodySize).toBe(9)
  })

  it('appendBody for an unknown transaction id is a no-op', () => {
    const { store } = createStore()
    expect(() => store.appendBody('ghost', 'request', Buffer.from('x'), 1)).not.toThrow()
  })
})

describe('raw streaming body path (appendRawBody / finishRawBody / getDetail)', () => {
  it('accumulates raw bytes across arbitrary chunk boundaries and composes on getDetail', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    const payload = Buffer.from('0123456789', 'utf8')
    store.beginRawBody(t.id)
    store.appendRawBody(t.id, 'request', payload.subarray(0, 1))
    store.appendRawBody(t.id, 'request', payload.subarray(1, 3))
    store.appendRawBody(t.id, 'request', payload.subarray(3, 6))
    store.appendRawBody(t.id, 'request', payload.subarray(6))
    const mid = store.getDetail(t.id)!
    expect(mid).not.toBe(store.get(t.id)) // getDetail clones when raw data exists
    expect(Buffer.from(mid.request.body!, 'base64').equals(payload)).toBe(true)
    expect(mid.request.bodySize).toBe(10)
    // the underlying transaction still has no body until finishRawBody
    expect(store.get(t.id)!.request.body).toBeUndefined()
  })

  it('finishRawBody flushes base64 once and clears response.incomplete', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    store.update(t.id, {
      response: { status: 200, statusMessage: 'OK', httpVersion: 'http/1.1', headers: [], bodySize: 0, incomplete: true }
    })
    const payload = Buffer.from('response-body', 'utf8')
    store.appendRawBody(t.id, 'response', payload.subarray(0, 4)) // auto-creates the accumulator
    store.appendRawBody(t.id, 'response', payload.subarray(4))
    store.finishRawBody(t.id, 'response')
    const done = store.get(t.id)!
    expect(done.response!.body).toBe(payload.toString('base64'))
    expect(done.response!.bodySize).toBe(payload.length)
    expect(done.response!.incomplete).toBe(false)
  })

  it('stored chunks are copies: mutating the caller buffer afterwards is safe', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    const chunk = Buffer.from('ABCD', 'utf8')
    store.appendRawBody(t.id, 'request', chunk)
    chunk.fill('x')
    expect(store.getDetail(t.id)!.request.body).toBe(Buffer.from('ABCD', 'utf8').toString('base64'))
  })

  it('getDetail returns the same reference when no raw bodies are tracked', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    expect(store.getDetail(t.id)).toBe(store.get(t.id))
    expect(store.getDetail('ghost')).toBeUndefined()
  })

  it('clear(keepComments=true) keeps pinned/commented/saved rows and resets the sink', () => {
    const { store, sink } = createStore()
    const keep = store.createTransaction({ request: makeReq({ path: '/keep' }), scheme: 'http' })
    store.update(keep.id, { pinned: true })
    const drop = store.createTransaction({ request: makeReq({ path: '/drop' }), scheme: 'http' })
    store.clear(true)
    expect(store.get(keep.id)).toBeDefined()
    expect(store.get(drop.id)).toBeUndefined()
    expect(sink.reset).toHaveBeenCalledTimes(1)
    expect(store.list()).toHaveLength(1)
  })
})

describe('CaptureStore memory-budget lifecycle (round-9 fixes)', () => {
  it('evicted/deleted transactions do not ride the next flush batch', () => {
    // A row queued for flush and then deleted must not resurrect in the
    // renderer: pendingRows is purged together with the store.
    vi.useFakeTimers()
    try {
      const { store, sink } = createStore()
      const t = store.createTransaction({ request: makeReq({ path: '/doomed' }), scheme: 'http' })
      store.remove(t.id) // row is pending, then removed before flush
      vi.advanceTimersByTime(100)
      const pushed = sink.rowsBatch.mock.calls.flatMap((c) => c[0].map((r: TrafficRow) => r.id))
      expect(pushed).not.toContain(t.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it('capacity eviction purges pending snapshots of removed ids too', () => {
    vi.useFakeTimers()
    try {
      const { store, sink } = createStore()
      const old = store.createTransaction({ request: makeReq({ path: '/old' }), scheme: 'http' })
      for (let i = 0; i < 20000; i++) {
        store.createTransaction({ request: makeReq({ path: '/p' + i }), scheme: 'http' })
      }
      vi.advanceTimersByTime(100)
      const pushed = sink.rowsBatch.mock.calls.flatMap((c) => c[0].map((r: TrafficRow) => r.id))
      expect(pushed).not.toContain(old.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it('raw accumulators are NOT recreated for removed transactions (streaming after delete)', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq({ path: '/streaming' }), scheme: 'http' })
    store.beginRawBody(t.id)
    store.appendRawBody(t.id, 'response', Buffer.from('abc'))
    store.remove(t.id) // socket still streaming: late chunks keep arriving
    store.appendRawBody(t.id, 'response', Buffer.from('def'))
    store.beginRawBody(t.id)
    // nothing resurrects: getDetail returns undefined, store has no transaction
    expect(store.get(t.id)).toBeUndefined()
    expect(store.getDetail(t.id)).toBeUndefined()
  })

  it('WS message capture is capped per transaction (count + bytes)', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq({ path: '/ws' }), scheme: 'http' })
    const frame = (n: number) => ({ direction: 'send' as const, opcode: 1, masked: true, payloadLength: 3, data: Buffer.alloc(1024 * 1024, n).toString('base64'), timestamp: 0 })
    for (let i = 0; i < 40; i++) store.appendWsFrame(t.id, frame(i))
    // 40 x 1 MiB > 32 MiB per-transaction stream budget: appending stopped
    expect(t.wsFrames!.length).toBeLessThan(40)
    expect(t.wsFrames!.length).toBeGreaterThan(0)
    // a note explains the cap exactly once
    const notes = t.notes ?? []
    expect(notes.filter((n) => n.includes('capture capped'))).toHaveLength(1)
  })

  it('gRPC message capture is capped per transaction', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq({ path: '/grpc' }), scheme: 'http' })
    const msg = { direction: 'receive' as const, compressed: false, length: 3, data: Buffer.alloc(2 * 1024 * 1024, 7).toString('base64') }
    for (let i = 0; i < 30; i++) store.appendGrpcMessage(t.id, msg)
    expect(t.grpcMessages!.length).toBeLessThan(30)
    expect(t.grpcMessages!.length).toBeGreaterThan(0)
  })

  it('filterSearch cache is invalidated by clear() (stale results must not reference removed ids)', async () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq({ path: '/p?q=abc' }), scheme: 'http' })
    const clauses = [{ field: 'query.q', op: '=', value: 'abc' }]
    const before = await store.filterSearch(clauses)
    expect(before[0].ids).toEqual([t.id])
    store.clear(false)
    const after = await store.filterSearch(clauses)
    expect(after[0].ids).toEqual([])
  })

  it('raw budget eviction frees the oldest raw bodies when the budget overflows', () => {
    // Budget is 256 MiB; each transaction gets a 4 MiB raw body -> the oldest
    // rows are evicted once ~64 transactions pile up raw capture.
    const { store, sink } = createStore()
    const chunk = Buffer.alloc(4 * 1024 * 1024, 0x64)
    const created: string[] = []
    for (let i = 0; i < 80; i++) {
      const t = store.createTransaction({ request: makeReq({ path: '/raw' + i }), scheme: 'http' })
      created.push(t.id)
      store.beginRawBody(t.id)
      store.appendRawBody(t.id, 'request', chunk)
    }
    // budget enforcement kicked in: the oldest raw rows are gone
    expect(store.get(created[0])).toBeUndefined()
    // the newest rows survive
    expect(store.get(created[created.length - 1])).toBeDefined()
    // evictions were reported to the sink (renderer removes the rows)
    const removedIds = sink.removed.mock.calls.flatMap((c) => c[0])
    expect(removedIds).toContain(created[0])
  })
})

describe('CaptureStore capture budget v2 (stored base64 + global stream budget)', () => {
  it('finished base64 bodies count toward the budget: oldest rows evicted on overflow', () => {
    // 70 x 4 MiB raw -> finished to base64 (~5.6 MiB strings each) = ~393 MiB,
    // far over the 256 MiB budget. The first revision dropped finished bodies
    // from the ledger (budget showed 0 while ~373 MiB stayed on transactions).
    const { store, sink } = createStore()
    const chunk = Buffer.alloc(4 * 1024 * 1024, 0x65)
    const created: string[] = []
    for (let i = 0; i < 70; i++) {
      const t = store.createTransaction({ request: makeReq({ path: '/done' + i }), scheme: 'http' })
      created.push(t.id)
      // a streaming response exists before the body finishes (relay contract)
      store.update(t.id, { response: { status: 200, statusMessage: 'OK', httpVersion: 'http/1.1', headers: [], bodySize: 0 } })
      store.beginRawBody(t.id)
      store.appendRawBody(t.id, 'response', chunk)
      store.finishRawBody(t.id, 'response')
    }
    // budget enforcement evicted the OLDEST finished rows
    expect(store.get(created[0])).toBeUndefined()
    expect(store.get(created[created.length - 1])).toBeDefined()
    const removedIds = sink.removed.mock.calls.flatMap((c) => c[0])
    expect(removedIds).toContain(created[0])
  })

  it('update() patches carrying base64 bodies count toward the budget', () => {
    // the buffered write-back path stores bodies via update()
    const { store } = createStore()
    const b64 = Buffer.alloc(4 * 1024 * 1024, 0x66).toString('base64')
    const created: string[] = []
    for (let i = 0; i < 60; i++) {
      const t = store.createTransaction({ request: makeReq({ path: '/upd' + i }), scheme: 'http' })
      created.push(t.id)
      store.update(t.id, {
        response: { status: 200, statusMessage: 'OK', httpVersion: 'http/1.1', headers: [], body: b64, bodySize: 4 * 1024 * 1024 }
      })
    }
    expect(store.get(created[0])).toBeUndefined()
    expect(store.get(created[created.length - 1])).toBeDefined()
  })

  it('WS/gRPC payloads count toward the GLOBAL budget across transactions', () => {
    // 90 transactions x 3 MiB frames = 270 MiB > 256 MiB: per-transaction
    // caps alone let unlimited long-lived connections accumulate memory.
    const { store, sink } = createStore()
    const frame = { direction: 'send' as const, opcode: 1, masked: true, payloadLength: 3, data: Buffer.alloc(3 * 1024 * 1024, 0x67).toString('base64'), timestamp: 0 }
    const created: string[] = []
    for (let i = 0; i < 90; i++) {
      const t = store.createTransaction({ request: makeReq({ path: '/ws' + i }), scheme: 'http' })
      created.push(t.id)
      store.appendWsFrame(t.id, frame)
    }
    expect(store.get(created[0])).toBeUndefined()
    expect(store.get(created[created.length - 1])).toBeDefined()
    const removedIds = sink.removed.mock.calls.flatMap((c) => c[0])
    expect(removedIds).toContain(created[0])
  })
})

describe('CaptureStore.async filterSearch staleness (version-checked scan)', () => {
  it('a scan that races clear() does not cache stale ids as fresh', async () => {
    const { store } = createStore()
    for (let i = 0; i < 600; i++) {
      store.createTransaction({ request: makeReq({ path: '/p?q=abc' }), scheme: 'http' })
    }
    const clauses = [{ field: 'query.q', op: '=', value: 'abc' }]
    // the scan parks at its first event-loop yield (row 250 of 600)
    const pending = store.filterSearch(clauses)
    store.clear(false) // wipes the store while the scan is in flight
    const results = await pending
    // rescan after the clear: empty, NOT 600 stale ids served as fresh
    expect(results[0].ids).toEqual([])
    // and the cache now serves the same (correct) result instance
    const again = await store.filterSearch(clauses)
    expect(again).toBe(results)
  })

  it('a quiescent store caches normally (rescan loop does not loop forever)', async () => {
    const { store } = createStore()
    store.createTransaction({ request: makeReq({ path: '/p?q=hit' }), scheme: 'http' })
    const clauses = [{ field: 'query.q', op: '=', value: 'hit' }]
    const first = await store.filterSearch(clauses)
    expect(first[0].ids).toHaveLength(1)
    const second = await store.filterSearch(clauses)
    expect(second).toBe(first)
  })
})

describe('CaptureStore.setRequestBody (round-11 exclusive body writes)', () => {
  it('request bodies stored via setRequestBody count toward the global budget', () => {
    // 50 x 4 MiB POST bodies (~281 MiB of base64) — the round-9 delta-on-update
    // accounting saw a zero delta here and kept everything past the budget.
    const { store, sink } = createStore()
    const b64 = Buffer.alloc(4 * 1024 * 1024, 0x70).toString('base64')
    const created: string[] = []
    for (let i = 0; i < 50; i++) {
      const t = store.createTransaction({ request: makeReq({ path: '/post' + i, method: 'POST' }), scheme: 'http' })
      created.push(t.id)
      store.setRequestBody(t.id, b64, 4 * 1024 * 1024)
    }
    expect(store.get(created[0])).toBeUndefined()
    expect(store.get(created[created.length - 1])).toBeDefined()
    const removedIds = sink.removed.mock.calls.flatMap((c) => c[0])
    expect(removedIds).toContain(created[0])
  })

  it('setRequestBody replaces an existing body without double counting', () => {
    const { store } = createStore()
    const t = store.createTransaction({ request: makeReq(), scheme: 'http' })
    const big = Buffer.alloc(1024 * 1024, 0x71).toString('base64')
    store.setRequestBody(t.id, big, 1024 * 1024)
    // replace with a larger one: budget grows by the DELTA, not the sum
    const bigger = Buffer.alloc(2 * 1024 * 1024, 0x72).toString('base64')
    store.setRequestBody(t.id, bigger, 2 * 1024 * 1024)
    // sanity: the stored body is exactly the last write
    expect(Buffer.from(t.request.body!, 'base64').equals(Buffer.alloc(2 * 1024 * 1024, 0x72))).toBe(true)
    expect(t.request.bodySize).toBe(2 * 1024 * 1024)
  })
})
