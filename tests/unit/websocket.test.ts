// websocket.ts frame-level pure functions: encodeFrame / tryParseFrame /
// unmask + the exported FrameTap reassembler (no sockets involved), plus the
// WsInterceptor hook-mode serialization contract (socket pairs).
import { describe, it, expect } from 'vitest'
import { Duplex } from 'node:stream'
import * as zlib from 'node:zlib'
import { encodeFrame, tryParseFrame, unmask, FrameTap, WsInterceptor, parsePerMessageDeflate } from '../../src/engine/websocket'
import { CaptureStore } from '../../src/engine/capture'

describe('bounded fragmented capture', () => {
  it('drops oversized capture, resumes at the next message and keeps raw forwarding intact', () => {
    const captured: string[] = []
    const tap = new FrameTap((payload) => captured.push(payload.toString()))
    const first = encodeFrame(2, Buffer.alloc(4096), false)
    first[0] &= 0x7f
    const continuation = encodeFrame(0, Buffer.alloc(4096), false)
    continuation[0] &= 0x7f
    tap.push(first)
    for (let i = 0; i < 4095; i++) tap.push(continuation)
    expect((tap as unknown as { fragments: Buffer[] }).fragments.reduce((n, b) => n + b.length, 0)).toBeLessThanOrEqual(256 * 1024)
    tap.push(encodeFrame(0, Buffer.alloc(0), false))
    tap.push(encodeFrame(1, Buffer.from('next'), false))
    expect(captured).toEqual(['next'])
    tap.dispose()
  })
  it('skips an oversized single frame across chunks without losing the next header', () => {
    const captured: string[] = []
    const tap = new FrameTap((payload) => captured.push(payload.toString()))
    const huge = encodeFrame(2, Buffer.alloc(1024 * 1024), false)
    for (let i = 0; i < huge.length; i += 8192) tap.push(huge.subarray(i, i + 8192))
    tap.push(encodeFrame(1, Buffer.from('next'), false))
    expect(captured).toEqual(['next'])
    tap.dispose()
  })
})

/**
 * Half-duplex test socket matching the interceptor contract:
 * - the test injects wire bytes with inject() -> interceptor 'data' handler
 * - interceptor emissions are recorded by write() (no echo back into 'data',
 *   a real peer socket consumes them instead of looping them around)
 */
