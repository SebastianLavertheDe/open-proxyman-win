// har.ts (renderer): HAR 1.2 export structure, import round-trip, CSV escaping.
// api.ts (imported by har.ts) reads `window.proxy` at module-eval time — we
// stub a plain object onto globalThis BEFORE the dynamic import so the module
// loads in the node environment (no jsdom involved).
/* eslint-disable @typescript-eslint/no-explicit-any */
;(globalThis as any).window = { proxy: {} }
const har = await import('../../src/renderer/src/utils/har')
import { describe, it, expect } from 'vitest'
import type { Transaction, HeaderEntry, WsFrameInfo } from '@shared/protocol'

const hdr = (name: string, value: string): HeaderEntry => ({ name, value })

const tx = (overrides: Partial<Transaction> = {}): Transaction => ({
  id: 't1',
  seq: 1,
  state: 'complete',
  startedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  duration: 123,
  remoteAddress: '192.168.1.50',
  request: {
    method: 'GET',
    path: '/v1/things?a=1&b=2',
    scheme: 'https',
    host: 'api.example.com',
    port: 443,
    httpVersion: '1.1',
    headers: [hdr('Accept', 'application/json'), hdr('Cookie', 'session=abc; theme=dark; emptyflag')],
    bodySize: 0
  },
  response: {
    status: 200,
    statusMessage: 'OK',
    httpVersion: '1.1',
    headers: [hdr('Content-Type', 'application/json'), hdr('Set-Cookie', 'k=v; Path=/'), hdr('Set-Cookie', 'k2=v2')],
    body: Buffer.from('"hello har"', 'utf8').toString('base64'),
    bodySize: 11
  },
  contentType: 'application/json',
  ...overrides
})

describe('fullUrl', () => {
  it('builds absolute URLs, omitting default ports', () => {
    expect(har.fullUrl({ method: 'GET', path: '/p', scheme: 'https', host: 'a.com', port: 443, httpVersion: '1.1', headers: [], bodySize: 0 })).toBe('https://a.com/p')
    expect(har.fullUrl({ method: 'GET', path: '/p', scheme: 'http', host: 'a.com', port: 80, httpVersion: '1.1', headers: [], bodySize: 0 })).toBe('http://a.com/p')
    expect(har.fullUrl({ method: 'GET', path: '/p', scheme: 'http', host: 'a.com', port: 8080, httpVersion: '1.1', headers: [], bodySize: 0 })).toBe('http://a.com:8080/p')
  })

  it('adds a leading slash to relative paths and passes absolute http paths through', () => {
    expect(har.fullUrl({ method: 'GET', path: 'x', scheme: 'http', host: 'a.com', httpVersion: '1.1', headers: [], bodySize: 0 })).toBe('http://a.com/x')
    expect(har.fullUrl({ method: 'CONNECT', path: 'https://a.com:443/x', scheme: 'tunnel', host: 'a.com', port: 443, httpVersion: '1.1', headers: [], bodySize: 0 })).toBe('https://a.com:443/x')
  })

  it('maps ws/wss/tunnel/unknown schemes', () => {
    const mk = (scheme: string) => har.fullUrl({ method: 'GET', path: '/p', scheme, host: 'a.com', httpVersion: '1.1', headers: [], bodySize: 0 })
    expect(mk('ws')).toBe('http://a.com/p')
    expect(mk('wss')).toBe('https://a.com/p')
    expect(mk('tunnel')).toBe('https://a.com/p')
    expect(mk('unknown')).toBe('https://a.com/p')
    expect(mk('socks')).toBe('socks://a.com/p')
  })
})

