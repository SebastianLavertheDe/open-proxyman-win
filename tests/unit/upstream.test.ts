// upstream.ts pure helpers only (no I/O): isHopByHop, externalProxyFor,
// buildUpstreamHeaderObject, writeBackBody, captureDecoder, TimingTracker.
import { describe, it, expect, vi } from 'vitest'
import * as zlib from 'node:zlib'
import { Readable } from 'node:stream'
import {
  isHopByHop,
  externalProxyFor,
  buildUpstreamHeaderObject,
  writeBackBody,
  captureDecoder,
  TimingTracker,
  type UpstreamDeps
} from '../../src/engine/upstream'

const depsWith = (externalProxy: UpstreamDeps['externalProxy']): UpstreamDeps =>
  ({ resolver: {}, rules: {}, externalProxy }) as unknown as UpstreamDeps

const proxyCfg = (extra: Record<string, unknown> = {}) => ({
  enabled: true,
  host: 'corp-proxy',
  port: 3128,
  protocol: 'http' as const,
  ...extra
})

describe('isHopByHop', () => {
  it('classifies all hop-by-hop headers', () => {
    for (const name of [
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
      'proxy-connection'
    ]) {
      expect(isHopByHop(name)).toBe(true)
    }
  })

  it('is case-insensitive', () => {
    expect(isHopByHop('Connection')).toBe(true)
    expect(isHopByHop('TRANSFER-ENCODING')).toBe(true)
  })

  it('does not touch end-to-end headers', () => {
    expect(isHopByHop('host')).toBe(false)
    expect(isHopByHop('content-type')).toBe(false)
    expect(isHopByHop('authorization')).toBe(false)
    expect(isHopByHop('')).toBe(false)
  })
})

describe('externalProxyFor', () => {
  it('returns null when disabled or not configured', () => {
    expect(externalProxyFor(depsWith(proxyCfg({ enabled: false })), 'example.com', 443)).toBeNull()
    expect(externalProxyFor(depsWith(undefined), 'example.com', 443)).toBeNull()
    expect(externalProxyFor(depsWith(null), 'example.com', 443)).toBeNull()
  })

  it('returns the config for any host when no lists are set', () => {
    const cfg = proxyCfg()
    const got = externalProxyFor(depsWith(cfg), 'example.com', 443)
    expect(got).toBe(cfg)
    expect(got!.host).toBe('corp-proxy')
    expect(got!.port).toBe(3128)
  })

  it('bypassList wildcards win over proxying (host:port and bare-host patterns)', () => {
    const cfg = proxyCfg({ bypassList: ['*.internal.corp'] })
    expect(externalProxyFor(depsWith(cfg), 'api.internal.corp', 443)).toBeNull()
    // FIXED: aligned with rules.matchHost — '*.base' now covers the bare base
    // domain too (it used to match subdomains only)
    expect(externalProxyFor(depsWith(cfg), 'internal.corp', 443)).toBeNull()
    expect(externalProxyFor(depsWith(cfg), 'example.com', 443)).toBe(cfg)
  })

  it('bypassList matches host:port literal patterns', () => {
    const cfg = proxyCfg({ bypassList: ['example.com:8443'] })
    expect(externalProxyFor(depsWith(cfg), 'example.com', 8443)).toBeNull()
    expect(externalProxyFor(depsWith(cfg), 'example.com', 443)).toBe(cfg)
  })

  it('a non-empty includeList gates everything else (empty include = all proxied)', () => {
    const cfg = proxyCfg({ includeList: ['*.corp.example'] })
    expect(externalProxyFor(depsWith(cfg), 'api.corp.example', 80)).toBe(cfg)
    // aligned with rules.matchHost: the bare base domain is included too
    expect(externalProxyFor(depsWith(cfg), 'corp.example', 80)).toBe(cfg)
    expect(externalProxyFor(depsWith(cfg), 'api.other.example', 80)).toBeNull()
    const emptyInclude = proxyCfg({ includeList: [] })
    expect(externalProxyFor(depsWith(emptyInclude), 'anything.io', 443)).toBe(emptyInclude)
  })

  it('bypass wins over include when both match', () => {
    const cfg = proxyCfg({ bypassList: ['a.com'], includeList: ['a.com'] })
    expect(externalProxyFor(depsWith(cfg), 'a.com', 80)).toBeNull()
  })

  it('alwaysBypassLocalhost=true lets localhost targets through directly', () => {
    const cfg = proxyCfg({ alwaysBypassLocalhost: true })
    expect(externalProxyFor(depsWith(cfg), 'localhost', 80)).toBeNull()
    expect(externalProxyFor(depsWith(cfg), '127.0.0.1', 8080)).toBeNull()
    expect(externalProxyFor(depsWith(cfg), '::1', 8080)).toBeNull()
    expect(externalProxyFor(depsWith(cfg), 'example.com', 80)).toBe(cfg)
  })

  it('localhost is proxied unless alwaysBypassLocalhost is explicitly true', () => {
    const cfg = proxyCfg({ alwaysBypassLocalhost: undefined })
    expect(externalProxyFor(depsWith(cfg), 'localhost', 80)).toBe(cfg)
    const cfgOff = proxyCfg({ alwaysBypassLocalhost: false })
    expect(externalProxyFor(depsWith(cfgOff), '127.0.0.1', 80)).toBe(cfgOff)
  })

  it('matching is case-insensitive and supports ? wildcards', () => {
    const cfg = proxyCfg({ bypassList: ['*.EXAMPLE.com'] })
    expect(externalProxyFor(depsWith(cfg), 'api.example.com', 443)).toBeNull()
    const q = proxyCfg({ bypassList: ['a?c.com'] })
    expect(externalProxyFor(depsWith(q), 'abc.com', 80)).toBeNull()
    expect(externalProxyFor(depsWith(q), 'abbc.com', 80)).toBe(q)
  })
})