const makeSide = () => {
  const written: Buffer[] = []
  const side = new Duplex({
    read() {},
    write(chunk: Buffer, _enc: string, cb: () => void) {
      written.push(Buffer.from(chunk))
      cb()
    }
  })
  side.on('error', () => undefined)
  return {
    side,
    written,
    inject(buf: Buffer): void {
      side.push(buf)
    }
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('WebSocket regression timed out')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

const pmdPayload = (text: string): Buffer =>
  zlib.deflateRawSync(Buffer.from(text), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).subarray(0, -4)

describe('WebSocket negotiated compression and capture boundaries', () => {
  it('retains per-direction context and window parameters from response headers', () => {
    expect(parsePerMessageDeflate([
      { name: 'Sec-WebSocket-Extensions', value: 'other-extension, permessage-deflate; server_no_context_takeover; client_no_context_takeover; server_max_window_bits="10"; client_max_window_bits=12' }
    ])).toEqual({ serverNoContextTakeover: true, clientNoContextTakeover: true, serverMaxWindowBits: 10, clientMaxWindowBits: 12 })
    expect(parsePerMessageDeflate([{ name: 'other', value: 'permessage-deflate' }])).toBeUndefined()
  })

  it.each(['send', 'receive'] as const)('resets the negotiated %s compression context after each rewritten message', async (direction) => {
    const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
    const t = capture.createTransaction({ scheme: 'ws', request: { method: 'GET', path: '/', scheme: 'ws', host: 'fixture.invalid', httpVersion: '1.1', headers: [], bodySize: 0 } })
    const client = makeSide(), upstream = makeSide()
    const source = direction === 'send' ? client : upstream
    const target = direction === 'send' ? upstream : client
    const original = 'abcdefghijklmnopqrstuvwxyz'.repeat(50)
    new WsInterceptor(capture).pipe(client.side, upstream.side, {
      transactionId: t.id,
      deflate: { clientNoContextTakeover: true, serverNoContextTakeover: true, clientMaxWindowBits: 10, serverMaxWindowBits: 10 },
      hooks: async (input) => ({ ran: true, dropped: false, payload: Buffer.concat([input.payload, Buffer.from('!')]), logs: [], errors: [] })
    })
    try {
      source.inject(Buffer.concat([
        encodeFrame(1, pmdPayload(original), direction === 'send', true),
        encodeFrame(1, pmdPayload(original), direction === 'send', true)
      ]))
      await waitUntil(() => target.written.length === 2)
      for (const bytes of target.written) {
        const frame = tryParseFrame(bytes)!
        const payload = frame.masked ? unmask(frame.payload, frame.mask) : frame.payload
        const decoded = zlib.inflateRawSync(Buffer.concat([payload, Buffer.from([0, 0, 255, 255])]), { windowBits: 10, finishFlush: zlib.constants.Z_SYNC_FLUSH })
        expect(decoded.toString()).toBe(original + '!')
        expect(frame.rsv1).toBe(true)
      }
    } finally { client.side.destroy(); upstream.side.destroy() }
  })

  it('captures coalesced compressed messages separately and keeps identity messages in order', async () => {
    const messages: string[] = []
    const tap = new FrameTap((payload) => messages.push(payload.toString()), true)
    try {
      tap.push(Buffer.concat([
        encodeFrame(1, pmdPayload('first'), false, true),
        encodeFrame(1, Buffer.from('identity'), false),
        encodeFrame(1, pmdPayload('second'), false, true)
      ]))
      await waitUntil(() => messages.length === 3)
      expect(messages).toEqual(['first', 'identity', 'second'])
    } finally { tap.dispose() }
  })

  it('closes a rewrite pipe on invalid compressed input without hanging the processing queue', async () => {
    const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
    const client = makeSide(), upstream = makeSide()
    new WsInterceptor(capture).pipe(client.side, upstream.side, {
      transactionId: 'invalid', deflate: true,
      hooks: async (input) => ({ ran: false, dropped: false, payload: input.payload, logs: [], errors: [] })
    })
    client.inject(encodeFrame(1, Buffer.from([255, 255, 255]), true, true))
    await waitUntil(() => client.side.destroyed && upstream.side.destroyed)
  })
})


const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n, 0)
  return b
}

/** Wire bytes for an UNMASKED frame (header built by hand). */
function rawFrame(firstByte: number, secondByte: number, extLen?: Buffer, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from([firstByte, secondByte]), ...(extLen ? [extLen] : []), payload])
}