describe('toHar structure', () => {
  it('produces a HAR 1.2 log with creator and one page per unique host:port', () => {
    const file = har.toHar([tx(), tx({ id: 't2', request: { ...tx().request, host: 'other.com' } })])
    expect(file.log.version).toBe('1.2')
    expect(file.log.creator.name).toBe('OpenProxyman')
    expect(file.log.pages).toHaveLength(2)
    expect(file.log.pages[0].id).toBe('api.example.com:443')
    expect(file.log.pages[0].title).toBe('https://api.example.com:443')
    expect(file.log.pages[0].pageTimings).toEqual({ onContentLoad: -1, onLoad: -1 })
    expect(file.log.entries).toHaveLength(2)
  })

  it('maps entry basics: ISO time, duration fallback chain, -1 timings, headersSize -1', () => {
    const e = har.toHar([tx()]).log.entries[0]
    expect(e.startedDateTime).toBe('2026-01-02T03:04:05.000Z')
    expect(e.time).toBe(123)
    expect(e.timings).toEqual({ blocked: -1, dns: -1, connect: -1, send: -1, wait: -1, receive: -1, ssl: -1 })
    expect(e.request.headersSize).toBe(-1)
    expect(e.response.headersSize).toBe(-1)
    // duration missing -> completedAt - startedAt
    const t2 = tx({ id: 't9', duration: undefined, completedAt: Date.UTC(2026, 0, 2, 3, 4, 5, 400) })
    expect(har.toHar([t2]).log.entries[0].time).toBe(400)
    // neither -> 0
    const t3 = tx({ id: 't10', duration: undefined })
    expect(har.toHar([t3]).log.entries[0].time).toBe(0)
  })

  it('normalizes httpVersion to HTTP/x.y', () => {
    const e = har.toHar([tx({ request: { ...tx().request, httpVersion: '2.0' } })]).log.entries[0]
    expect(e.request.httpVersion).toBe('HTTP/2.0')
    const e2 = har.toHar([tx({ request: { ...tx().request, httpVersion: 'HTTP/1.1' } })]).log.entries[0]
    expect(e2.request.httpVersion).toBe('HTTP/1.1')
    const e3 = har.toHar([tx({ request: { ...tx().request, httpVersion: '' } })]).log.entries[0]
    expect(e3.request.httpVersion).toBe('HTTP/1.1')
  })

  it('parses queryString from the request URL', () => {
    const e = har.toHar([tx()]).log.entries[0]
    expect(e.request.queryString).toEqual([{ name: 'a', value: '1' }, { name: 'b', value: '2' }])
  })

  it('parses request cookies from the Cookie header (value-less cookies kept)', () => {
    const e = har.toHar([tx()]).log.entries[0]
    expect(e.request.cookies).toEqual([
      { name: 'session', value: 'abc' },
      { name: 'theme', value: 'dark' },
      { name: 'emptyflag', value: '' }
    ])
  })

  it('parses response cookies from every Set-Cookie header (name=value only)', () => {
    const e = har.toHar([tx()]).log.entries[0]
    expect(e.response.cookies).toEqual([{ name: 'k', value: 'v' }, { name: 'k2', value: 'v2' }])
  })

  it('emits postData with utf8-decoded body and mimeType from Content-Type', () => {
    const e = har.toHar([
      tx({
        request: { ...tx().request, method: 'POST', body: Buffer.from('payload text', 'utf8').toString('base64'), bodySize: 12, headers: [hdr('Content-Type', 'text/plain')] }
      })
    ]).log.entries[0]
    expect(e.request.postData).toEqual({ mimeType: 'text/plain', params: [], text: 'payload text' })
  })

  it('falls back to application/octet-stream when no Content-Type exists', () => {
    const e = har.toHar([
      tx({ request: { ...tx().request, method: 'POST', body: Buffer.from('x', 'utf8').toString('base64'), headers: [] } })
    ]).log.entries[0]
    expect(e.request.postData!.mimeType).toBe('application/octet-stream')
  })

  it('marks utf8-decodable response bodies as text, binary as base64', () => {
    const textEntry = har.toHar([tx()]).log.entries[0]
    expect(textEntry.response.content).toEqual({
      size: 11,
      mimeType: 'application/json',
      text: '"hello har"',
      encoding: 'utf8'
    })
    const binaryB64 = Buffer.from([0x00, 0xff, 0xfe, 0x80]).toString('base64')
    const binEntry = har.toHar([tx({ id: 'b1', response: { ...tx().response!, body: binaryB64, bodySize: 4 }, contentType: 'application/octet-stream' })]).log.entries[0]
    expect(binEntry.response.content.encoding).toBe('base64')
    expect(binEntry.response.content.text).toBe(binaryB64)
  })

  it('maps redirectURL from the Location header', () => {
    const e = har.toHar([
      tx({ response: { ...tx().response!, status: 302, headers: [hdr('Location', 'https://other.example/landed')] } })
    ]).log.entries[0]
    expect(e.response.redirectURL).toBe('https://other.example/landed')
  })

  it('sets Proxyman private fields: _id/_isHTTPS/_clientAddress/_serverPort', () => {
    const e = har.toHar([tx({clientAddress:'192.168.1.50'})]).log.entries[0]
    expect(e._openproxymanId).toBe('t1')
    expect(e._id).toBe('t1')
    expect(e._name).toBe('t1')
    expect(e._isHTTPS).toBe(true)
    expect(e._isIntercepted).toBe(true)
    expect(e._clientAddress).toBe('192.168.1.50')
    expect(e._serverPort).toBe(443)
    const plain = har.toHar([tx({ id: 'p', remoteAddress: undefined, request: { ...tx().request, scheme: 'http', port: 80 } })]).log.entries[0]
    expect(plain._isHTTPS).toBe(false)
    expect((plain as any)._clientAddress).toBeUndefined()
    // serverIPAddress is declared in the HarEntry type but never populated by toHar (documented)
    expect((plain as any).serverIPAddress).toBeUndefined()
  })

  it('maps wsFrames to _webSocketMessages: text decoded, binary kept base64, close code parsed', () => {
    const frames: WsFrameInfo[] = [
      { direction: 'send', opcode: 1, masked: false, payloadLength: 2, data: Buffer.from('hi', 'utf8').toString('base64'), timestamp: 1700000000000 },
      { direction: 'receive', opcode: 2, masked: true, payloadLength: 3, data: Buffer.from([1, 2, 3]).toString('base64'), timestamp: 1700000001000 },
      { direction: 'receive', opcode: 8, masked: false, payloadLength: 2, data: Buffer.from([0x03, 0xe8]).toString('base64'), timestamp: 1700000002000 }
    ]
    const e = har.toHar([tx({ id: 'w', wsFrames: frames })]).log.entries[0]
    const msgs = e._webSocketMessages!
    expect(msgs).toHaveLength(3)
    expect(msgs[0]).toEqual({ data: 'hi', type: 'send', time: 1700000000, opcode: 1 })
    expect(msgs[1].data).toBe(Buffer.from([1, 2, 3]).toString('base64'))
    expect(msgs[1].type).toBe('receive')
    expect(msgs[2].data).toBe('Close (code=1000)')
    expect(msgs[2].opcode).toBe(8)
  })

  it('omits _webSocketMessages when there are no ws frames', () => {
    const e = har.toHar([tx()]).log.entries[0]
    expect(e._webSocketMessages).toBeUndefined()
  })
})