describe('buildUpstreamHeaderObject', () => {
  const base = (overrides: Partial<Parameters<typeof buildUpstreamHeaderObject>[0]> = {}) => ({
    method: 'POST',
    path: '/p',
    host: 'example.com',
    port: 80,
    scheme: 'http' as const,
    headers: [] as { name: string; value: string }[],
    body: Buffer.alloc(0),
    ...overrides
  })

  it('drops Host/hop-by-hop/content-length from the client headers', () => {
    const out = buildUpstreamHeaderObject(
      base({
        headers: [
          { name: 'Host', value: 'evil.com' },
          { name: 'Connection', value: 'close' },
          { name: 'Content-Length', value: '999' },
          { name: 'X-Keep', value: 'yes' }
        ]
      })
    )
    // empty buffer body -> no Content-Length header at all
    expect(Object.keys(out)).toEqual(['X-Keep', 'Host'])
    expect(out['Host']).toBe('example.com')
    expect(out['X-Keep']).toBe('yes')
  })

  it('omits Content-Length entirely for an empty Buffer body', () => {
    const out = buildUpstreamHeaderObject(base({ body: Buffer.alloc(0) }))
    expect(out).toEqual({ Host: 'example.com' })
  })

  it('sets Content-Length from a non-empty Buffer body', () => {
    const out = buildUpstreamHeaderObject(base({ body: Buffer.from('hello', 'utf8') }))
    expect(out['Content-Length']).toBe('5')
  })

  it('Host carries a non-default port; default ports are omitted', () => {
    expect(buildUpstreamHeaderObject(base({ scheme: 'https', port: 443 }))['Host']).toBe('example.com')
    expect(buildUpstreamHeaderObject(base({ scheme: 'https', port: 8443 }))['Host']).toBe('example.com:8443')
    expect(buildUpstreamHeaderObject(base({ scheme: 'http', port: 8080 }))['Host']).toBe('example.com:8080')
  })

  it('repeated headers collapse into arrays', () => {
    const out = buildUpstreamHeaderObject(
      base({ headers: [{ name: 'Set-Cookie', value: 'a=1' }, { name: 'Set-Cookie', value: 'b=2' }, { name: 'Accept', value: '*/*' }] })
    )
    expect(out['Accept']).toBe('*/*')
    expect(out['Set-Cookie']).toEqual(['a=1', 'b=2'])
  })

  it('stream bodies use the declared contentLength; absent declaration -> no header (chunked fallback)', () => {
    const stream = Readable.from(['x'])
    const withLen = buildUpstreamHeaderObject(base({ body: stream, contentLength: 42 }))
    expect(withLen['Content-Length']).toBe('42')
    const noLen = buildUpstreamHeaderObject(base({ body: Readable.from(['x']) }))
    expect(noLen['Content-Length']).toBeUndefined()
  })
})