describe('encodeFrame', () => {
  it('encodes a small unmasked text frame: [0x81, len, ...payload]', () => {
    const buf = encodeFrame(0x1, Buffer.from('Hi', 'ascii'), false)
    expect(buf).toEqual(Buffer.from([0x81, 0x02, 0x48, 0x69]))
  })

  it('sets FIN and preserves the opcode (masked off to 4 bits)', () => {
    expect(encodeFrame(0x2, Buffer.alloc(1), false)[0]).toBe(0x82)
    expect(encodeFrame(0x9, Buffer.alloc(1), false)[0]).toBe(0x89)
    expect(encodeFrame(0x8, Buffer.alloc(0), false)).toEqual(Buffer.from([0x88, 0x00]))
  })

  it('uses the 16-bit extended length form for 126..65535 byte payloads', () => {
    const payload = Buffer.alloc(300, 0x5a)
    const buf = encodeFrame(0x2, payload, false)
    expect(buf.length).toBe(4 + 300)
    expect(buf[1]).toBe(126)
    expect(buf.readUInt16BE(2)).toBe(300)
    expect(buf.subarray(4).equals(payload)).toBe(true)
    // boundary: 65535 still 16-bit
    const big16 = encodeFrame(0x2, Buffer.alloc(65535), false)
    expect(big16.length).toBe(4 + 65535)
    expect(big16[1]).toBe(126)
    expect(big16.readUInt16BE(2)).toBe(65535)
  })

  it('uses the 64-bit extended length form for 65536+ byte payloads', () => {
    const payload = Buffer.alloc(65536, 0x01)
    const buf = encodeFrame(0x2, payload, false)
    expect(buf.length).toBe(10 + 65536)
    expect(buf[1]).toBe(127)
    expect(buf.readBigUInt64BE(2)).toBe(65536n)
    // a 64-bit-length frame parses back cleanly
    const parsed = tryParseFrame(buf)
    expect(parsed!.payload.length).toBe(65536)
  })

  it('masked frames append a 4-byte key and XOR the payload; key+plaintext are recoverable', () => {
    const payload = Buffer.from('secret payload', 'ascii')
    const buf = encodeFrame(0x1, payload, true)
    expect(buf.length).toBe(2 + 4 + payload.length)
    expect(buf[1] & 0x80).toBe(0x80) // mask bit set
    expect(buf[1] & 0x7f).toBe(payload.length)
    const key = buf.subarray(2, 6)
    const masked = buf.subarray(6)
    // the mask is XOR-symmetric: XOR again with the wire key restores plaintext
    const restored = Buffer.alloc(payload.length)
    for (let i = 0; i < payload.length; i++) restored[i] = masked[i] ^ key[i & 3]
    expect(restored.equals(payload)).toBe(true)
    expect(masked.equals(payload)).toBe(false)
  })

  it('empty payload unmasked is exactly a two-byte header', () => {
    expect(encodeFrame(0x8, Buffer.alloc(0), false)).toEqual(Buffer.from([0x88, 0x00]))
  })
})

describe('tryParseFrame', () => {
  it('returns null for empty or incomplete buffers', () => {
    expect(tryParseFrame(Buffer.alloc(0))).toBeNull()
    expect(tryParseFrame(Buffer.from([0x81]))).toBeNull() // 1 byte: no second header byte
    expect(tryParseFrame(Buffer.from([0x81, 0x05, 0x61]))).toBeNull() // header says 5, 1 present
  })

  it('returns null while a 16-bit length header itself is incomplete', () => {
    expect(tryParseFrame(Buffer.from([0x81, 0x7e, 0x01]))).toBeNull()
  })

  it('parses incrementally: partial chunk null, full chunk parses', () => {
    const full = rawFrame(0x81, 0x02, undefined, Buffer.from('ok', 'ascii'))
    expect(tryParseFrame(full.subarray(0, 3))).toBeNull()
    const frame = tryParseFrame(full)
    expect(frame).not.toBeNull()
    expect(frame!.fin).toBe(true)
    expect(frame!.opcode).toBe(0x1)
    expect(frame!.masked).toBe(false)
    expect(frame!.mask).toBeNull()
    expect(frame!.payload.toString('ascii')).toBe('ok')
    expect(frame!.totalLength).toBe(4)
  })

  it('reports rsv1 and fin=false independently of the opcode', () => {
    const f = tryParseFrame(rawFrame(0x41, 0x00)) // 0x41 = fin 0, rsv1 1, opcode 1
    expect(f!.fin).toBe(false)
    expect(f!.rsv1).toBe(true)
    expect(f!.opcode).toBe(0x1)
  })

  it('reads the 16-bit extended length', () => {
    const payload = Buffer.alloc(300, 0x77)
    const f = tryParseFrame(rawFrame(0x82, 126, u16(300), payload))
    expect(f!.payload.length).toBe(300)
    expect(f!.totalLength).toBe(4 + 300)
    expect(f!.payload[299]).toBe(0x77)
  })

  it('reads the 64-bit extended length as a Number (documented precision path)', () => {
    // len is accumulated as `len*256 + byte` in a JS number; exact up to 2^53.
    // A realistic large frame (70000 bytes) is decoded correctly.
    const payload = Buffer.alloc(70000)
    payload[0] = 0xaa
    payload[69999] = 0xbb
    const len = Buffer.alloc(8)
    len.writeBigUInt64BE(70000n, 0)
    const f = tryParseFrame(rawFrame(0x82, 127, len, payload))
    expect(f!.payload.length).toBe(70000)
    expect(f!.payload[0]).toBe(0xaa)
    expect(f!.payload[69999]).toBe(0xbb)
    expect(f!.totalLength).toBe(10 + 70000)
  })

  it('returns null when a 64-bit declared length exceeds the buffered bytes', () => {
    const len = Buffer.alloc(8)
    len.writeBigUInt64BE(0xffffffffn, 0)
    expect(tryParseFrame(rawFrame(0x82, 127, len, Buffer.alloc(100)))).toBeNull()
  })

  it('masked frames expose the raw masked payload plus the 4-byte mask', () => {
    const payload = Buffer.from('masked!', 'ascii')
    const wire = encodeFrame(0x1, payload, true)
    const f = tryParseFrame(wire)
    expect(f!.masked).toBe(true)
    expect(f!.mask).not.toBeNull()
    expect(f!.mask!.length).toBe(4)
    // payload is still the masked view over the wire buffer, not the plaintext
    expect(f!.payload.equals(payload)).toBe(false)
    expect(unmask(f!.payload, f!.mask).equals(payload)).toBe(true)
    expect(f!.totalLength).toBe(wire.length)
  })

  it('parses only the first frame and reports its exact totalLength', () => {
    const f1 = rawFrame(0x81, 0x01, undefined, Buffer.from('a', 'ascii'))
    const f2 = rawFrame(0x81, 0x01, undefined, Buffer.from('b', 'ascii'))
    const f = tryParseFrame(Buffer.concat([f1, f2]))
    expect(f!.totalLength).toBe(3)
    expect(f!.payload.toString('ascii')).toBe('a')
  })
})