describe('parseHarTransactions (import)', () => {
  it('returns [] for HAR files without entries', () => {
    expect(har.parseHarTransactions({})).toEqual([])
    expect(har.parseHarTransactions({ log: {} })).toEqual([])
    expect(har.parseHarTransactions({ log: { entries: 'nope' } })).toEqual([])
  })

  it('imports a full HAR entry back into a transaction', () => {
    const harFile = har.toHar([tx()])
    const [t] = har.parseHarTransactions(harFile)
    expect(t.id).toBe('har-0')
    expect(t.seq).toBe(1)
    expect(t.state).toBe('complete')
    expect(t.request.method).toBe('GET')
    expect(t.request.scheme).toBe('https')
    expect(t.request.host).toBe('api.example.com')
    expect(t.request.path).toBe('/v1/things?a=1&b=2')
    expect(t.response!.status).toBe(200)
    expect(t.response!.statusMessage).toBe('OK')
    expect(t.contentType).toBe('application/json')
    expect(t.comment).toBeUndefined()
  })

  it('round-trips utf8 bodies: import -> base64 -> decode matches the original', () => {
    const harFile = har.toHar([tx()])
    const [t] = har.parseHarTransactions(harFile)
    expect(Buffer.from(t.request.body ?? '', 'base64').toString('utf8')).toBe('') // GET had no body
    expect(Buffer.from(t.response!.body ?? '', 'base64').toString('utf8')).toBe('"hello har"')
  })

  it('keeps base64-encoded response content raw (encoding: base64)', () => {
    const binaryB64 = Buffer.from([0x00, 0xff, 0xfe]).toString('base64')
    const harFile = {
      log: {
        entries: [
          {
            startedDateTime: '2026-01-02T03:04:05.000Z',
            time: 10,
            request: { method: 'GET', url: 'https://a.com/x' },
            response: { status: 200, content: { size: 3, mimeType: 'application/octet-stream', text: binaryB64, encoding: 'base64' } }
          }
        ]
      }
    }
    const [t] = har.parseHarTransactions(harFile)
    expect(t.response!.body).toBe(binaryB64)
    expect(t.response!.bodySize).toBe(3)
  })

  it('splits e.time into a 80/20 TTFB + Content Download timing', () => {
    const harFile = { log: { entries: [{ startedDateTime: '2026-01-02T03:04:05.000Z', time: 100, request: { method: 'GET', url: 'https://a.com/' }, response: { status: 200 } }] } }
    const [t] = har.parseHarTransactions(harFile)
    expect(t.duration).toBe(100)
    expect(t.timing).toEqual([
      { label: 'Time To First Byte', start: 0, duration: 80 },
      { label: 'Content Download', start: 80, duration: 20 }
    ])
  })

  it('preserves an entry comment and ids har-<i> / seq i+1 across entries', () => {
    const harFile = {
      log: {
        entries: [
          { startedDateTime: '2026-01-02T03:04:05.000Z', time: 1, request: { method: 'GET', url: 'https://a.com/1' }, comment: 'keep me' },
          { startedDateTime: '2026-01-02T03:04:06.000Z', time: 2, request: { method: 'POST', url: 'http://b.com:8080/2' } }
        ]
      }
    }
    const ts = har.parseHarTransactions(harFile)
    expect(ts).toHaveLength(2)
    expect(ts[0].id).toBe('har-0')
    expect(ts[0].comment).toBe('keep me')
    expect(ts[1].id).toBe('har-1')
    expect(ts[1].seq).toBe(2)
    expect(ts[1].request.port).toBe(8080)
    expect(ts[1].request.scheme).toBe('http')
  })

  it('tolerates URLs without scheme: host empty, scheme falls back to https, path kept', () => {
    const harFile = { log: { entries: [{ request: { method: 'GET', url: 'not a url at all' }, response: { status: 0 } }] } }
    const [t] = har.parseHarTransactions(harFile)
    expect(t.request.scheme).toBe('https') // 'unknown' -> https fallback in parseHarTransactions
    expect(t.request.host).toBe('')
    expect(t.request.path).toBe('not a url at all')
  })

  it('falls back to byte length for negative/missing bodySize values', () => {
    const harFile = {
      log: {
        entries: [
          {
            startedDateTime: '2026-01-02T03:04:05.000Z',
            time: 0,
            request: { method: 'POST', url: 'https://a.com/', bodySize: -1, postData: { text: '五个' } }
          }
        ]
      }
    }
    const [t] = har.parseHarTransactions(harFile)
    expect(t.request.bodySize).toBe(6) // Buffer.byteLength('五个', 'utf8')
    expect(Buffer.from(t.request.body!, 'base64').toString('utf8')).toBe('五个')
  })

  it('export -> import -> key fields match (round-trip)', () => {
    const original = tx({
      request: { ...tx().request, method: 'POST', body: Buffer.from('round trip body', 'utf8').toString('base64'), bodySize: 15 }
    })
    const ts = har.parseHarTransactions(har.toHar([original]))
    const t = ts[0]
    expect(t.request.method).toBe('POST')
    expect(t.request.host).toBe('api.example.com')
    expect(t.request.path).toBe('/v1/things?a=1&b=2')
    expect(t.response!.status).toBe(200)
    expect(t.response!.headers).toEqual([
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Set-Cookie', value: 'k=v; Path=/' },
      { name: 'Set-Cookie', value: 'k2=v2' }
    ])
    expect(Buffer.from(t.request.body!, 'base64').toString('utf8')).toBe('round trip body')
    expect(Buffer.from(t.response!.body!, 'base64').toString('utf8')).toBe('"hello har"')
  })
})

