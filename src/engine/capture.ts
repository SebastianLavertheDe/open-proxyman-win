// Traffic capture store: records transactions, batches compact rows to the host.
import type {
  Transaction,
  TrafficRow,
  HeaderEntry,
  RequestSummary,
  ResponseSummary,
  ClientInfo,
  TrafficState,
  WsFrameInfo,
  GrpcMessageInfo
} from '@shared/protocol'
import { MAX_BODY_BYTES } from '@shared/limits'
import { decodeBodyAsync } from './decode'
import { DiskBodyStore, type StoredBodyState } from './body-store'

export interface CaptureStorageOptions {
  directory: string
  enabled?: boolean
  maxDiskBytes?: number
  maxTransactions?: number
  previewBytes?: number
}

export interface CaptureSink {
  rowsBatch(rows: TrafficRow[]): void
  removed(ids: string[]): void
  reset(): void
  breakpoint(p: unknown): void
}

const MAX_TRANSACTIONS = 20000

/**
 * Capture byte budget across ALL transactions, covering every resting copy:
 * raw streaming accumulators + base64 body strings stored on transactions
 * (post-finish) + WS/gRPC message payloads. The first revision only counted
 * raw accumulators, so finished bodies dropped out of the accounting the
 * moment their chunks were flushed to base64 — 70 × 4 MiB responses showed a
 * budget of 0 while ~373 MiB of base64 stayed on the transactions. The oldest
 * unprotected rows are evicted when the budget is exceeded.
 */
const MAX_CAPTURE_BUDGET = 256 * 1024 * 1024

/** Per-transaction caps for long-lived stream message arrays (WS / gRPC). */
const MAX_WS_MESSAGES = 10000
const MAX_GRPC_MESSAGES = 5000
const MAX_STREAM_CAPTURE_BYTES = 32 * 1024 * 1024

/** Transactions scanned between event-loop yields in filterSearch (keeps the
 * proxy sockets responsive while a big search runs in the engine process). */
const SEARCH_YIELD_EVERY = 250

/** One special (engine-side) filter clause: body / header.<name> / query.<name>. */
export interface FilterSearchClause {
  field: string
  op: string
  value: string
}

export interface FilterSearchResult {
  key: string
  ids: string[]
}

/** Raw (decoded) body accumulation for streaming capture; flushed to base64 on finish. */
interface RawBodyAccumulator {
  chunks: Buffer[]
  size: number
}

/**
 * Per-direction carry for appendBody(): base64 is only string-concatenable across
 * 3-byte-aligned input, so the 0-2 unaligned tail bytes wait here for the next
 * chunk while every fully-aligned byte is already encoded in `prefix`.
 */
interface BodyBase64Carry {
  prefix: string
  tail: Buffer
  /** actual accumulated body bytes (the capacity cap keys off this, not the declared total) */
  size: number
}

export function toBase64(buf: Buffer): string {
  return buf.toString('base64')
}

export function headersToEntries(headers: Record<string, string | string[] | undefined>): HeaderEntry[] {
  const out: HeaderEntry[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) for (const v of value) out.push({ name, value: v })
    else if (value !== undefined) out.push({ name, value })
  }
  return out
}

export class CaptureStore {
  private order: string[] = []
  private transactions = new Map<string, Transaction>()
  private rawBodies = new Map<string, { request: RawBodyAccumulator; response: RawBodyAccumulator }>()
  private bodyCarry = new Map<string, { request: BodyBase64Carry; response: BodyBase64Carry }>()
  /** per-transaction WS/gRPC captured payload bytes (stream message budget) */
  private streamBytes = new Map<string, number>()
  /** global WS/gRPC captured payload bytes across all transactions */
  private streamTotal = 0
  /** ids that already carry a "stream capture capped" note (note once) */
  private streamCapNoted = new Set<string>()
  /** bytes held in rawBodies accumulators across all transactions */
  private rawBudget = 0
  /** base64 body string bytes resting on transactions (incremental estimate,
   *  re-derived exactly at eviction time) */
  private storedB64 = 0
  private seq = 0
  private pendingRows = new Map<string, TrafficRow>()
  /**
   * Ids already pending whose only new change is body growth (per-chunk
   * appends). Their rows are NOT re-serialized per chunk — flush() snapshots
   * the latest state once per batch, so a large upload adds one row copy per
   * 40ms flush instead of one per body chunk.
   */
  private pendingBodyDirty = new Set<string>()
  private flushTimer: NodeJS.Timeout | null = null
  /** bumped on every mutation — invalidates filter-search caches */
  private dataVersion = 0
  private detailVersions = new Map<string, number>()
  private searchCache = new Map<string, { version: number; results: FilterSearchResult[] }>()
  private diskBodies: DiskBodyStore | null = null
  private diskCaptureEnabled = false
  private previewBytes = MAX_BODY_BYTES
  private maxTransactions = MAX_TRANSACTIONS
  private storageErrors = new Set<string>()
  private spilledPreviews = new Set<string>()
  private diskTransactions = new Set<string>()
  private explicitTransactions = new Set<string>()
  /** A paused in-flight body has a permanent gap; do not recapture a later
   * buffered write-back containing bytes received during the pause. */
  private suspendedTransactions = new Set<string>()
  recording = true

  constructor(private sink: CaptureSink, storage?: CaptureStorageOptions) { if (storage) this.configureStorage(storage) }

  configureStorage(options: CaptureStorageOptions): void {
    this.maxTransactions = Number.isSafeInteger(options.maxTransactions) && options.maxTransactions! > 0 ? options.maxTransactions! : 100000
    this.previewBytes = Number.isSafeInteger(options.previewBytes) && options.previewBytes! > 0 ? Math.min(MAX_BODY_BYTES, options.previewBytes!) : 256 * 1024
    this.diskCaptureEnabled = options.enabled !== false
    if (!this.diskCaptureEnabled) return
    try {
      if (!this.diskBodies) this.diskBodies = new DiskBodyStore(options.directory, options.maxDiskBytes)
      else if (options.maxDiskBytes) this.diskBodies.setLimit(options.maxDiskBytes)
    } catch (error) {
      this.diskCaptureEnabled = false
      throw new Error(`Capture disk storage could not be initialized: ${(error as Error).message}`)
    }
  }

