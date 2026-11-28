// decodeBody: content-encoding handling. Multi-layer encodings are peeled
// right-to-left per RFC 9110 (list order = application order); unknown layers
// and failed decompression fall back to the current bytes silently.
import { describe, it, expect } from 'vitest'
import * as zlib from 'node:zlib'
import { decodeBody, decodeBodyAsync } from '../../src/engine/decode'

describe('bounded asynchronous decoding', () => {
  it('searches a prefix without expanding the rest of a compressed body', async () => {
    const compressed = zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024, 65))
    let yielded = false
    setImmediate(() => { yielded = true })
    const result = await decodeBodyAsync('gzip', compressed, 64 * 1024, true)
    expect(result).toEqual(Buffer.alloc(64 * 1024, 65))
    expect(yielded).toBe(true)
    await expect(decodeBodyAsync('gzip', compressed, 64 * 1024)).rejects.toThrow('exceeds')
  })
  it('preserves stacked and raw-deflate decoding', async () => {
    const raw = Buffer.from('bounded decoding')
    expect(await decodeBodyAsync('gzip, br', zlib.brotliCompressSync(zlib.gzipSync(raw)))).toEqual(raw)
    expect(await decodeBodyAsync('deflate', zlib.deflateRawSync(raw))).toEqual(raw)
  })
})

const plain = Buffer.from('open-proxyman decode fixture — café ☕', 'utf8')

describe('decodeBody: single encodings', () => {
  it('decodes deflate (zlib-wrapped stream)', () => {
    const decoded = decodeBody('deflate', zlib.deflateSync(plain))
    expect(decoded.equals(plain)).toBe(true)
  })

  it('falls back to raw deflate when inflateSync fails', () => {
    const raw = zlib.deflateRawSync(plain)
    const decoded = decodeBody('deflate', raw)
    expect(decoded.equals(plain)).toBe(true)
  })

  it('decodes brotli (br) case-insensitively', () => {
    const compressed = zlib.brotliCompressSync(plain)
    expect(decodeBody('br', compressed).equals(plain)).toBe(true)
    expect(decodeBody('BR', compressed).equals(plain)).toBe(true)
  })

  it('decodes x-gzip as gzip', () => {
    const gz = zlib.gzipSync(plain)
    expect(decodeBody('x-gzip', gz).equals(plain)).toBe(true)
  })

  it('accepts header arrays (joined then matched)', () => {
    const gz = zlib.gzipSync(plain)
    expect(decodeBody(['gzip'], gz).equals(plain)).toBe(true)
    expect(decodeBody(['GZIP'], gz).equals(plain)).toBe(true)
  })

  it('accepts uppercase header value', () => {
    const gz = zlib.gzipSync(plain)
    expect(decodeBody('GZIP', gz).equals(plain)).toBe(true)
  })
})

describe('decodeBody: zstd (requires Node with zstd support)', () => {
  const hasZstd = typeof (zlib as unknown as { zstdCompressSync?: unknown }).zstdCompressSync === 'function'
  it.skipIf(!hasZstd)('decodes zstd', () => {
    const compressed = (zlib as unknown as { zstdCompressSync: (b: Buffer) => Buffer }).zstdCompressSync(plain)
    const decoded = decodeBody('zstd', compressed)
    expect(decoded.equals(plain)).toBe(true)
  })
})

describe('decodeBody: passthrough paths', () => {
  it('passes identity and empty/undefined encodings through as the SAME buffer object', () => {
    expect(decodeBody('identity', plain)).toBe(plain)
    expect(decodeBody('', plain)).toBe(plain)
    expect(decodeBody(undefined, plain)).toBe(plain)
    expect(decodeBody([], plain)).toBe(plain) // [].join(',') === ''
  })

  it('passes unknown encodings through unchanged (same reference)', () => {
    expect(decodeBody('compress', plain)).toBe(plain)
  })
})

describe('decodeBody: error paths (documented current behavior)', () => {
  it('returns the raw bytes when gzip decompression fails (silent fallback, no throw)', () => {
    const bad = Buffer.from('this is definitely not gzip', 'utf8')
    const out = decodeBody('gzip', bad)
    expect(out.equals(bad)).toBe(true)
    expect(out).toBe(bad) // caught and returned as-is
  })

  it('returns raw bytes when brotli decompression fails', () => {
    const bad = Buffer.from('not brotli at all', 'utf8')
    expect(decodeBody('br', bad).equals(bad)).toBe(true)
  })

  it('returns raw bytes when neither zlib nor raw-deflate inflate succeeds', () => {
    const bad = Buffer.from(Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]))
    expect(decodeBody('deflate', bad).equals(bad)).toBe(true)
  })
})

describe('decodeBody: multi-encoding combinations (fixed: right-to-left, all layers)', () => {
  // FIXED: encodings are listed in application order, so every layer is now
  // peeled right-to-left ("gzip, br" = brotli outer, gzip inner). The old
  // implementation substring-matched the first known keyword and decoded only
  // ONE layer, returning a still-encoded intermediate.
  it('"gzip, br" decodes BOTH layers back to the plaintext', () => {
    const innerGzip = zlib.gzipSync(plain)
    const wire = zlib.brotliCompressSync(innerGzip) // wire = br(gzip(data))
    const out = decodeBody('gzip, br', wire)
    expect(out.equals(plain)).toBe(true)
    expect(out.equals(wire)).toBe(false)
  })

  it('"gzip, gzip" decodes both stacked layers', () => {
    const inner = zlib.gzipSync(plain)
    const outer = zlib.gzipSync(inner)
    expect(decodeBody('gzip, gzip', outer).equals(plain)).toBe(true)
  })

  it('header arrays join into one list and still decode right-to-left', () => {
    const innerGzip = zlib.gzipSync(plain)
    const wire = zlib.brotliCompressSync(innerGzip)
    expect(decodeBody(['gzip', 'br'], wire).equals(plain)).toBe(true)
  })

  it('empty layers (trailing comma) are skipped', () => {
    const gz = zlib.gzipSync(plain)
    expect(decodeBody('gzip,', gz).equals(plain)).toBe(true)
  })

  it('unknown layers keep the current bytes (tolerant passthrough, same reference)', () => {
    const buf = Buffer.from('opaque bytes', 'utf8')
    expect(decodeBody('vendor-x, vendor-y', buf)).toBe(buf)
  })

  it('a failing outer layer keeps the raw wire bytes (silent fallback)', () => {
    const inner = zlib.gzipSync(plain)
    const wire = zlib.brotliCompressSync(inner)
    const garbage = Buffer.concat([Buffer.from([0x00, 0x01]), wire])
    expect(decodeBody('gzip, br', garbage).equals(garbage)).toBe(true)
  })
})
