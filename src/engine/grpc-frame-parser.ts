import { gunzipSync } from 'node:zlib'

/** Per-message inspection limit, for both wire payload and decoded gzip output. */
export const MAX_GRPC_MESSAGE_BYTES = 16 * 1024 * 1024

/**
 * Incremental gRPC inspection (1B compressed flag + 4B payload length).
 * Oversized messages are skipped by their declared length, so the next frame
 * stays aligned. The caller continues forwarding the original wire bytes.
 */
export class GrpcFrameParser {
  private header = Buffer.alloc(5)
  private headerBytes = 0
  private remaining = 0
  private frameLength = 0
  private payload: Buffer | null = null
  private compressed = false
  private skippedReasons = new Set<string>()

  constructor(
    private onMessage: (payload: Buffer, compressed: boolean) => void,
    private onSkipped?: (reason: string) => void
  ) {}

  push(data: Buffer): void {
    let offset = 0
    while (offset < data.length) {
      if (this.remaining === 0) {
        const count = Math.min(5 - this.headerBytes, data.length - offset)
        data.copy(this.header, this.headerBytes, offset, offset + count)
        this.headerBytes += count
        offset += count
        if (this.headerBytes < 5) return
        this.compressed = this.header[0] !== 0
        this.remaining = this.header.readUInt32BE(1)
        this.frameLength = this.remaining
        this.headerBytes = 0
        if (this.remaining > MAX_GRPC_MESSAGE_BYTES) {
          this.payload = null
          this.reportSkipped('gRPC message exceeds 16 MiB inspection limit')
        } else {
          // Grow only as bytes arrive: a header alone must not reserve 16 MiB
          // for every idle HTTP/2 stream.
          this.payload = Buffer.alloc(0)
        }
        if (this.remaining === 0) this.finishMessage()
      } else {
        const count = Math.min(this.remaining, data.length - offset)
        if (this.payload) {
          const written = this.frameLength - this.remaining
          const required = written + count
          if (required > this.payload.length) {
            // Geometric growth keeps bytewise fragmentation linear in total
            // copied bytes, while never reserving more than this frame's cap.
            const capacity = Math.min(this.frameLength, Math.max(required, 1024, this.payload.length * 2))
            const grown = Buffer.allocUnsafe(capacity)
            this.payload.copy(grown, 0, 0, written)
            this.payload = grown
          }
          data.copy(this.payload, written, offset, offset + count)
        }
        offset += count
        this.remaining -= count
        if (this.remaining === 0) this.finishMessage()
      }
    }
  }

  private finishMessage(): void {
    let payload = this.payload
    this.payload = null
    if (!payload) return
    if (this.compressed) {
      try {
        payload = gunzipSync(payload, { maxOutputLength: MAX_GRPC_MESSAGE_BYTES })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
          this.reportSkipped('gRPC decoded message exceeds 16 MiB inspection limit')
          return
        }
        // Preserve the existing raw-byte preview for corrupt/unsupported gzip.
      }
    }
    this.onMessage(payload, this.compressed)
  }

  private reportSkipped(reason: string): void {
    // A stream can contain arbitrarily many messages; keep its capture notes
    // bounded even when every compressed message exceeds the limit.
    if (this.skippedReasons.has(reason)) return
    this.skippedReasons.add(reason)
    this.onSkipped?.(reason)
  }
}