  disposeStorage(): void { this.diskBodies?.dispose(); this.diskBodies = null }

  private usesDisk(id: string): boolean { return this.diskTransactions.has(id) && this.diskBodies !== null }
  private canCapture(id: string): boolean { return !this.suspendedTransactions.has(id) && (this.recording || this.explicitTransactions.has(id)) }

  markBodyIncomplete(id: string, direction: 'request' | 'response', error: string): void {
    const t = this.transactions.get(id), message = direction === 'request' ? t?.request : t?.response
    if (!message) return
    if (this.usesDisk(id) && this.diskBodies) {
      this.diskBodies.markIncomplete(id, direction, error)
      this.recordStorageState(id, direction)
    } else message.bodyStorage = { diskBacked: false, bytes: message.bodySize, capturedBytes: this.rawBodies.get(id)?.[direction].size || Buffer.from(message.body ?? '', 'base64').length, complete: false, previewTruncated: true, error }
    if (direction === 'response' && t?.response) t.response.incomplete = true
    this.queueRow(id)
  }

  private storageState(id: string, direction: 'request' | 'response'): StoredBodyState | undefined {
    return this.diskBodies?.state(id, direction, this.previewBytes)
  }

  private recordStorageState(id: string, direction: 'request' | 'response'): void {
    const t = this.transactions.get(id), state = this.storageState(id, direction)
    const message = direction === 'request' ? t?.request : t?.response
    if (!message || !state) return
    ;(message as RequestSummary & { bodyStorage?: StoredBodyState }).bodyStorage = state
    const key = `${id}:${direction}`
    if (state.error && !this.storageErrors.has(key)) {
      this.storageErrors.add(key)
      this.appendNote(id, `${direction} body capture incomplete: ${state.error}. Network forwarding continues.`)
    }
  }

