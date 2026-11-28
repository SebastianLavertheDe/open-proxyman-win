// WebSocket interception: tunnel piping with frame taps (original
// implementation). Full messages are captured (fragmented/continuation frames
// reassembled, FIN tracked), permessage-deflate payloads are decompressed with
// a per-direction shared inflate context (context takeover), and masked
// payloads are unmasked before storage. Raw bytes always pass through
// untouched to preserve masking and extensions on the wire — unless a
// script's onWebSocketMessage hook is installed, which switches the pipe to
// frame-rewrite mode (messages re-encoded, client side re-masked).
import * as zlib from 'node:zlib'
import * as tls from 'node:tls'
import * as net from 'node:net'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { CaptureStore } from './capture'
import type { ScriptWsMessageInput, ScriptWsMessageOutput, WsInject } from './scripting'

const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CONT = 0x0
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

const MAX_CAPTURED_MESSAGE = 256 * 1024

export interface WsTapInfo {
  transactionId: string
}

export type WsMessageHook = ((input: ScriptWsMessageInput) => Promise<ScriptWsMessageOutput>) & { dispose?(): void }

export interface PerMessageDeflateOptions {
  clientNoContextTakeover?: boolean
  serverNoContextTakeover?: boolean
  clientMaxWindowBits?: number
  serverMaxWindowBits?: number
}

