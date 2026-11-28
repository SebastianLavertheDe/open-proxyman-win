// Response body decoding (content-encoding -> plain bytes).
import * as zlib from 'node:zlib'
import { Readable, type Transform } from 'node:stream'

const MAX_DECODED_BYTES = 32 * 1024 * 1024

/**
 * Decode ONE encoding layer. Returns null for unknown layers (the caller
 * keeps the bytes as-is); a layer whose stream fails to decompress returns
 * its input unchanged (silent fallback, same as the single-encoding path).
 */
function decodeLayer(name: string, raw: Buffer): Buffer | null {
  try {
    const options = { maxOutputLength: MAX_DECODED_BYTES }
    if (name === 'br') return zlib.brotliDecompressSync(raw, options)
    if (name === 'gzip' || name === 'x-gzip') return zlib.gunzipSync(raw, options)
    if (name === 'deflate') {
      // Try zlib, fall back to raw deflate
      try {
        return zlib.inflateSync(raw, options)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw error
        return zlib.inflateRawSync(raw, options)
      }
    }
    if (name === 'zstd') return zlib.zstdDecompressSync(raw, options)
    if (name === '' || name === 'identity') return raw
    return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new Error('Decoded body exceeds 32 MiB; narrow the response before modifying it')
    return raw
  }
}

/** Async, output-bounded decoding. Search stops at its prefix without inflating
 * the rest. Full-body tools fail explicitly rather than modifying a prefix. */
export async function decodeBodyAsync(contentEncoding: string | string[] | undefined, raw: Buffer, maxBytes = MAX_DECODED_BYTES, prefixOnly = false): Promise<Buffer> {
  const names = (Array.isArray(contentEncoding) ? contentEncoding.join(',') : contentEncoding ?? '')
    .toLowerCase().split(',').map((name) => name.trim().split(';')[0]).reverse()
  const transforms: Transform[] = []
  const source = Readable.from([raw])
  let tail: Readable = source
  for (const name of names) {
    let decoder: Transform
    if (name === '' || name === 'identity') continue
    if (name === 'gzip' || name === 'x-gzip') decoder = zlib.createGunzip()
    else if (name === 'br') decoder = zlib.createBrotliDecompress()
    else if (name === 'deflate') decoder = zlib.createInflate()
    else if (name === 'zstd' && zlib.createZstdDecompress) decoder = zlib.createZstdDecompress()
    else break
    // Fail the entire chain when an intermediate encoding is malformed.
    decoder.on('error', (err) => tail.destroy(err))
    tail = tail.pipe(decoder)
    transforms.push(decoder)
  }
  if (!transforms.length) {
    source.destroy()
    if (raw.length > maxBytes && !prefixOnly) throw new Error('Decoded body exceeds 32 MiB')
    return raw.subarray(0, maxBytes)
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const value of tail) {
      const chunk = value as Buffer
      const accepted = Math.min(chunk.length, maxBytes - size)
      if (accepted) chunks.push(Buffer.from(chunk.subarray(0, accepted)))
      size += accepted
      if (!prefixOnly && chunk.length > accepted) throw new Error('Decoded body exceeds 32 MiB')
      if (prefixOnly && size === maxBytes) break
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    if ((error as Error).message.includes('exceeds')) throw error
    // Raw deflate is common despite Content-Encoding: deflate.
    if (names.length === 1 && names[0] === 'deflate') {
      const decoder = zlib.createInflateRaw()
      const output: Buffer[] = []
      let count = 0
      try {
        const stream = Readable.from([raw]).pipe(decoder)
        for await (const value of stream) {
          const chunk = value as Buffer
          const take = Math.min(chunk.length, maxBytes - count)
          output.push(Buffer.from(chunk.subarray(0, take)))
          count += take
          if (chunk.length > take && !prefixOnly) throw new Error('Decoded body exceeds 32 MiB')
          if (prefixOnly && count === maxBytes) break
        }
        return Buffer.concat(output, count)
      } catch (fallbackError) {
        if ((fallbackError as Error).message.includes('exceeds')) throw fallbackError
        if (!prefixOnly && raw.length > maxBytes) throw new Error('Decoded body exceeds 32 MiB')
        return raw.subarray(0, maxBytes)
      } finally { decoder.destroy() }
    }
    if (!prefixOnly && raw.length > maxBytes) throw new Error('Decoded body exceeds 32 MiB')
    return chunks.length && prefixOnly ? Buffer.concat(chunks, size) : raw.subarray(0, maxBytes)
  } finally {
    source.destroy()
    for (const decoder of transforms) decoder.destroy()
  }
}

/**
 * Decode every layer of a content-encoding value. Encodings are listed in
 * application order ("gzip, br" = the body was gzipped first, then
 * brotli-compressed), so layers are peeled right-to-left per RFC 9110.
 * Unknown layers and failed decompression keep the bytes decoded so far.
 */
export function decodeBody(contentEncoding: string | string[] | undefined, raw: Buffer): Buffer {
  const enc = (Array.isArray(contentEncoding) ? contentEncoding.join(',') : contentEncoding ?? '').toLowerCase()
  if (!enc || enc === 'identity') return raw
  // strip any ;q= style params and whitespace, then walk the layers from the
  // outermost (last listed) back to the innermost
  const layers = enc
    .split(',')
    .map((s) => s.trim().split(';')[0].trim())
    .reverse()
  let buf = raw
  for (const name of layers) {
    const out = decodeLayer(name, buf)
    if (out === null) break // unknown layer: keep the bytes as they are
    buf = out
  }
  return buf
}