  setResponseBody(id: string, body: Buffer): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t?.response) return
    if (this.usesDisk(id)) this.diskBodies?.replace(id, 'response', body)
    this.spilledPreviews.delete(`${id}:response`)
    const preview = this.usesDisk(id) ? body.subarray(0, this.previewBytes) : body.subarray(0, MAX_BODY_BYTES)
    const previous = t.response.body?.length ?? 0
    t.response.body = preview.length ? preview.toString('base64') : undefined
    t.response.bodySize = body.length
    this.storedB64 += (t.response.body?.length ?? 0) - previous
    this.recordStorageState(id, 'response')
    if (!this.usesDisk(id) && body.length > MAX_BODY_BYTES) this.markBodyIncomplete(id, 'response', 'Body exceeds the in-memory capture limit')
    this.queueRow(id)
    this.enforceCaptureBudget()
  }

  /** Full bodies are loaded only for an explicit export/repeat request. */
  async getDetailForExport(id: string, direction?: 'request'): Promise<Transaction | undefined> {
    const t = this.getDetail(id)
    if (!t) return undefined
    for (const message of direction === 'request' ? [t.request] : [t.request,t.response]) if (message?.bodyStorage?.complete === false) throw new Error(message.bodyStorage.error ?? 'Captured body is incomplete')
    const result: Transaction = { ...t, request: { ...t.request }, ...(t.response ? { response: { ...t.response } } : {}) }
    if (this.diskBodies) {
      const request = await this.diskBodies.read(id, 'request')
      if (request !== undefined) { result.request.body = request.length ? request.toString('base64') : undefined; const metadata = this.storageState(id, 'request'); if (metadata) (result.request as RequestSummary & { bodyStorage?: StoredBodyState }).bodyStorage = { ...metadata, previewTruncated: false } }
      if (result.response && direction !== 'request') {
        const response = await this.diskBodies.read(id, 'response')
        if (response !== undefined) { result.response.body = response.length ? response.toString('base64') : undefined; const metadata = this.storageState(id, 'response'); if (metadata) (result.response as ResponseSummary & { bodyStorage?: StoredBodyState }).bodyStorage = { ...metadata, previewTruncated: false } }
      }
    }
    return result
  }

  setRecording(on: boolean): void {
    if (!on && this.recording) {
      for (const t of this.transactions.values()) {
        if (t.state !== 'active' || this.explicitTransactions.has(t.id)) continue
        for (const side of ['request', 'response'] as const) if (t[side]) this.markBodyIncomplete(t.id, side, 'Recording was paused before this transaction finished')
        // Relays may still hold and mutate the original working transaction.
        // Detach the stored snapshot before those async continuations resume.
        this.transactions.set(t.id, structuredClone(t))
        this.suspendedTransactions.add(t.id)
      }
      this.pendingRows.clear()
      this.pendingBodyDirty.clear()
    }
    this.recording = on
    if (on) for (const id of this.suspendedTransactions) this.queueRow(id)
  }

  /** Monotonic change counter for search-cache invalidation. */
  get version(): number {
    return this.dataVersion
  }

  createTransaction(init: {
    request: RequestSummary
    client?: ClientInfo
    remoteAddress?: string
    scheme: RequestSummary['scheme']
    contentType?: string
    /** Explicit Compose/Repeat commands may record even when live capture is paused. */
    explicit?: boolean
  }): Transaction {
    const id = 't' + (++this.seq) + '-' + Math.random().toString(36).slice(2, 8)
    const t: Transaction = {
      id,
      seq: this.seq,
      state: 'active',
      request: init.request,
      client: init.client,
      remoteAddress: init.remoteAddress,
      startedAt: Date.now(),
      contentType: init.contentType
    }
    if (!this.recording && !init.explicit) return t
    if (init.explicit) this.explicitTransactions.add(id)
    if (this.diskCaptureEnabled) this.diskTransactions.add(id)
    this.transactions.set(id, t)
    this.order.push(id)
    this.evictIfNeeded(id)
    this.queueRow(id)
    return t
  }

  get(id: string): Transaction | undefined {
    return this.transactions.get(id)
  }

  setHidden(id: string): void {
    const t = this.transactions.get(id)
    if (!t || t.hidden) return
    t.hidden = true
    this.pendingRows.delete(id)
    this.pendingBodyDirty.delete(id)
    this.sink.removed([id])
  }

  detailVersion(id: string): number { return this.detailVersions.get(id) ?? 0 }

  list(): Transaction[] {
    return this.order.map((id) => this.transactions.get(id)!).filter(Boolean)
  }

  update(id: string, patch: Partial<Transaction> & { response?: Partial<ResponseSummary> }): void {
    const captureAllowed = this.canCapture(id)
    if (!captureAllowed) {
      // User annotations remain editable while live capture is stopped.
      const annotations = ['comment', 'highlight', 'strike', 'pinned', 'saved']
      patch = Object.fromEntries(Object.entries(patch).filter(([key]) => annotations.includes(key)))
      if (Object.keys(patch).length === 0) return
    }
    const t = this.transactions.get(id)
    if (!t) return
    // stored-body accounting: patches carry base64 bodies that rest on the
    // transaction (e.g. the buffered-response write-back)
    const before = (t.request.body?.length ?? 0) + (t.response?.body?.length ?? 0)
    if (this.usesDisk(id)) {
      if (patch.request?.body !== undefined && (!this.storageState(id, 'request') || patch.request.body !== t.request.body)) {
        const bytes = Buffer.from(patch.request.body, 'base64')
        this.diskBodies?.replace(id, 'request', bytes)
        this.spilledPreviews.delete(`${id}:request`)
        patch = { ...patch, request: { ...patch.request, body: bytes.subarray(0, this.previewBytes).toString('base64') } }
      }
      if (patch.response?.body !== undefined && (!this.storageState(id, 'response') || patch.response.body !== t.response?.body)) {
        const bytes = Buffer.from(patch.response.body, 'base64')
        this.diskBodies?.replace(id, 'response', bytes)
        this.spilledPreviews.delete(`${id}:response`)
        patch = { ...patch, response: { ...patch.response, body: bytes.subarray(0, this.previewBytes).toString('base64') } }
      }
    }
    Object.assign(t, patch)
    if (!this.usesDisk(id)) {
      for (const direction of ['request', 'response'] as const) {
        const message = t[direction]
        if (!patch[direction]?.body || !message) continue
        const body = Buffer.from(message.body!, 'base64')
        if (body.length > MAX_BODY_BYTES) {
          message.body = body.subarray(0, MAX_BODY_BYTES).toString('base64')
          this.markBodyIncomplete(id, direction, 'Body exceeds the in-memory capture limit')
        }
      }
    }
    this.recordStorageState(id, 'request')
    this.recordStorageState(id, 'response')
    const after = (t.request.body?.length ?? 0) + (t.response?.body?.length ?? 0)
    if (after !== before) {
      this.storedB64 += after - before
      this.enforceCaptureBudget()
    }
    this.queueRow(id, !captureAllowed)
  }

  setState(id: string, state: TrafficState): void {
    const t = this.transactions.get(id)
    if (!t) return
    t.state = state
    if (state === 'complete' || state === 'failure') {
      t.completedAt = Date.now()
      t.duration = t.completedAt - t.startedAt
    }
    this.queueRow(id)
  }

  appendWsFrame(id: string, frame: WsFrameInfo): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t) return
    const used = this.streamBytes.get(id) ?? 0
    if ((t.wsFrames?.length ?? 0) >= MAX_WS_MESSAGES || used + frame.data.length > MAX_STREAM_CAPTURE_BYTES) {
      // Long-lived connections must not accumulate unbounded message arrays:
      // capture is capped per transaction (forwarding is never affected).
      this.noteStreamCap(id, 'WebSocket')
      return
    }
    t.wsFrames = t.wsFrames ?? []
    t.wsFrames.push(frame)
    this.streamBytes.set(id, used + frame.data.length)
    this.streamTotal += frame.data.length
    this.queueRow(id)
    this.enforceCaptureBudget()
  }

  appendGrpcMessage(id: string, msg: GrpcMessageInfo): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t) return
    const used = this.streamBytes.get(id) ?? 0
    if ((t.grpcMessages?.length ?? 0) >= MAX_GRPC_MESSAGES || used + msg.data.length > MAX_STREAM_CAPTURE_BYTES) {
      this.noteStreamCap(id, 'gRPC')
      return
    }
    t.grpcMessages = t.grpcMessages ?? []
    t.grpcMessages.push(msg)
    this.streamBytes.set(id, used + msg.data.length)
    this.streamTotal += msg.data.length
    this.queueRow(id)
    this.enforceCaptureBudget()
  }

  private noteStreamCap(id: string, kind: string): void {
    if (this.streamCapNoted.has(id)) return
    this.streamCapNoted.add(id)
    this.appendNote(id, `${kind} message capture capped (32 MiB / messages limit) — forwarding continues in full`)
  }

  appendNote(id: string, note: string): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t) return
    t.notes = t.notes ?? []
    t.notes.push(note)
    this.queueRow(id)
  }

  /**
   * Exclusive write path for REQUEST bodies stored outside the raw-accumulator
   * flow. Relays used to assign `t.request.body` directly and then call
   * update() with the already-mutated object — before/after lengths matched,
   * the stored-body ledger saw a zero delta, and 50 × 4 MiB POSTs (~267 MiB of
   * base64) stayed under the radar past the global budget.
   */
  setRequestBody(id: string, b64: string | undefined, bodySize: number): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t) return
    const prev = t.request.body?.length ?? 0
    if (this.usesDisk(id)) {
      const bytes = Buffer.from(b64 ?? '', 'base64')
      this.diskBodies?.replace(id, 'request', bytes)
      this.spilledPreviews.delete(`${id}:request`)
      b64 = bytes.length ? bytes.subarray(0, this.previewBytes).toString('base64') : undefined
    }
    const bytes = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0)
    const truncated = !this.usesDisk(id) && (bytes.length > MAX_BODY_BYTES || bytes.length < bodySize)
    if (!this.usesDisk(id) && bytes.length > MAX_BODY_BYTES) b64 = bytes.subarray(0, MAX_BODY_BYTES).toString('base64')
    t.request.body = b64
    t.request.bodySize = bodySize
    this.storedB64 += (b64?.length ?? 0) - prev
    this.recordStorageState(id, 'request')
    if (truncated) this.markBodyIncomplete(id, 'request', 'Body exceeds the in-memory capture limit or was only partially captured')
    this.queueRow(id)
    this.enforceCaptureBudget()
  }

  /**
   * Body-growth-only update from relay chunk handlers: mutate bodySize in
   * place and queue through the merged dirty-mark path (no per-chunk full-row
   * copy). Semantically identical to update(id, {request:{...t.request,
   * bodySize}}) minus the object churn.
   */
  bumpBodySize(id: string, direction: 'request' | 'response', size: number): void {
    const t = this.transactions.get(id)
    if (!t) return
    if (direction === 'request') t.request.bodySize = size
    else if (t.response) t.response.bodySize = size
    this.queueBodyGrowth(id)
  }

  /**
   * Append one body chunk to the base64 accumulation. `_totalLen` (the
   * declared content-length) is kept for call-signature compatibility but is
   * deliberately ignored: the capacity cap counts actual accumulated bytes.
   */
  appendBody(id: string, direction: 'request' | 'response', chunk: Buffer, _totalLen: number): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t) return
    if (direction === 'response' && !t.response) return
    if (this.usesDisk(id)) {
      const state = this.diskBodies?.append(id, direction, chunk)
      this.recordStorageState(id, direction)
      const message = direction === 'request' ? t.request : t.response!
      if (this.spilledPreviews.has(`${id}:${direction}`)) { message.bodySize = state?.bytes ?? message.bodySize + chunk.length; this.queueBodyGrowth(id); return }
      const existing = message.body ? Buffer.from(message.body, 'base64') : Buffer.alloc(0)
      const accepted = chunk.subarray(0, Math.max(0, this.previewBytes - existing.length))
      const body = accepted.length ? Buffer.concat([existing, accepted]) : existing
      const previous = message.body?.length ?? 0
      message.body = body.length ? body.toString('base64') : undefined
      message.bodySize = state?.bytes ?? message.bodySize + chunk.length
      this.storedB64 += (message.body?.length ?? 0) - previous
      this.queueBodyGrowth(id)
      this.enforceCaptureBudget()
      return
    }
    let carry = this.bodyCarry.get(id)
    if (!carry) {
      carry = { request: { prefix: '', tail: Buffer.alloc(0), size: 0 }, response: { prefix: '', tail: Buffer.alloc(0), size: 0 } }
      this.bodyCarry.set(id, carry)
    }
    const entry = carry[direction]
    if (entry.size >= MAX_BODY_BYTES) {
      if (chunk.length) this.markBodyIncomplete(id, direction, 'Body exceeds the in-memory capture limit')
      return
    }
    // Encode losslessly: per-chunk base64 strings are only concatenable when the
    // accumulated bytes are 3-byte aligned, so non-aligned chunk boundaries used
    // to corrupt the stored body. Flush complete 3-byte groups into the prefix
    // and carry the 0-2 leftover bytes into the next chunk; the stored string is
    // (aligned-prefix base64) + (padded tail base64) == base64 of the exact
    // byte concatenation at every step.
    const pending = entry.tail.length > 0 ? Buffer.concat([entry.tail, chunk]) : chunk
    // Capacity caps the ACTUAL accumulated bytes (`_totalLen` is the declared
    // content-length and can lie): incoming chunks are truncated at the cap.
    // `pending` re-uses the 0-2 carried tail bytes already counted, so only
    // chunk bytes beyond the tail increment the size.
    const room = MAX_BODY_BYTES - entry.size // room for NEW chunk bytes
    const acceptedTotal = Math.min(pending.length, entry.tail.length + room)
    const accepted = pending.subarray(0, acceptedTotal)
    const acceptedBytes = acceptedTotal - entry.tail.length
    entry.size += acceptedBytes
    const alignedBytes = accepted.length - (accepted.length % 3)
    if (alignedBytes > 0) entry.prefix += accepted.subarray(0, alignedBytes).toString('base64')
    entry.tail = Buffer.from(accepted.subarray(alignedBytes)) // copy: caller buffers are transient
    const encoded = entry.tail.length > 0 ? entry.prefix + entry.tail.toString('base64') : entry.prefix
    // the base64 string rests on the transaction: track its size (replacing
    // the previous value) in the capture budget
    const prevLen = direction === 'request' ? (t.request.body?.length ?? 0) : (t.response?.body?.length ?? 0)
    if (direction === 'request') {
      t.request.body = encoded
      t.request.bodySize = entry.size
    } else {
      t.response!.body = encoded
      t.response!.bodySize = entry.size
    }
    this.storedB64 += encoded.length - prevLen
    if (chunk.length > room) this.markBodyIncomplete(id, direction, 'Body exceeds the in-memory capture limit')
    this.queueBodyGrowth(id)
    this.enforceCaptureBudget()
  }

  /* ---------------------------------------------------------------- */
  /* Raw streaming capture: chunks accumulate as raw bytes (base64     */
  /* concatenation is only valid on 3-byte-aligned chunks, so the      */
  /* encode happens once at finish). Mid-stream reads compose on the   */
  /* fly via getDetail().                                              */
  /* ---------------------------------------------------------------- */

  beginRawBody(id: string): void {
    // Only live transactions get an accumulator: a transaction removed while
    // its socket was still streaming used to silently recreate one here that
    // nothing would ever clean up.
    if (!this.transactions.has(id)) return
    if (!this.rawBodies.has(id)) this.rawBodies.set(id, { request: { chunks: [], size: 0 }, response: { chunks: [], size: 0 } })
  }

  appendRawBody(id: string, direction: 'request' | 'response', chunk: Buffer): void {
    if (!this.canCapture(id)) return
    const t = this.transactions.get(id)
    if (!t) return
    if (this.usesDisk(id)) {
      this.diskBodies?.append(id, direction, chunk)
      this.recordStorageState(id, direction)
      if (this.spilledPreviews.has(`${id}:${direction}`)) {
        const size = this.storageState(id, direction)?.bytes
        if (size !== undefined) { if (direction === 'request') t.request.bodySize = size; else if (t.response) t.response.bodySize = size }
        this.queueBodyGrowth(id); return
      }
    }
    let acc = this.rawBodies.get(id)
    if (!acc) {
      acc = { request: { chunks: [], size: 0 }, response: { chunks: [], size: 0 } }
      this.rawBodies.set(id, acc)
    }
    const side = acc[direction]
    const limit = this.usesDisk(id) ? this.previewBytes : MAX_BODY_BYTES
    if (side.size >= limit) {
      if (!this.usesDisk(id) && chunk.length) this.markBodyIncomplete(id, direction, 'Body exceeds the in-memory capture limit')
      const size = this.storageState(id, direction)?.bytes
      if (size !== undefined) { if (direction === 'request') t.request.bodySize = size; else if (t.response) t.response.bodySize = size }
      this.queueBodyGrowth(id); return
    }
    const remaining = limit - side.size
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
    side.chunks.push(Buffer.from(slice)) // copy: caller buffers are transient
    side.size += slice.length
    this.rawBudget += slice.length
    const capturedSize = this.storageState(id, direction)?.bytes ?? side.size
    if (direction === 'request') t.request.bodySize = capturedSize
    else if (t.response) t.response.bodySize = capturedSize
    if (!this.usesDisk(id) && chunk.length > remaining) this.markBodyIncomplete(id, direction, 'Body exceeds the in-memory capture limit')
    this.queueBodyGrowth(id)
    this.enforceCaptureBudget()
  }

  finishRawBody(id: string, direction: 'request' | 'response'): void {
    const t = this.transactions.get(id)
    const acc = this.rawBodies.get(id)
    if (!t || !acc) return
    const data = Buffer.concat(acc[direction].chunks)
    const b64 = data.length > 0 ? data.toString('base64') : undefined
    if (direction === 'request') {
      t.request.body = b64
      t.request.bodySize = this.storageState(id, direction)?.bytes ?? acc.request.size
    } else if (t.response) {
      t.response.body = b64
      t.response.bodySize = this.storageState(id, direction)?.bytes ?? acc.response.size
      t.response.incomplete = t.response.bodyStorage?.complete === false
    }
    // the raw chunks are freed but the base64 string now rests on the
    // transaction — move the cost between budget ledgers (raw -> stored)
    this.rawBudget -= acc[direction].size
    this.storedB64 += b64?.length ?? 0
    acc[direction] = { chunks: [], size: 0 }
    this.queueRow(id)
    this.enforceCaptureBudget()
  }

  discardRawBody(id: string): void {
    this.dropRaw(id)
  }

  /** Transaction with raw (in-flight) bodies composed into base64. */
  getDetail(id: string): Transaction | undefined {
    const t = this.transactions.get(id)
    if (!t) return undefined
    const acc = this.rawBodies.get(id)
    if (!acc && !this.diskBodies) return t
    const clone: Transaction = { ...t, request: { ...t.request } }
    if (acc && acc.request.chunks.length > 0) {
      const data = Buffer.concat(acc.request.chunks)
      clone.request.body = data.toString('base64')
      clone.request.bodySize = this.storageState(id, 'request')?.bytes ?? acc.request.size
    }
    if (t.response) {
      clone.response = { ...t.response }
      if (acc && acc.response.chunks.length > 0) {
        const data = Buffer.concat(acc.response.chunks)
        clone.response.body = data.toString('base64')
        clone.response.bodySize = this.storageState(id, 'response')?.bytes ?? acc.response.size
      }
    }
    if (this.diskBodies) {
      for (const direction of ['request', 'response'] as const) {
        const message = direction === 'request' ? clone.request : clone.response
        if (!message || message.body) continue
        try { const prefix = this.diskBodies.readPrefix(id, direction, this.previewBytes); if (prefix?.length) message.body = prefix.toString('base64') }
        catch (error) { this.appendNote(id, `Capture body could not be read: ${(error as Error).message}`) }
      }
    }
    return clone
  }

  /** Release raw buffers + budget when a transaction is removed/evicted. */
  private dropRaw(id: string): void {
    const acc = this.rawBodies.get(id)
    if (acc) this.rawBudget -= acc.request.size + acc.response.size
    this.rawBodies.delete(id)
    this.bodyCarry.delete(id)
    this.streamTotal -= this.streamBytes.get(id) ?? 0
    this.streamBytes.delete(id)
    this.streamCapNoted.delete(id)
  }

  clear(keepComments: boolean): void {
    const kept = new Map<string, Transaction>()
    {
      for (const id of this.order) {
        const t = this.transactions.get(id)
        if (t && (t.saved || keepComments && (t.comment || t.pinned))) kept.set(id, t)
      }
    }
    this.transactions = kept
    this.diskTransactions = new Set([...this.diskTransactions].filter(id => kept.has(id)))
    this.explicitTransactions = new Set([...this.explicitTransactions].filter(id => kept.has(id)))
    this.suspendedTransactions = new Set([...this.suspendedTransactions].filter(id => kept.has(id)))
    this.order = [...kept.keys()]
    this.diskBodies?.clearExcept(new Set(this.order))
    this.storageErrors.clear()
    this.spilledPreviews = new Set([...this.spilledPreviews].filter((key) => kept.has(key.slice(0, key.lastIndexOf(':')))))
    this.pendingRows.clear()
    this.pendingBodyDirty.clear()
    // budgets reflect what survived the clear (kept rows may still hold bodies)
    this.rawBudget = 0
    this.storedB64 = 0
    for (const t of kept.values()) {
      this.storedB64 += (t.request.body?.length ?? 0) + (t.response?.body?.length ?? 0)
    }
    this.rawBodies.clear()
    this.bodyCarry.clear()
    this.streamBytes.clear()
    this.streamTotal = 0
    for (const [id, t] of kept) {
      const bytes = (t.wsFrames ?? []).reduce((n, frame) => n + frame.data.length, 0) +
        (t.grpcMessages ?? []).reduce((n, message) => n + message.data.length, 0)
      if (bytes) { this.streamBytes.set(id, bytes); this.streamTotal += bytes }
    }
    this.streamCapNoted.clear()
    // stale cached search results reference removed ids — invalidate now
    this.searchCache.clear()
    this.detailVersions.clear()
    this.dataVersion++
    this.sink.reset()
    if (kept.size) {
      for (const id of this.order) this.queueRow(id)
    }
  }

  /** Remove a single transaction */
  remove(id: string): void {
    this.removeTransactions([id])
    this.dataVersion++
  }

  /** Shared removal bookkeeping: store + order + pending flush + raw buffers. */
  private removeTransactions(removed: string[]): void {
    if (removed.length === 0) return
    const removedSet = new Set(removed)
    this.order = this.order.filter((x) => !removedSet.has(x))
    for (const id of removed) {
      const t = this.transactions.get(id)
      if (t) {
        this.storedB64 -= (t.request.body?.length ?? 0) + (t.response?.body?.length ?? 0)
      }
      this.transactions.delete(id)
      this.diskTransactions.delete(id)
      this.explicitTransactions.delete(id)
      this.suspendedTransactions.delete(id)
      this.detailVersions.delete(id)
      // evicted/deleted rows must not ride the next flush batch: pending
      // snapshots used to resurrect just-removed rows in the renderer
      this.pendingRows.delete(id)
      this.pendingBodyDirty.delete(id)
      this.dropRaw(id)
      this.diskBodies?.remove(id)
      this.storageErrors.delete(`${id}:request`)
      this.storageErrors.delete(`${id}:response`)
      this.spilledPreviews.delete(`${id}:request`)
      this.spilledPreviews.delete(`${id}:response`)
    }
    this.sink.removed(removed)
  }

  private evictIfNeeded(excludeId?: string): void {
    if (this.order.length <= this.maxTransactions) return
    const excess = this.order.length - this.maxTransactions
    // Capacity eviction exempts rows the UI protects (pinned / saved / commented —
    // the same predicate clear(keepComments) uses): only the oldest unprotected
    // rows are dropped, and the transaction currently being created is never a
    // candidate. When every row is protected the store temporarily exceeds
    // MAX_TRANSACTIONS rather than losing user-marked traffic.
    const removed: string[] = []
    for (const id of this.order) {
      if (removed.length >= excess) break
      if (id === excludeId) continue
      const t = this.transactions.get(id)
      if (t && (t.comment || t.pinned || t.saved)) continue
      removed.push(id)
    }
    this.removeTransactions(removed)
  }

  /** Memory-pressure cleanup never removes active or user-marked requests. */
  cleanupCompleted(): number {
    const eligible = this.order.filter((id) => {
      const t = this.transactions.get(id)
      return t && (t.state === 'complete' || t.state === 'failure') && !t.pinned && !t.saved && !t.comment
    })
    const removed = eligible.slice(0, Math.ceil(eligible.length / 2))
    this.removeTransactions(removed)
    return removed.length
  }

  /**
   * Capture byte budget: raw accumulators + stored base64 bodies + WS/gRPC
   * payloads across all transactions must stay under MAX_CAPTURE_BUDGET; the
   * oldest unprotected rows are evicted until the budget halves. The stored
   * total is re-derived exactly here because incremental deltas can drift
   * (some relay paths assign bodies directly onto the transaction).
   */
  private enforceCaptureBudget(): void {
    if (this.rawBudget + this.storedB64 + this.streamTotal <= MAX_CAPTURE_BUDGET) return
    // Disk-backed bodies do not require retaining every preview in memory.
    // Drop only reloadable copies; metadata and the complete disk body survive.
    if (this.diskBodies) {
      for (const id of this.order) {
        if (this.rawBudget + this.storedB64 + this.streamTotal <= MAX_CAPTURE_BUDGET / 2) break
        const t = this.transactions.get(id)
        if (!t) continue
        for (const direction of ['request', 'response'] as const) {
          const message = direction === 'request' ? t.request : t.response
          if (!message || !this.storageState(id, direction)?.complete) continue
          this.storedB64 -= message.body?.length ?? 0
          message.body = undefined
          this.spilledPreviews.add(`${id}:${direction}`)
          const raw = this.rawBodies.get(id)?.[direction]
          if (raw) { this.rawBudget -= raw.size; raw.chunks = []; raw.size = 0 }
        }
      }
      if (this.rawBudget + this.storedB64 + this.streamTotal <= MAX_CAPTURE_BUDGET) return
    }
    let exactStored = 0
    for (const id of this.order) {
      const t = this.transactions.get(id)
      if (!t) continue
      exactStored += (t.request.body?.length ?? 0) + (t.response?.body?.length ?? 0)
    }
    this.storedB64 = exactStored
    if (this.rawBudget + exactStored + this.streamTotal <= MAX_CAPTURE_BUDGET) return
    const excess = this.rawBudget + exactStored + this.streamTotal - MAX_CAPTURE_BUDGET / 2
    let acc = 0
    const removed: string[] = []
    for (const id of this.order) {
      if (acc >= excess) break
      const t = this.transactions.get(id)
      if (!t || t.comment || t.pinned || t.saved) continue
      const rb = this.rawBodies.get(id)
      const cost =
        (rb ? rb.request.size + rb.response.size : 0) +
        (t.request.body?.length ?? 0) +
        (t.response?.body?.length ?? 0) +
        (this.streamBytes.get(id) ?? 0)
      if (cost === 0) continue // evicting capture-free rows does not free budget
      removed.push(id)
      acc += cost
    }
    this.removeTransactions(removed)
  }

  private queueRow(id: string, force = false): void {
    if (!force && !this.recording && !this.explicitTransactions.has(id)) return
    if (this.transactions.get(id)?.hidden) return
    const t = this.transactions.get(id)
    if (!t) return
    this.dataVersion++
    this.detailVersions.set(id, this.detailVersion(id) + 1)
    this.pendingRows.set(id, toRow(t))
    this.pendingBodyDirty.delete(id) // full snapshot supersedes the body-only mark
    this.scheduleFlush()
  }

  /**
   * Body-growth merge path: when the row is already pending in this batch the
   * chunk only sets a dirty flag and flush() serializes the latest state once;
   * otherwise the row's first appearance is snapshotted here so every batch
   * still carries the newest bodySize (test_big_body's waitForRow contract).
   */
  private queueBodyGrowth(id: string): void {
    if (!this.canCapture(id)) return
    if (this.transactions.get(id)?.hidden) return
    const t = this.transactions.get(id)
    if (!t) return
    this.dataVersion++
    this.detailVersions.set(id, this.detailVersion(id) + 1)
    if (!this.pendingRows.has(id)) this.pendingRows.set(id, toRow(t))
    else this.pendingBodyDirty.add(id)
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 40)
      this.flushTimer.unref?.()
    }
  }

  /**
   * Engine-side filter search: body / header.<name> / query.<name> clauses
   * (rows pushed to the UI carry no bodies, so these evaluate against the
   * full store; results cached per clause-set+version). Async with periodic
   * event-loop yields — the old synchronous full-store scan stalled the proxy
   * event loop for hundreds of ms on large stores.
   *
   * The scan yields to the event loop, so data can change underneath it (e.g.
   * clear()). Results captured under a NEWER version than the scan started
   * with used to be cached as fresh and kept serving stale ids — the version
   * is recorded when the scan starts and a changed store triggers a bounded
   * rescan; only a scan that ran against a quiescent store is cached.
   */
  async filterSearch(clauses: FilterSearchClause[]): Promise<FilterSearchResult[]> {
    if (clauses.length === 0) return []
    const cacheKey = JSON.stringify(clauses)
    const cached = this.searchCache.get(cacheKey)
    if (cached && cached.version === this.dataVersion) return cached.results
    for (let attempt = 0; ; attempt++) {
      const startVersion = this.dataVersion
      const results: FilterSearchResult[] = []
      for (const c of clauses) {
        results.push({ key: JSON.stringify(c), ids: await this.searchClause(c) })
      }
      if (this.dataVersion === startVersion) {
        if (this.searchCache.size > 50) this.searchCache.clear()
        this.searchCache.set(cacheKey, { version: startVersion, results })
        return results
      }
      if (attempt >= 4) {
        // store keeps churning (steady traffic): return the last scan without
        // caching it — the renderer re-runs searches as traffic settles
        return results
      }
    }
  }

  private async searchClause(c: FilterSearchClause): Promise<string[]> {
    const ids: string[] = []
    let scanned = 0
    let yieldedAt = performance.now()
    for (const id of this.order) {
      const t = this.transactions.get(id)
      if (!t) continue
      if (++scanned % SEARCH_YIELD_EVERY === 0 || performance.now() - yieldedAt > 8) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        yieldedAt = performance.now()
      }
      if (c.field === 'requestbody' || c.field === 'responsebody') {
        if (await this.matchBodySearch(t, [c.field === 'requestbody' ? 'request' : 'response'], c.op, c.value)) ids.push(id)
      } else if (c.field === 'requestheaders' || c.field === 'responseheaders') {
        const headers = c.field === 'requestheaders' ? t.request.headers : t.response?.headers ?? []
        if (matchSearchStr(headers.map((h) => h.name + ': ' + h.value).join('\n'), c.op, c.value)) ids.push(id)
      } else if (c.field === 'body') {
        if (await this.matchBodySearch(t, ['request', 'response'], c.op, c.value)) ids.push(id)
      } else if (c.field.startsWith('header.')) {
        const name = c.field.slice(7)
        const found = headerEntryValue(t.request.headers, name) ?? headerEntryValue(t.response?.headers, name)
        if (matchSearchStr(found ?? '', c.op, c.value)) ids.push(id)
      } else if (c.field.startsWith('query.')) {
        const q = parseQueryParams(t.request.path)
        if (matchSearchStr(q[c.field.slice(6)] ?? '', c.op, c.value)) ids.push(id)
      }
    }
    return ids
  }

  private async *bodySearchChunks(t: Transaction, sides: ('request' | 'response')[]): AsyncGenerator<string> {
    for (const [index, side] of sides.entries()) {
      if (index) yield '\n'
      const message = (this.getDetail(t.id) ?? t)[side]
      if (message?.bodyStorage?.complete === false) throw new Error(`Cannot search the full ${side} body: ${message.bodyStorage.error ?? 'capture is incomplete'}`)
      if (this.storageState(t.id, side)) {
        // Response capture is already decoded. Uploaded compressed requests
        // use the bounded decoder; ordinary large bodies are searched as streams.
        const encoding = side === 'request' ? headerEntryValue(message?.headers, 'content-encoding') : undefined
        if (encoding) {
          const bytes = await this.diskBodies!.read(t.id, side)
          if (bytes) yield (await decodeBodyAsync(encoding, bytes)).toString('utf8').toLowerCase()
        } else {
          const decoder = new TextDecoder()
          for await (const bytes of this.diskBodies!.readChunks(t.id, side)) yield decoder.decode(bytes, { stream: true }).toLowerCase()
          yield decoder.decode().toLowerCase()
        }
      } else yield await this.bodySearchText(message?.body, headerEntryValue(message?.headers, 'content-encoding'))
    }
  }

  private async matchBodySearch(t: Transaction, sides: ('request' | 'response')[], op: string, needle: string): Promise<boolean> {
    const n = needle.toLowerCase()
    if (op === 'contains' || op === '!contains') {
      if (!n) return op === 'contains'
      let tail = ''
      for await (const text of this.bodySearchChunks(t, sides)) {
        const joined = tail + text
        if (joined.includes(n)) return op === 'contains'
        tail = joined.slice(-Math.max(0, n.length - 1))
        if (n.length === 1) tail = ''
      }
      return op === '!contains'
    }
    if (op === '=' || op === '!=') {
      let offset = 0
      for await (const text of this.bodySearchChunks(t, sides)) {
        if (text !== n.slice(offset, offset + text.length)) return op === '!='
        offset += text.length
      }
      return op === '=' ? offset === n.length : offset !== n.length
    }
    let text = ''
    for await (const chunk of this.bodySearchChunks(t, sides)) {
      if (text.length + chunk.length > 32 * 1024 * 1024) throw new Error('Regex body search exceeds 32 MiB; use a contains filter for streaming full-body searches')
      text += chunk
    }
    return matchSearchStr(text, op, n)
  }

  private async bodySearchText(b64: string | undefined, contentEncoding?: string): Promise<string> {
    if (!b64) return ''
    const raw = Buffer.from(b64, 'base64')
    const data = contentEncoding ? await decodeBodyAsync(contentEncoding, raw) : raw
    return data.toString('utf8').toLowerCase()
  }

  private flush(): void {
    this.flushTimer = null
    if (this.pendingRows.size === 0) return
    // Collapse per-chunk body-growth marks into one fresh snapshot per row.
    if (this.pendingBodyDirty.size > 0) {
      for (const id of this.pendingBodyDirty) {
        const t = this.transactions.get(id)
        if (t) this.pendingRows.set(id, toRow(t))
      }
      this.pendingBodyDirty.clear()
    }
    const rows = [...this.pendingRows.values()]
    this.pendingRows.clear()
    this.sink.rowsBatch(rows)
  }
}

