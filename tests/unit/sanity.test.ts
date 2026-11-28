// Sanity smoke test: proves the vitest -> esbuild -> TS source import pipeline
// works (imports src/engine/decode.ts directly, no prebuilt output needed).
import { describe, it, expect } from 'vitest'
import * as zlib from 'node:zlib'
import { decodeBody } from '../../src/engine/decode'

describe('decode.ts (sanity pipeline check)', () => {
  it('round-trips gzip: encode with zlib, decode via decodeBody', () => {
    const original = Buffer.from('hello open-proxyman-win: gzip round trip', 'utf8')
    const gzipped = zlib.gzipSync(original)

    // sanity: gzip output differs from the original
    expect(gzipped.equals(original)).toBe(false)

    const decoded = decodeBody('gzip', gzipped)
    expect(decoded.equals(original)).toBe(true)
    expect(decoded.toString('utf8')).toBe(original.toString('utf8'))
  })

  it('passes identity/undefined encoding through unchanged', () => {
    const buf = Buffer.from('plain bytes', 'utf8')
    expect(decodeBody('identity', buf).equals(buf)).toBe(true)
    expect(decodeBody(undefined, buf).equals(buf)).toBe(true)
  })
})