describe('unmask', () => {
  it('XORs each byte with mask[i & 3] and is its own inverse', () => {
    const payload = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60])
    const mask = Buffer.from([0x01, 0x02, 0x03, 0x04])
    const masked = unmask(payload, mask)
    expect(masked).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44, 0x51, 0x62]))
    expect(unmask(masked, mask)).toEqual(payload)
  })

  it('without a mask returns a copy (not the same buffer object)', () => {
    const payload = Buffer.from('abc', 'ascii')
    const out = unmask(payload, null)
    expect(out.equals(payload)).toBe(true)
    expect(out).not.toBe(payload)
  })

  it('empty payload yields an empty buffer', () => {
    expect(unmask(Buffer.alloc(0), Buffer.alloc(4)).length).toBe(0)
  })
})

describe('FrameTap (message reassembly, no permessage-deflate)', () => {
  interface Call {
    payload: Buffer
    opcode: number
    masked: boolean
    inflated?: boolean
  }
  const makeTap = (): { tap: FrameTap; calls: Call[] } => {
    const calls: Call[] = []
    const tap = new FrameTap((payload, opcode, masked, inflated) => {
      calls.push({ payload, opcode, masked, inflated })
    })
    return { tap, calls }
  }

  it('emits a single complete text frame', () => {
    const { tap, calls } = makeTap()
    tap.push(rawFrame(0x81, 0x02, undefined, Buffer.from('Hi', 'ascii')))
    expect(calls).toHaveLength(1)
    expect(calls[0].payload.toString('ascii')).toBe('Hi')
    expect(calls[0].opcode).toBe(0x1)
    expect(calls[0].masked).toBe(false)
  })

  it('unmasks client frames before capture but reports masked=true', () => {
    const { tap, calls } = makeTap()
    tap.push(encodeFrame(0x1, Buffer.from('private', 'ascii'), true))
    expect(calls).toHaveLength(1)
    expect(calls[0].payload.toString('ascii')).toBe('private')
    expect(calls[0].masked).toBe(true)
  })

  it('reassembles fragmented messages: no emission until the FIN continuation arrives', () => {
    const { tap, calls } = makeTap()
    tap.push(rawFrame(0x01, 0x03, undefined, Buffer.from('Hel', 'ascii'))) // FIN=0 text
    expect(calls).toHaveLength(0)
    tap.push(rawFrame(0x80, 0x02, undefined, Buffer.from('lo', 'ascii'))) // FIN=1 cont
    expect(calls).toHaveLength(1)
    expect(calls[0].payload.toString('ascii')).toBe('Hello')
    expect(calls[0].opcode).toBe(0x1)
  })

  it('handles frames split across multiple pushes (byte-level fragmentation)', () => {
    const { tap, calls } = makeTap()
    const wire = rawFrame(0x81, 0x05, undefined, Buffer.from('hello', 'ascii'))
    tap.push(wire.subarray(0, 2)) // header only
    tap.push(wire.subarray(2, 4)) // partial payload
    expect(calls).toHaveLength(0)
    tap.push(wire.subarray(4)) // rest
    expect(calls).toHaveLength(1)
    expect(calls[0].payload.toString('ascii')).toBe('hello')
  })

  it('emits control frames (ping) immediately without fragmentation logic', () => {
    const { tap, calls } = makeTap()
    tap.push(rawFrame(0x89, 0x01, undefined, Buffer.from('p', 'ascii')))
    expect(calls).toHaveLength(1)
    expect(calls[0].opcode).toBe(0x9)
    expect(calls[0].payload.toString('ascii')).toBe('p')
  })

  it('emits multiple frames arriving in one push in order', () => {
    const { tap, calls } = makeTap()
    const wire = Buffer.concat([
      rawFrame(0x81, 0x01, undefined, Buffer.from('a', 'ascii')),
      rawFrame(0x81, 0x01, undefined, Buffer.from('b', 'ascii'))
    ])
    tap.push(wire)
    expect(calls.map((c) => c.payload.toString('ascii'))).toEqual(['a', 'b'])
  })

  it('drops messages larger than the 256KB capture cap (documented behavior)', () => {
    const { tap, calls } = makeTap()
    const oversized = Buffer.alloc(256 * 1024 + 1, 0x41)
    const len = Buffer.alloc(8)
    len.writeBigUInt64BE(BigInt(oversized.length), 0) // 64-bit length form (>65535)
    tap.push(rawFrame(0x82, 127, len, oversized))
    expect(calls).toHaveLength(0)
    // a normal frame right after is still delivered
    tap.push(rawFrame(0x81, 0x01, undefined, Buffer.from('z', 'ascii')))
    expect(calls).toHaveLength(1)
  })
})