export function toRow(t: Transaction): TrafficRow {
  return {
    id: t.id,
    seq: t.seq,
    state: t.state,
    request: {
      method: t.request.method,
      path: t.request.path,
      scheme: t.request.scheme,
      host: t.request.host,
      port: t.request.port,
      httpVersion: t.request.httpVersion,
      headers: t.request.headers,
      bodySize: t.request.bodySize,
      ...(t.request.bodyStorage ? { bodyStorage: t.request.bodyStorage } : {})
    },
    response: t.response
      ? { status: t.response.status, statusMessage: t.response.statusMessage, httpVersion: t.response.httpVersion, headers: t.response.headers, bodySize: t.response.bodySize, incomplete: t.response.incomplete, ...(t.response.bodyStorage ? { bodyStorage: t.response.bodyStorage } : {}) }
      : undefined,
    responseStatus: t.response?.status,
    responseIncomplete: t.response?.incomplete,
    client: t.client
      ? {
          processName: t.client.processName,
          pid: t.client.pid,
          displayName: t.client.displayName,
          bundleId: t.client.bundleId
        }
      : undefined,
    startedAt: t.startedAt,
    duration: t.duration,
    comment: t.comment,
    highlight: t.highlight,
    strike: t.strike,
    pinned: t.pinned,
    saved: t.saved,
    edited: t.edited,
    tools: t.tools,
    contentType: t.contentType
  }
}