describe('writeBackBody', () => {
  const rawGzip = zlib.gzipSync(Buffer.from('original body', 'utf8'))
  const decoded = zlib.gunzipSync(rawGzip)

  it('passes raw wire bytes through untouched when the body was not modified', () => {
    const out = writeBackBody(rawGzip, decoded, decoded, 'gzip')
    expect(out.passthrough).toBe(true)
    expect(out.body).toBe(rawGzip)
    expect(out.contentEncoding).toBe('gzip')
  })

  it('falls back to the final body when the raw body is empty', () => {
    const final = Buffer.from('x', 'utf8')
    const out = writeBackBody(Buffer.alloc(0), final, final, '')
    expect(out.passthrough).toBe(true)
    expect(out.body.equals(final)).toBe(true)
  })

  it('re-compresses modified bodies with gzip', () => {
    const modified = Buffer.from('edited body', 'utf8')
    const out = writeBackBody(rawGzip, decoded, modified, 'gzip')
    expect(out.passthrough).toBe(false)
    expect(out.contentEncoding).toBe('gzip')
    expect(zlib.gunzipSync(out.body).equals(modified)).toBe(true)
  })

  it('re-compresses modified bodies with brotli', () => {
    const modified = Buffer.from('edited br', 'utf8')
    const out = writeBackBody(Buffer.from('raw', 'utf8'), Buffer.from('raw', 'utf8'), modified, 'br')
    expect(zlib.brotliDecompressSync(out.body).equals(modified)).toBe(true)
    expect(out.contentEncoding).toBe('br')
  })

  it('re-compresses modified bodies with deflate', () => {
    const modified = Buffer.from('edited deflate', 'utf8')
    const out = writeBackBody(Buffer.from('raw', 'utf8'), Buffer.from('raw', 'utf8'), modified, 'deflate')
    expect(zlib.inflateSync(out.body).equals(modified)).toBe(true)
  })

  it('re-compresses modified bodies with zstd when the runtime supports it', () => {
    const z = zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer; zstdDecompressSync?: (b: Buffer) => Buffer }
    if (!z.zstdCompressSync) return
    const modified = Buffer.from('edited zstd', 'utf8')
    const out = writeBackBody(Buffer.from('raw', 'utf8'), Buffer.from('raw', 'utf8'), modified, 'zstd')
    expect(out.contentEncoding).toBe('zstd')
    expect(z.zstdDecompressSync!(out.body).equals(modified)).toBe(true)
  })

  it('sends modified bodies as identity (dropping the encoding header) for unknown encodings', () => {
    const modified = Buffer.from('edited', 'utf8')
    const out = writeBackBody(Buffer.from('raw', 'utf8'), Buffer.from('raw', 'utf8'), modified, 'compress')
    expect(out.passthrough).toBe(false)
    expect(out.contentEncoding).toBe('')
    expect(out.body.equals(modified)).toBe(true)
  })

  it('re-compresses with the FIRST matching keyword even for multi-keyword encodings (documented)', () => {
    const modified = Buffer.from('edited', 'utf8')
    // 'gzip, br' hits the brotli branch by substring; brotli compression of the
    // modified body SUCCEEDS, so the client gets a brotli body with the original
    // (mixed) content-encoding header — a header/body mismatch on the wire.
    const out = writeBackBody(Buffer.from('raw', 'utf8'), Buffer.from('raw', 'utf8'), modified, 'gzip, br')
    expect(out.passthrough).toBe(false)
    expect(out.contentEncoding).toBe('gzip, br')
    expect(zlib.brotliDecompressSync(out.body).equals(modified)).toBe(true)
  })
})

describe('captureDecoder', () => {
  it('returns null for identity/empty and unknown encodings', () => {
    expect(captureDecoder('')).toBeNull()
    expect(captureDecoder('identity')).toBeNull()
    expect(captureDecoder('IDENTITY')).toBeNull()
    expect(captureDecoder('compress')).toBeNull()
  })

  it('returns zlib transform streams for gzip/deflate/br', () => {
    expect(captureDecoder('gzip')).toBeInstanceOf(zlib.Gunzip)
    expect(captureDecoder('x-gzip')).toBeInstanceOf(zlib.Gunzip)
    expect(captureDecoder('deflate')).toBeInstanceOf(zlib.Inflate)
    expect(captureDecoder('br')).toBeInstanceOf(zlib.BrotliDecompress)
  })

  it('returns a zstd stream when the runtime provides one', () => {
    const z = zlib as unknown as { createZstdDecompress?: () => unknown }
    const got = captureDecoder('zstd')
    if (!z.createZstdDecompress) expect(got).toBeNull()
    else expect(got).not.toBeNull()
  })

  it('actually decompresses streamed gzip bytes end-to-end', async () => {
    const dec = captureDecoder('gzip')!
    const chunks: Buffer[] = []
    dec.on('data', (d: Buffer) => chunks.push(d))
    const done = new Promise<void>((resolve) => dec.on('end', resolve))
    dec.write(zlib.gzipSync(Buffer.from('stream me', 'utf8')))
    dec.end()
    await done
    expect(Buffer.concat(chunks).toString('utf8')).toBe('stream me')
  })
})