/** Parse the negotiated RESPONSE, not just the presence of the extension. */
export function parsePerMessageDeflate(headers: { name: string; value: string }[]): PerMessageDeflateOptions | undefined {
  for (const header of headers) {
    if (header.name.toLowerCase() !== 'sec-websocket-extensions') continue
    for (const extension of header.value.split(',')) {
      const [name, ...params] = extension.trim().split(';').map((p) => p.trim().toLowerCase())
      if (name !== 'permessage-deflate') continue
      const options: PerMessageDeflateOptions = {}
      for (const param of params) {
        const [rawKey, raw] = param.split('=')
        const key = rawKey.trim()
        if (key === 'client_no_context_takeover') options.clientNoContextTakeover = true
        if (key === 'server_no_context_takeover') options.serverNoContextTakeover = true
        const bits = Number(raw?.replace(/"/g, ''))
        if (Number.isInteger(bits) && bits >= 8 && bits <= 15) {
          if (key === 'client_max_window_bits') options.clientMaxWindowBits = bits
          if (key === 'server_max_window_bits') options.serverMaxWindowBits = bits
        }
      }
      return options
    }
  }
  return undefined
}

interface DeflateOptions {
  noContextTakeover?: boolean
  windowBits?: number
}

/**
 * Pipe a WebSocket connection between client and upstream while tapping
 * complete messages into the capture store.
 */
export class WsInterceptor {
  private live = new Map<string, () => void>()
  constructor(private capture: CaptureStore) {}
  closeSession(id: string): boolean {const close=this.live.get(id);if(!close)return false;close();return true}

  /**
   * Pipe clientSocket <-> upstreamSocket, parsing messages on both directions
   * and recording them. Passing through raw bytes (no re-encode) to preserve
   * masking and wire framing.
   *
   * @param deflate true when permessage-deflate was negotiated (RSV1 = compressed)
   * @param hooks   when provided (script installed), both directions run in
   *                frame-rewrite mode: complete messages pass through the hook
   *                and are re-encoded (client->upstream frames re-masked)
   */
  pipe(
    clientSocket: Duplex,
    upstreamSocket: Duplex,
    meta: { transactionId: string; deflate?: boolean | PerMessageDeflateOptions; hooks?: WsMessageHook }
  ): void {
    const closeLive = (): void => { this.live.delete(meta.transactionId); clientSocket.destroy(); upstreamSocket.destroy(); this.capture.setState(meta.transactionId,'complete') }
    this.live.set(meta.transactionId,closeLive)
    const forget = (): void => { this.live.delete(meta.transactionId) }
    clientSocket.once('close',forget); upstreamSocket.once('close',forget)
    const compression = meta.deflate === true ? {} : meta.deflate || undefined
    const clientCompression = { noContextTakeover: compression?.clientNoContextTakeover, windowBits: compression?.clientMaxWindowBits }
    const serverCompression = { noContextTakeover: compression?.serverNoContextTakeover, windowBits: compression?.serverMaxWindowBits }
    const record = (direction: 'send' | 'receive', payload: Buffer, opcode: number, isMasked: boolean, inflated?: boolean): void => {
      this.capture.appendWsFrame(meta.transactionId, {
        direction,
        opcode,
        masked: isMasked,
        payloadLength: payload.length,
        data: payload.toString('base64'),
        timestamp: Date.now(),
        ...(inflated ? { inflated: true } : {})
      })
    }

    if (meta.hooks) {
      // Frame-rewrite mode: messages flow through the script hook and are
      // re-encoded. Client->upstream frames must stay masked per RFC 6455.
      // Script-injected messages (sendToClient/sendToServer) target a specific
      // side regardless of the direction currently being processed.
      const drainWait = (sock: Duplex): Promise<void> =>
        new Promise((resolve) => {
          if (sock.destroyed) return resolve()
          const done = (): void => {
            sock.off('drain', done)
            sock.off('close', done)
            sock.off('error', done)
            resolve()
          }
          sock.once('drain', done)
          sock.once('close', done)
          sock.once('error', done)
        })
      // Writes honor backpressure: a false write() return holds the serialized
      // processing chain until the target drains (the paused chain grows the
      // rewriter's queue, which pauses the SOURCE socket via onBackpressure).
      const emitToClient = (buf: Buffer): Promise<void> => {
        if (clientSocket.destroyed) return Promise.resolve()
        return clientSocket.write(buf) ? Promise.resolve() : drainWait(clientSocket)
      }
      const emitToServer = (buf: Buffer): Promise<void> => {
        if (upstreamSocket.destroyed) return Promise.resolve()
        return upstreamSocket.write(buf) ? Promise.resolve() : drainWait(upstreamSocket)
      }
      const closeBoth = (reason?: string): void => {
        if (reason) this.capture.appendNote(meta.transactionId, reason)
        // polite close frames both ways, then tear down
        void emitToClient(encodeFrame(OP_CLOSE, Buffer.alloc(0), false))
        void emitToServer(encodeFrame(OP_CLOSE, Buffer.alloc(0), true))
        clientSocket.destroy()
        upstreamSocket.destroy()
      }
      const recordInject = (inj: WsInject, toClient: boolean): void => {
        record(toClient ? 'receive' : 'send', inj.data, inj.binary ? OP_BINARY : OP_TEXT, !toClient)
      }
      // permessage-deflate: each direction owns a PMD codec — compressed
      // messages are inflated for the hook and re-deflated afterwards (the
      // shared-context stream stays continuous even across rewrites)
      const sendCodec = compression ? new DeflateContext(clientCompression) : undefined
      const receiveCodec = compression ? new DeflateContext(serverCompression) : undefined
      const pipeClient = new MessageRewriter(
        'send',
        true,
        meta.hooks,
        (buf) => emitToServer(buf),
        (payload, opcode, masked) => record('send', payload, opcode, masked),
        {
          toClient: (inj) => {
            recordInject(inj, true)
            void emitToClient(encodeFrame(inj.binary ? OP_BINARY : OP_TEXT, inj.data, false))
          },
          toServer: (inj) => {
            recordInject(inj, false)
            void emitToServer(encodeFrame(inj.binary ? OP_BINARY : OP_TEXT, inj.data, true))
          },
          closeBoth
        },
        sendCodec
      )
      const pipeUpstream = new MessageRewriter(
        'receive',
        false,
        meta.hooks,
        (buf) => emitToClient(buf),
        (payload, opcode, masked) => record('receive', payload, opcode, masked),
        {
          toClient: (inj) => {
            recordInject(inj, true)
            void emitToClient(encodeFrame(inj.binary ? OP_BINARY : OP_TEXT, inj.data, false))
          },
          toServer: (inj) => {
            recordInject(inj, false)
            void emitToServer(encodeFrame(inj.binary ? OP_BINARY : OP_TEXT, inj.data, true))
          },
          closeBoth
        },
        receiveCodec
      )
      // A slow script hook pauses the SOURCE socket instead of letting wire
      // chunks pile up in an unbounded queue.
      pipeClient.onBackpressure = (paused) => {
        if (paused) clientSocket.pause()
        else if (!clientSocket.destroyed) clientSocket.resume()
      }
      pipeUpstream.onBackpressure = (paused) => {
        if (paused) upstreamSocket.pause()
        else if (!upstreamSocket.destroyed) upstreamSocket.resume()
      }
      clientSocket.on('data', (d: Buffer) => pipeClient.push(d))
      upstreamSocket.on('data', (d: Buffer) => pipeUpstream.push(d))
      const close = () => {
        pipeClient.stop()
        pipeUpstream.stop()
        clientSocket.destroy()
        upstreamSocket.destroy()
      }
      const dispose = (): void => {
        meta.hooks?.dispose?.()
        pipeClient.stop()
        pipeUpstream.stop()
        sendCodec?.dispose()
        receiveCodec?.dispose()
      }
      clientSocket.once('close', dispose)
      upstreamSocket.once('close', dispose)
      clientSocket.once('error', close)
      upstreamSocket.once('error', close)
      clientSocket.once('close', () => {
        pipeClient.stop()
        upstreamSocket.destroy()
      })
      upstreamSocket.once('close', () => {
        pipeUpstream.stop()
        clientSocket.destroy()
      })
      return
    }

    const tapClient = new FrameTap((payload, opcode, isMasked, inflated) => {
      record('send', payload, opcode, isMasked, inflated)
    }, compression ? clientCompression : false)
    const tapUpstream = new FrameTap((payload, opcode, isMasked, inflated) => {
      record('receive', payload, opcode, isMasked, inflated)
    }, compression ? serverCompression : false)
    const disposeTaps = (): void => { tapClient.dispose(); tapUpstream.dispose() }
    clientSocket.once('close', disposeTaps)
    upstreamSocket.once('close', disposeTaps)

    // Tap mode: raw bytes forward untouched, but write() returns are honored —
    // a client/upstream that stops reading pauses its peer until 'drain'
    // (previously the socket buffers grew without bound on slow readers).
    clientSocket.on('data', (d: Buffer) => {
      tapClient.push(d)
      if (!upstreamSocket.destroyed && !upstreamSocket.write(d)) clientSocket.pause()
    })
    upstreamSocket.on('drain', () => {
      if (!clientSocket.destroyed) clientSocket.resume()
    })
    upstreamSocket.on('data', (d: Buffer) => {
      tapUpstream.push(d)
      if (!clientSocket.destroyed && !clientSocket.write(d)) upstreamSocket.pause()
    })
    clientSocket.on('drain', () => {
      if (!upstreamSocket.destroyed) upstreamSocket.resume()
    })
    const close = () => {
      clientSocket.destroy()
      upstreamSocket.destroy()
    }
    clientSocket.once('error', close)
    upstreamSocket.once('error', close)
    clientSocket.once('close', () => upstreamSocket.destroy())
    upstreamSocket.once('close', () => clientSocket.destroy())
  }
}

/** Encode one WebSocket frame (FIN=1), optionally masked + RSV1 (PMD compressed). */
export function encodeFrame(opcode: number, payload: Buffer, mask: boolean, rsv1 = false): Buffer {
  const len = payload.length
  const maskBit = mask ? 0x80 : 0
  const firstByte = 0x80 | (rsv1 ? 0x40 : 0) | (opcode & 0x0f)
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([firstByte, maskBit | len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = firstByte
    header[1] = maskBit | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = firstByte
    header[1] = maskBit | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  if (!mask) return Buffer.concat([header, payload])
  const key = Buffer.alloc(4)
  for (let i = 0; i < 4; i++) key[i] = Math.floor(Math.random() * 256)
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ key[i & 3]
  return Buffer.concat([header, key, masked])
}

/**
 * Frame-rewrite pipe: parses complete messages, hands them to the script
 * hook (drop / edit allowed), and re-emits them. Control frames pass through
 * immediately. Untouched fragmented messages keep their original wire bytes;
 * modified/dropped messages are re-encoded as a single FIN frame.
 */
class MessageRewriter {
  private buffer = Buffer.alloc(0)
  /** raw wire bytes buffered while a fragmented message is being assembled */
  private pendingRaw: Buffer[] = []
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  /** PMD: the first fragment of a fragmented message carries RSV1 */
  private fragmentCompressed = false
  /**
   * Serialized processing chain: wire chunks are parsed one at a time. The
   * previous implementation called the async push() directly from every 'data'
   * event — while one chunk awaited the (slow) script hook, the next chunk
   * mutated the shared buffer/pendingRaw/fragments state and dropped the
   * in-flight message.
   */
  private chain: Promise<void> = Promise.resolve()
  /** bytes queued behind the chain (drives source-socket pause via onBackpressure) */
  private queuedBytes = 0
  private paused = false
  private stopped = false
  private fragmentBytes = 0

  private static HIGH_WATER = 4 * 1024 * 1024
  private static LOW_WATER = 1 * 1024 * 1024

  /** fires with true when the hook cannot keep up — pause the source socket */
  onBackpressure: (paused: boolean) => void = () => undefined

  constructor(
    private direction: 'send' | 'receive',
    private maskOut: boolean,
    private hook: WsMessageHook,
    private emit: (buf: Buffer) => Promise<void>,
    private record: (payload: Buffer, opcode: number, masked: boolean) => void,
    /** script-driven injections + close (sendToClient/sendToServer/abort) */
    private inject: {
      toClient: (inj: WsInject) => void
      toServer: (inj: WsInject) => void
      closeBoth: (reason?: string) => void
    },
    /** permessage-deflate codec when negotiated — compressed messages are
     * INFLATED before the hook and re-DEFLATED afterwards (a compressed
     * payload handed to a script used to look like 23 garbage bytes for a
     * 21-byte text) */
    private codec?: DeflateContext
  ) {}

  /** Queue one wire chunk for serialized processing. Never loses data. */
  push(data: Buffer): void {
    if (this.stopped) return
    this.queuedBytes += data.length
    if (!this.paused && this.queuedBytes > MessageRewriter.HIGH_WATER) {
      this.paused = true
      this.onBackpressure(true)
    }
    this.chain = this.chain
      .then(() => this.processChunk(data))
      .catch(() => undefined) // keep the chain alive across hook failures
      .then(() => {
        this.queuedBytes -= data.length
        if (this.paused && this.queuedBytes <= MessageRewriter.LOW_WATER) {
          this.paused = false
          this.onBackpressure(false)
        }
      })
  }

  /** Stop emitting pause/resume (socket closed) so the peer never stays paused. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.pendingRaw = []
    this.fragmentBytes = 0
    if (this.paused) {
      this.paused = false
      this.onBackpressure(false)
    }
  }

  private async processChunk(data: Buffer): Promise<void> {
    if (this.stopped) return
    this.buffer = Buffer.concat([this.buffer, data])
    for (;;) {
      const header = readFrameHeader(this.buffer)
      if (header && header.totalLength > 16 * 1024 * 1024) {
        this.inject.closeBoth('WebSocket scripting frame exceeds the 16 MiB processing limit')
        this.stop()
        return
      }
      const frame = tryParseFrame(this.buffer)
      if (!frame) break
      const rawSegment = this.buffer.subarray(0, frame.totalLength)
      this.buffer = this.buffer.subarray(frame.totalLength)
      const isControl = frame.opcode === OP_CLOSE || frame.opcode === OP_PING || frame.opcode === OP_PONG
      if (isControl) {
        // control frames are never fragmented; pass the wire bytes straight through
        await this.emit(Buffer.from(rawSegment))
        continue
      }
      const payload = frame.masked ? unmask(frame.payload, frame.mask) : frame.payload
      this.fragmentBytes = frame.opcode === OP_CONT ? this.fragmentBytes + payload.length : payload.length
      if (this.fragmentBytes > 16 * 1024 * 1024) {
        this.inject.closeBoth('WebSocket scripting message exceeds the 16 MiB processing limit')
        this.stop()
        return
      }
      if (frame.opcode === OP_CONT) {
        this.pendingRaw.push(Buffer.from(rawSegment))
        this.fragments.push(payload)
        if (frame.fin) {
          await this.emitMessage(Buffer.concat(this.fragments), this.fragmentOpcode, this.fragmentCompressed)
          this.pendingRaw = []
          this.fragments = []
          this.fragmentOpcode = 0
          this.fragmentCompressed = false
          this.fragmentBytes = 0
        }
        continue
      }
      if (!frame.fin) {
        this.pendingRaw.push(Buffer.from(rawSegment))
        this.fragments = [payload]
        this.fragmentOpcode = frame.opcode
        this.fragmentCompressed = frame.rsv1
        continue
      }
      this.pendingRaw = [Buffer.from(rawSegment)]
      await this.emitMessage(payload, frame.opcode, frame.rsv1)
      this.pendingRaw = []
    }
    if (this.buffer.length > 16 * 1024 * 1024) { this.inject.closeBoth(); this.stop() }
  }

  private async emitMessage(payload: Buffer, opcode: number, compressed: boolean): Promise<void> {
    let hookPayload = payload
    if (compressed && this.codec) {
      try {
        hookPayload = await this.codec.inflateAsync(payload)
      } catch {
        this.inject.closeBoth()
        return
      }
    }
    let result: ScriptWsMessageOutput
    try {
      result = hookPayload.length > MAX_CAPTURED_MESSAGE
        ? { ran: false, dropped: false, payload: hookPayload, logs: [], errors: [] }
        : await this.hook({ direction: this.direction, isBinary: opcode === OP_BINARY, payload: hookPayload })
    } catch {
      result = { ran: false, dropped: false, payload: hookPayload, logs: [], errors: [] }
    }
    // script-injected messages go out regardless of the current direction
    for (const inj of result.toClient ?? []) this.inject.toClient(inj)
    for (const inj of result.toServer ?? []) this.inject.toServer(inj)
    if (result.close) {
      this.inject.closeBoth()
      return
    }
    if (result.dropped) return
    // capture records what actually traversed (post-hook, decoded)
    this.record(result.payload, opcode, this.maskOut)
    const changed = result.ran && !result.payload.equals(hookPayload)
    if (compressed && this.codec) {
      // OUR deflater owns this direction's compressed stream: once a hook can
      // rewrite messages, EVERY compressed message must come from the same
      // deflater or the receiver's shared inflate context desyncs — forwarding
      // raw client bytes after one injection would corrupt the stream.
      let out: Buffer
      try {
        // zlib cannot encode an 8-bit window. Uncompressed frames are legal
        // under PMD and avoid sending references beyond the negotiated window.
        if (this.codec.windowBits === 8) {
          await this.emit(encodeFrame(opcode, result.payload, this.maskOut))
          return
        }
        out = await this.codec.deflateAsync(result.payload)
      } catch {
        this.inject.closeBoth()
        return
      }
      await this.emit(encodeFrame(opcode, out, this.maskOut, true))
      return
    }
    if (!changed && this.pendingRaw.length > 0) {
      await this.emit(Buffer.concat(this.pendingRaw))
      return
    }
    if (changed) {
      await this.emit(encodeFrame(opcode, result.payload, this.maskOut))
      return
    }
    // untouched single frame: forward the wire bytes as-is (keep original mask)
    await this.emit(Buffer.concat(this.pendingRaw.length ? this.pendingRaw : []))
  }
}

/** Shared-context permessage-deflate codec (one per direction). Owns BOTH the
 * inflater and the deflater so a direction's compressed byte stream stays
 * continuous even when a script rewrites messages in the middle. */
class DeflateContext {
  private inflater: zlib.InflateRaw
  private deflater: zlib.DeflateRaw
  private inflateTail: Promise<void> = Promise.resolve()
  private deflateTail: Promise<void> = Promise.resolve()
  private closed = false
  readonly windowBits: number

  constructor(private options: DeflateOptions = {}) {
    this.windowBits = options.windowBits ?? 15
    this.inflater = zlib.createInflateRaw({ windowBits: this.windowBits })
    this.deflater = zlib.createDeflateRaw({ windowBits: Math.max(9, this.windowBits) })
    // A write callback can report an error before the corresponding event.
    // Per-operation listeners settle the promise; these guard that later event.
    this.inflater.on('error', () => undefined)
    this.deflater.on('error', () => undefined)
  }

  /** Each message owns its output buffer until BOTH write and flush finish. */
  private transform(stream: zlib.InflateRaw | zlib.DeflateRaw, input: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('WebSocket codec closed'))
      const chunks: Buffer[] = []
      let settled = false
      let bytes = 0
      const onData = (chunk: Buffer): void => {
        bytes += chunk.length
        if (bytes > 16 * 1024 * 1024) {
          finish(new Error('WebSocket decoded message exceeds 16 MiB'))
          this.dispose()
        } else chunks.push(chunk)
      }
      const finish = (error?: Error | null): void => {
        if (settled) return
        settled = true
        stream.off('data', onData)
        stream.off('error', onError)
        stream.off('close', onClose)
        if (error) reject(error)
        else resolve(Buffer.concat(chunks))
      }
      const onError = (error: Error): void => finish(error)
      const onClose = (): void => finish(new Error('WebSocket codec closed'))
      stream.on('data', onData)
      stream.once('error', onError)
      stream.once('close', onClose)
      stream.write(input, (error?: Error | null) => {
        if (settled) return
        if (error) { finish(error); return }
        if (this.closed || stream.destroyed) { finish(new Error('WebSocket codec closed')); return }
        try {
          stream.flush(zlib.constants.Z_SYNC_FLUSH, () => finish())
        } catch (error) {
          finish(error as Error)
        }
      })
    })
  }

  inflateAsync(payload: Buffer): Promise<Buffer> {
    const run = this.inflateTail.then(async () => {
      const out = await this.transform(this.inflater, Buffer.concat([payload, Buffer.from([0, 0, 255, 255])]))
      if (this.options.noContextTakeover && !this.closed) this.inflater.reset()
      return out
    })
    this.inflateTail = run.then(() => undefined, () => undefined)
    return run
  }

  deflateAsync(payload: Buffer): Promise<Buffer> {
    const run = this.deflateTail.then(async () => {
      const out = await this.transform(this.deflater, payload)
      if (this.options.noContextTakeover && !this.closed) this.deflater.reset()
      return out.subarray(0, out.length - 4)
    })
    this.deflateTail = run.then(() => undefined, () => undefined)
    return run
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.inflater.destroy()
    this.deflater.destroy()
  }
}

/**
 * Incremental WebSocket frame parser. Passes through data untouched; observes
 * complete messages for capture: continuation fragments (opcode 0x0) are
 * reassembled until FIN, and permessage-deflate compressed payloads (RSV1)
 * are inflated via a shared context.
 */
export class FrameTap {
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private fragmentCompressed = false
  private deflate: DeflateContext | null
  private emissions: Promise<void> = Promise.resolve()
  private disposed = false
  private skipBytes = 0
  private fragmentBytes = 0
  private discardMessage = false
  private compressionLost = false
  private queuedBytes = 0

  constructor(
    private onMessage: (payload: Buffer, opcode: number, masked: boolean, inflated?: boolean) => void,
    permessageDeflate: boolean | DeflateOptions = false
  ) {
    this.deflate = permessageDeflate
      ? new DeflateContext(permessageDeflate === true ? {} : permessageDeflate)
      : null
  }

  dispose(): void {
    this.disposed = true
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.deflate?.dispose()
  }

  push(data: Buffer): void {
    if (this.disposed) return
    if (this.skipBytes) {
      const skipped = Math.min(this.skipBytes, data.length)
      this.skipBytes -= skipped
      data = data.subarray(skipped)
      if (!data.length) return
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data
    for (;;) {
      const header = readFrameHeader(this.buffer)
      if (!header) break
      if (header.totalLength > MAX_CAPTURED_MESSAGE + 14) {
        const skipped = Math.min(this.buffer.length, header.totalLength)
        this.skipBytes = header.totalLength - skipped
        this.buffer = this.buffer.subarray(skipped)
        this.fragments = []
        this.fragmentBytes = 0
        this.discardMessage = !header.fin
        if (this.deflate) this.compressionLost = true
        if (this.skipBytes) break
        continue
      }
      const frame = tryParseFrame(this.buffer)
      if (!frame) break
      this.buffer = this.buffer.subarray(frame.totalLength)
      const payload = frame.masked ? unmask(frame.payload, frame.mask) : frame.payload
      const isData = frame.opcode === OP_TEXT || frame.opcode === OP_BINARY
      const isControl = frame.opcode === OP_CLOSE || frame.opcode === OP_PING || frame.opcode === OP_PONG
      if (frame.opcode === OP_CONT) {
        // continuation: accumulate toward the fragmented message
        this.fragmentBytes += payload.length
        if (this.fragmentBytes > MAX_CAPTURED_MESSAGE) {
          this.fragments = []
          this.discardMessage = true
          if (this.deflate) this.compressionLost = true
        }
        if (!this.discardMessage) this.fragments.push(Buffer.from(payload))
        if (frame.fin) {
          const combined = this.discardMessage ? null : Buffer.concat(this.fragments)
          const opcode = this.fragmentOpcode
          const compressed = this.fragmentCompressed
          this.fragments = []
          this.fragmentOpcode = 0
          this.fragmentCompressed = false
          this.fragmentBytes = 0
          this.discardMessage = false
          if (combined) this.emitMessage(combined, opcode, frame.masked, compressed)
        }
        continue
      }
      if (isData) {
        if (!frame.fin) {
          // start of a fragmented message
          this.fragments = [Buffer.from(payload)]
          this.fragmentBytes = payload.length
          this.discardMessage = false
          this.fragmentOpcode = frame.opcode
          this.fragmentCompressed = frame.rsv1
          continue
        }
        this.emitMessage(payload, frame.opcode, frame.masked, frame.rsv1)
        continue
      }
      if (isControl && payload.length <= MAX_CAPTURED_MESSAGE) {
        // control frames are never fragmented nor compressed
        this.emitMessage(payload, frame.opcode, frame.masked, false)
      }
    }
    if (this.buffer.length > 16 * 1024 * 1024) this.buffer = Buffer.alloc(0) // safety
  }

  private emitMessage(payload: Buffer, opcode: number, masked: boolean, compressed: boolean): void {
    if (payload.length > MAX_CAPTURED_MESSAGE || this.compressionLost) return
    if (this.deflate) {
      const codec = this.deflate
      if (this.queuedBytes + payload.length > 4 * 1024 * 1024) {
        this.compressionLost = true
        codec.dispose()
        return
      }
      this.queuedBytes += payload.length
      // Compressed and identity messages share one emission order. Two
      // frames in one TCP read must never share an accumulation buffer.
      this.emissions = this.emissions.then(async () => {
        if (this.disposed || this.compressionLost) return
        const data = compressed ? await codec.inflateAsync(payload) : payload
        if (!this.disposed) this.onMessage(data, opcode, masked, compressed || undefined)
      }).catch(() => { this.compressionLost = true; codec.dispose() })
        .finally(() => { this.queuedBytes -= payload.length })
      return
    }
    this.onMessage(payload, opcode, masked)
  }
}

interface ParsedFrame {
  totalLength: number
  opcode: number
  fin: boolean
  rsv1: boolean
  masked: boolean
  mask: Buffer | null
  payload: Buffer
}

/** Read length before allocating/assembling a frame's payload. */
function readFrameHeader(buf: Buffer): { totalLength: number; fin: boolean } | null {
  if (buf.length < 2) return null
  let length = buf[1] & 0x7f
  let offset = 2
  if (length === 126) {
    if (buf.length < 4) return null
    length = buf.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buf.length < 10) return null
    const n = buf.readBigUInt64BE(2)
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) return { totalLength: Number.POSITIVE_INFINITY, fin: !!(buf[0] & 0x80) }
    length = Number(n)
    offset = 10
  }
  return { totalLength: offset + ((buf[1] & 0x80) ? 4 : 0) + length, fin: !!(buf[0] & 0x80) }
}

export function tryParseFrame(buf: Buffer): ParsedFrame | null {
  if (buf.length < 2) return null
  const first = buf[0]
  const second = buf[1]
  const fin = (first & 0x80) !== 0
  const rsv1 = (first & 0x40) !== 0
  const opcode = first & 0x0f
  const masked = (second & 0x80) !== 0
  let len = second & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < offset + 2) return null
    len = (buf[offset] << 8) | buf[offset + 1]
    offset += 2
  } else if (len === 127) {
    if (buf.length < offset + 8) return null
    len = 0
    for (let i = 0; i < 8; i++) len = len * 256 + buf[offset + i]
    offset += 8
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < offset + maskLen + len) return null
  const mask = masked ? Buffer.from(buf.subarray(offset, offset + 4)) : null
  offset += maskLen
  const payload = buf.subarray(offset, offset + len)
  return { totalLength: offset + len, opcode, fin, rsv1, masked, mask, payload }
}

/** XOR a masked payload with its 4-byte mask (client -> server frames). */
export function unmask(payload: Buffer, mask: Buffer | null): Buffer {
  if (!mask) return Buffer.from(payload)
  const out = Buffer.allocUnsafe(payload.length)
  for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ mask[i & 3]
  return out
}