describe('WsInterceptor hook mode: serialized message processing (round-9 race fix)', () => {
  const collectFrames = (written: Buffer[]): string[] => {
    const all = Buffer.concat(written)
    const out: string[] = []
    let off = 0
    for (;;) {
      const frame = tryParseFrame(all.subarray(off))
      if (!frame) break
      off += frame.totalLength
      out.push(frame.payload.toString('utf8'))
    }
    return out
  }

  it('a slow async hook on message A does not drop message B (serialized per direction)', async () => {
    const { WsInterceptor } = await import('../../src/engine/websocket')
    const { CaptureStore } = await import('../../src/engine/capture')
    const capture = new CaptureStore({ rowsBatch: () => undefined, removed: () => undefined, reset: () => undefined, breakpoint: () => undefined })
    const interceptor = new WsInterceptor(capture)
    const client = makeSide()
    const upstream = makeSide()
    let hookRuns = 0
    interceptor.pipe(client.side, upstream.side, {
      transactionId: 't-ws-race',
      hooks: async (input) => {
        hookRuns++
        // the first message's hook takes longer than the gap to the second message
        if (hookRuns === 1) await new Promise((r) => setTimeout(r, 80))
        return { ran: false, dropped: false, payload: input.payload, logs: [], errors: [] }
      }
    })
    // A arrives; B arrives 40ms later while A's hook is still awaiting.
    client.inject(encodeFrame(0x1, Buffer.from('A', 'utf8'), false))
    await new Promise((r) => setTimeout(r, 40))
    client.inject(encodeFrame(0x1, Buffer.from('B', 'utf8'), false))
    await new Promise((r) => setTimeout(r, 250))
    expect(collectFrames(upstream.written)).toEqual(['A', 'B'])
  })

  it('emissions preserve order under an async hook with uneven delays', async () => {
    const { WsInterceptor } = await import('../../src/engine/websocket')
    const { CaptureStore } = await import('../../src/engine/capture')
    const capture = new CaptureStore({ rowsBatch: () => undefined, removed: () => undefined, reset: () => undefined, breakpoint: () => undefined })
    const interceptor = new WsInterceptor(capture)
    const client = makeSide()
    const upstream = makeSide()
    interceptor.pipe(client.side, upstream.side, {
      transactionId: 't-ws-order',
      hooks: async (input) => {
        // uneven hook delays must not reorder emissions
        await new Promise((r) => setTimeout(r, input.payload.toString() === 'x' ? 60 : 5))
        return { ran: false, dropped: false, payload: input.payload, logs: [], errors: [] }
      }
    })
    for (const c of ['x', '1', '2', '3']) client.inject(encodeFrame(0x1, Buffer.from(c, 'utf8'), false))
    await new Promise((r) => setTimeout(r, 300))
    expect(collectFrames(upstream.written)).toEqual(['x', '1', '2', '3'])
  })

  it('hook mode forwards untouched single frames with their original wire bytes', async () => {
    const { WsInterceptor } = await import('../../src/engine/websocket')
    const { CaptureStore } = await import('../../src/engine/capture')
    const capture = new CaptureStore({ rowsBatch: () => undefined, removed: () => undefined, reset: () => undefined, breakpoint: () => undefined })
    const interceptor = new WsInterceptor(capture)
    const client = makeSide()
    const upstream = makeSide()
    interceptor.pipe(client.side, upstream.side, {
      transactionId: 't-ws-passthrough',
      hooks: async (input) => ({ ran: false, dropped: false, payload: input.payload, logs: [], errors: [] })
    })
    const wire = encodeFrame(0x1, Buffer.from('keep-mask', 'utf8'), true) // masked client frame
    client.inject(wire)
    await new Promise((r) => setTimeout(r, 60))
    // raw wire bytes pass through unchanged (mask preserved), not re-encoded
    expect(Buffer.concat(upstream.written).equals(wire)).toBe(true)
  })
})