describe('TimingTracker', () => {
  it('starts with an empty snapshot', () => {
    expect(new TimingTracker().snapshot()).toEqual([])
  })

  it('mark() closes nothing retroactively: the FIRST mark is always duration 0 (current behavior)', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      const t = new TimingTracker()
      t.mark('DNS')
      expect(t.snapshot()).toEqual([{ label: 'DNS', start: 0, duration: 0 }])
      vi.setSystemTime(1075)
      t.mark('Connect')
      // 'DNS' keeps duration 0; the elapsed 75ms is recorded under 'Connect'
      expect(t.snapshot()).toEqual([
        { label: 'DNS', start: 0, duration: 0 },
        { label: 'Connect', start: 0, duration: 75 }
      ])
      vi.setSystemTime(1100)
      t.mark('TLS Handshake')
      expect(t.snapshot()[2]).toEqual({ label: 'TLS Handshake', start: 75, duration: 25 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('adopt() appends another tracker phases after the end of ours (offset applied)', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const a = new TimingTracker()
      a.mark('DNS')
      vi.setSystemTime(50)
      a.mark('Connect')
      const b = new TimingTracker()
      b.mark('Time To First Byte')
      vi.setSystemTime(90)
      b.mark('Content Download')
      a.adopt(b)
      const snap = a.snapshot()
      expect(snap).toHaveLength(4)
      // b's first mark is duration 0 (same first-mark rule); the 40ms elapsed lands on 'Content Download'
      expect(snap[2]).toEqual({ label: 'Time To First Byte', start: 50, duration: 0 })
      expect(snap[3]).toEqual({ label: 'Content Download', start: 50, duration: 40 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('adopt() onto an empty tracker uses base 0', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const b = new TimingTracker()
      vi.setSystemTime(30)
      b.mark('X')
      const a = new TimingTracker()
      a.adopt(b)
      expect(a.snapshot()).toEqual([{ label: 'X', start: 0, duration: 30 }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('snapshot() returns copies; mutating them does not affect the tracker', () => {
    const t = new TimingTracker()
    t.mark('A')
    const snap = t.snapshot()
    snap[0].label = 'MUTATED'
    expect(t.snapshot()[0].label).toBe('A')
  })
})

describe('openCaptureBranch (async decoder flush)', () => {
  it('end() resolves only after ALL decoded bytes reached capture (gzip, chunked feed)', async () => {
    const { openCaptureBranch } = await import('../../src/engine/upstream')
    const payload = Buffer.alloc(300000, 0x78) // 300 KB
    const gz = zlib.gzipSync(payload)
    const captured: Buffer[] = []
    const branch = openCaptureBranch('gzip', (c) => captured.push(c), () => undefined)
    // feed in irregular chunks like a streaming response, then end()
    const CHUNK = 70000
    for (let off = 0; off < gz.length; off += CHUNK) {
      branch.write(gz.subarray(off, Math.min(off + CHUNK, gz.length)))
    }
    await branch.end()
    // committing capture right after end() must already see the FULL body
    const total = Buffer.concat(captured)
    expect(total.equals(payload)).toBe(true)
  })

  it('identity branch captures chunks synchronously and end() resolves immediately', async () => {
    const { openCaptureBranch } = await import('../../src/engine/upstream')
    const captured: Buffer[] = []
    const branch = openCaptureBranch('', (c) => captured.push(c), () => undefined)
    branch.write(Buffer.from('hello', 'utf8'))
    await branch.end()
    expect(Buffer.concat(captured).toString('utf8')).toBe('hello')
  })

  it('a decoder that fails mid-stream falls back to raw bytes', async () => {
    const { openCaptureBranch } = await import('../../src/engine/upstream')
    const captured: Buffer[] = []
    let noted = false
    const branch = openCaptureBranch('gzip', (c) => captured.push(c), () => {
      noted = true
    })
    // the bad chunk is consumed by the (failing) decoder; everything after
    // the fallback note lands in capture as raw bytes
    branch.write(Buffer.from('this is not gzip at all', 'utf8'))
    await new Promise((r) => setTimeout(r, 20)) // decoder error is async
    expect(noted).toBe(true)
    branch.write(Buffer.from('subsequent raw bytes', 'utf8'))
    await branch.end()
    expect(Buffer.concat(captured).toString('utf8')).toContain('subsequent raw bytes')
  })
})
