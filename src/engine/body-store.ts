import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'

type Direction = 'request' | 'response'
interface StoredBody { file: string; bytes: number; received: number; error?: string }
export interface StoredBodyState {
  diskBacked: boolean
  bytes: number
  capturedBytes: number
  complete: boolean
  previewTruncated: boolean
  error?: string
}

/** Owns only its newly-created session directory. Body paths never cross IPC. */
export class DiskBodyStore {
  private entries = new Map<string, StoredBody>()
  private used = 0
  private readonly sessionDir: string

  constructor(directory: string, private limit = 4 * 1024 * 1024 * 1024) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.cleanOrphanedSessions(directory)
    this.sessionDir = fs.mkdtempSync(path.join(directory, 'session-'))
    fs.writeFileSync(path.join(this.sessionDir, 'owner.json'), JSON.stringify({ owner: 'OpenProxymanCaptureBodyStore', pid: process.pid }), { mode: 0o600 })
  }

  private cleanOrphanedSessions(directory: string): void {
    const root = path.resolve(directory)
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^session-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
      const candidate = path.resolve(root, entry.name)
      if (!candidate.startsWith(root + path.sep)) continue
      try {
        const marker = JSON.parse(fs.readFileSync(path.join(candidate, 'owner.json'), 'utf8'))
        if (marker.owner !== 'OpenProxymanCaptureBodyStore' || !Number.isSafeInteger(marker.pid) || marker.pid < 1) continue
        let alive = true
        try { process.kill(marker.pid, 0) } catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH' }
        if (alive) continue
        const files = fs.readdirSync(candidate)
        if (files.some(name => name !== 'owner.json' && !/^[a-f0-9]{64}\.body$/.test(name))) continue
        // Only delete known owned leaves; never recurse or follow a directory.
        for (const name of files) if (fs.lstatSync(path.join(candidate, name)).isFile()) fs.unlinkSync(path.join(candidate, name))
        fs.rmdirSync(candidate)
      } catch { /* ambiguous ownership, active/locked file or filesystem error: leave untouched */ }
    }
  }

  setLimit(bytes: number): void { if (Number.isSafeInteger(bytes) && bytes > 0) this.limit = bytes }
  markIncomplete(id: string, direction: Direction, error: string): void { this.item(id, direction).error = error }
  private key(id: string, direction: Direction): string { return `${id}:${direction}` }
  private item(id: string, direction: Direction): StoredBody {
    const key = this.key(id, direction)
    let item = this.entries.get(key)
    if (!item) {
      item = { file: path.join(this.sessionDir, crypto.randomBytes(32).toString('hex') + '.body'), bytes: 0, received: 0 }
      this.entries.set(key, item)
    }
    return item
  }

  append(id: string, direction: Direction, chunk: Buffer): StoredBodyState {
    const item = this.item(id, direction)
    item.received += chunk.length
    if (!item.error && chunk.length > 0) {
      if (this.used + chunk.length > this.limit) item.error = `Capture disk budget exceeded (${this.limit} bytes); body export is incomplete`
      else {
        try {
          // Writes are synchronous in the isolated proxy process: no queue of
          // retained Buffer chunks can grow without bound if storage is slow.
          fs.appendFileSync(item.file, chunk, { mode: 0o600 })
          item.bytes += chunk.length
          this.used += chunk.length
        } catch (error) {
          // A failing write may already have persisted a prefix (for example
          // ENOSPC). Charge those bytes even though the export is now refused.
          try { const actual = fs.statSync(item.file).size; this.used += Math.max(0, actual - item.bytes); item.bytes = actual } catch { /* no file was created */ }
          item.error = `Capture body could not be written: ${(error as Error).message}`
        }
      }
    }
    return this.state(id, direction)!
  }

  replace(id: string, direction: Direction, bytes: Buffer): StoredBodyState {
    this.removeSide(id, direction)
    return this.append(id, direction, bytes)
  }

  state(id: string, direction: Direction, previewBytes = Number.MAX_SAFE_INTEGER): StoredBodyState | undefined {
    const item = this.entries.get(this.key(id, direction))
    if (!item) return undefined
    return { diskBacked: true, bytes: item.received, capturedBytes: item.bytes, complete: !item.error && item.bytes === item.received, previewTruncated: item.bytes > previewBytes, ...(item.error ? { error: item.error } : {}) }
  }

  async read(id: string, direction: Direction): Promise<Buffer | undefined> {
    const item = this.entries.get(this.key(id, direction))
    if (!item) return undefined
    if (item.error || item.bytes !== item.received) throw new Error(item.error || 'Captured body is incomplete')
    if (!item.bytes) return Buffer.alloc(0)
    return fs.promises.readFile(item.file)
  }

  /** Full-body searches stream from disk instead of loading every body into memory. */
  async *readChunks(id: string, direction: Direction): AsyncGenerator<Buffer> {
    const item = this.entries.get(this.key(id, direction))
    if (!item?.bytes) return
    for await (const chunk of fs.createReadStream(item.file, { highWaterMark: 64 * 1024 })) yield chunk as Buffer
  }

  readPrefix(id: string, direction: Direction, maxBytes: number): Buffer | undefined {
    const item = this.entries.get(this.key(id, direction))
    if (!item) return undefined
    if (!item.bytes) return Buffer.alloc(0)
    const bytes = Buffer.alloc(Math.min(maxBytes, item.bytes))
    const fd = fs.openSync(item.file, 'r')
    try { const size = fs.readSync(fd, bytes, 0, bytes.length, 0); return bytes.subarray(0, size) }
    finally { fs.closeSync(fd) }
  }

  private removeSide(id: string, direction: Direction): void {
    const key = this.key(id, direction), item = this.entries.get(key)
    if (!item) return
    let removed = false
    try { fs.rmSync(item.file, { force: true }); removed = true } catch { /* failed cleanup remains charged to this session's disk quota */ }
    if (removed) this.used = Math.max(0, this.used - item.bytes)
    this.entries.delete(key)
  }

  remove(id: string): void { this.removeSide(id, 'request'); this.removeSide(id, 'response') }
  clearExcept(ids: Set<string>): void {
    for (const key of [...this.entries.keys()]) {
      const split = key.lastIndexOf(':')
      const id = key.slice(0, split)
      if (!ids.has(id)) this.remove(id)
    }
  }
  dispose(): void {
    this.clearExcept(new Set())
    // No recursive deletion: only this owned empty session directory is removed.
    try { const files = fs.readdirSync(this.sessionDir); if (files.length === 1 && files[0] === 'owner.json') fs.unlinkSync(path.join(this.sessionDir, 'owner.json')); fs.rmdirSync(this.sessionDir) } catch { /* files with a cleanup error remain on disk */ }
  }
}