describe('toCsv', () => {
  const csvRow = (overrides: any = {}): any => ({
    id: 'r1',
    state: 'complete',
    seq: 1,
    startedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    duration: 1234.6,
    contentType: 'text/html',
    comment: '',
    request: { method: 'GET', path: '/p', scheme: 'https', host: 'a.com', port: 443, httpVersion: '1.1', headers: [], bodySize: 10 },
    response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 20 },
    ...overrides
  })

  it('writes the exact header row and CRLF line endings with a trailing newline', () => {
    const csv = har.toCsv([])
    expect(csv).toBe('"ID","Method","Status","URL","Host","Client","Time","Duration","Request Size","Response Size","Content-Type","Comment"\r\n')
  })

  it('serializes fields in column order: ISO time, rounded duration, sizes', () => {
    const csv = har.toCsv([csvRow()])
    const lines = csv.split('\r\n').filter((l) => l.length > 0)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe('"r1","GET","200","https://a.com/p","a.com","","2026-01-02T03:04:05.000Z","1235","10","20","text/html",""')
  })

  it('doubles quotes, preserves commas and newlines inside quoted fields', () => {
    const csv = har.toCsv([csvRow({ comment: 'has, comma and "quotes"\nnewline' })])
    expect(csv).toContain('"has, comma and ""quotes""\nnewline"')
  })

  it('falls back to responseStatus when response is missing, empty status when both missing', () => {
    const withFallback = csvRow({ response: undefined, responseStatus: 599 })
    expect(har.toCsv([withFallback]).split('\r\n')[1]).toContain('"599"')
    const noStatus = csvRow({ response: undefined })
    expect(har.toCsv([noStatus])).toContain('"",')
  })

  it('uses displayName || processName for the client column', () => {
    const withClient = csvRow({ client: { processName: 'chrome.exe', displayName: 'Chrome' } })
    expect(har.toCsv([withClient])).toContain('"Chrome"')
    const procOnly = csvRow({ client: { processName: 'node.exe' } })
    expect(har.toCsv([procOnly])).toContain('"node.exe"')
    const noClient = csvRow()
    expect(har.toCsv([noClient])).toContain('"a.com","","2026-01-02')
  })
})