function headerEntryValue(entries: HeaderEntry[] | undefined, name: string): string | undefined {
  const lower = name.toLowerCase()
  return entries?.find((h) => h.name.toLowerCase() === lower)?.value
}

/** URL query-string parser (tolerant of malformed percent-encoding). The
 * fragment (`#hash`) is stripped before parsing — it is not part of the query. */
export function parseQueryParams(path: string): Record<string, string> {
  const qi = path.indexOf('?')
  if (qi < 0) return {}
  let qs = path.slice(qi + 1)
  const hash = qs.indexOf('#')
  if (hash >= 0) qs = qs.slice(0, hash)
  const out: Record<string, string> = {}
  for (const pair of qs.split('&')) {
    if (!pair) continue
    const eq = pair.indexOf('=')
    let k = eq >= 0 ? pair.slice(0, eq) : pair
    let v = eq >= 0 ? pair.slice(eq + 1) : ''
    try {
      k = decodeURIComponent(k)
      v = decodeURIComponent(v.replace(/\+/g, ' '))
    } catch {
      /* keep raw on malformed escapes */
    }
    out[k] = v
  }
  return out
}

/** String matcher mirroring the renderer filter ops (both sides lowercased). */
function matchSearchStr(hay: string, op: string, needle: string): boolean {
  const h = hay.toLowerCase()
  const n = needle.toLowerCase()
  switch (op) {
    case '=':
      return h === n
    case '!=':
      return h !== n
    case 'contains':
      return h.includes(n)
    case '!contains':
      return !h.includes(n)
    case '=~':
    case '!~': {
      let re: RegExp
      try {
        re = new RegExp(n, 'i')
      } catch {
        return false
      }
      return op === '=~' ? re.test(hay) : !re.test(hay)
    }
    default:
      return false
  }
}