describe('WsInterceptor hook mode with permessage-deflate (round-11)', () => {
  /** PMD payload: streaming raw-deflate with Z_SYNC_FLUSH, strip the 00 00 ff ff
   * tail (deflateRawSync IGNORES the flush option and emits a final block instead). */
  const pmdCompress = async (text: string): Promise<Buffer> => {
    const deflater = zlib.createDeflateRaw()
    const chunks: Buffer[] = []
    deflater.on('data', (d: Buffer) => {
      chunks.push(d)
    })
    // compressed bytes arrive with the flush callback (not the write callback)
    return new Promise((resolve) => {
      deflater.write(Buffer.from(text, 'utf8'), () => {
        deflater.flush(zlib.constants.Z_SYNC_FLUSH, () => {
          deflater.end()
          const full = Buffer.concat(chunks)
          resolve(full.subarray(0, full.length - 4))
        })
      })
    })
  }

  /** Shared test-side inflater: verifies OUR compressed output stays decodable in sequence. */
  const makeInflater = (): { feed(payload: Buffer): Promise<string> } => {
    const inflater = zlib.createInflateRaw()
    return {
      // zlib output arrives asynchronously: resolve on the flush callback
      feed(payload: Buffer): Promise<string> {
        return new Promise((resolve) => {
          const chunks: Buffer[] = []
          const onData = (d: Buffer): void => {
            chunks.push(d)
          }
          inflater.on('data', onData)
          inflater.write(Buffer.concat([payload, Buffer.from([0x00, 0x00, 0xff, 0xff])]), () => {
            inflater.flush(zlib.constants.Z_SYNC_FLUSH, () => {
              inflater.off('data', onData)
              resolve(Buffer.concat(chunks).toString('utf8'))
            })
          })
        })
      }
    }
  }

  const makeMaskedFrame = (payload: Buffer, rsv1: boolean): Buffer => {
    // client->server: masked, FIN, text opcode, RSV1 optional
    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
    const masked = Buffer.from(payload)
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3]
    return Buffer.concat([Buffer.from([0x80 | (rsv1 ? 0x40 : 0) | 0x1, 0x80 | payload.length]), mask, masked])
  }

  // compressed payloads are BINARY: keep them as buffers (utf8 round-trip corrupts them)
  const collectOutgoingBuffers = (written: Buffer[]): Buffer[] => {
    const all = Buffer.concat(written)
    const out: Buffer[] = []
    let off = 0
    for (;;) {
      const frame = tryParseFrame(all.subarray(off))
      if (!frame) break
      off += frame.totalLength
      // server-bound frames stay MASKED: unmask before feeding the inflater
      out.push(frame.masked ? unmask(frame.payload, frame.mask) : Buffer.from(frame.payload))
    }
    return out
  }

  it('compressed messages reach the hook DECODED and leave re-compressed (context stays continuous)', async () => {
    const { WsInterceptor } = await import('../../src/engine/websocket')
    const { CaptureStore } = await import('../../src/engine/capture')
    const capture = new CaptureStore({ rowsBatch: () => undefined, removed: () => undefined, reset: () => undefined, breakpoint: () => undefined })
    const t = capture.createTransaction({ request: { method: 'GET', path: '/ws', scheme: 'http', host: 'x', httpVersion: '1.1', headers: [], bodySize: 0 }, scheme: 'http' })
    const interceptor = new WsInterceptor(capture)
    const client = makeSide()
    const upstream = makeSide()
    const hookPayloads: string[] = []
    interceptor.pipe(client.side, upstream.side, {
      transactionId: t.id,
      deflate: true,
      hooks: async (input) => {
        hookPayloads.push(input.payload.toString('utf8'))
        // rewrite only the first message; later ones pass through unchanged
        if (input.payload.toString() === 'hello') {
          return { ran: true, dropped: false, payload: Buffer.from('hello-rewritten', 'utf8'), logs: [], errors: [] }
        }
        return { ran: false, dropped: false, payload: input.payload, logs: [], errors: [] }
      }
    })
    // three compressed messages: one rewritten, two untouched
    client.inject(makeMaskedFrame(await pmdCompress('hello'), true))
    client.inject(makeMaskedFrame(await pmdCompress('world'), true))
    client.inject(makeMaskedFrame(await pmdCompress('again'), true))
    await new Promise((r) => setTimeout(r, 150))

    // the hook saw PLAINTEXT (the regression: 23B compressed bytes instead of 21B text)
    expect(hookPayloads).toEqual(['hello', 'world', 'again'])
    // capture recorded plaintext
    const recorded = (t.wsFrames ?? []).map((f) => Buffer.from(f.data, 'base64').toString('utf8'))
    expect(recorded).toEqual(['hello-rewritten', 'world', 'again'])
    // the peer receives RSV1 frames that inflate (on one shared context) to the plaintext stream
    const frames = collectOutgoingBuffers(upstream.written)
    expect(frames).toHaveLength(3)
    const inflater = makeInflater()
    expect(await inflater.feed(frames[0])).toBe('hello-rewritten')
    expect(await inflater.feed(frames[1])).toBe('world')
    expect(await inflater.feed(frames[2])).toBe('again')
  })
})
