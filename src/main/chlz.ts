// Charles CHLZ session-file import (File → Open File *.chlz).
// CHLZ is a ZIP whose top-level entries are named `<n>-<file>`:
//   <n>-meta.json  stream metadata JSON
//   <n>-req.*      raw request body
//   <n>-res.*      raw response body
// Entries that fail to parse are skipped individually; the session is
// rebuilt ordered by the numeric prefix. Path-traversal entry names are
// rejected outright (zip-slip guard).
import * as zlib from 'node:zlib'
import type { Transaction, HeaderEntry } from '@shared/protocol'

export class UnsafeEntryError extends Error {}

interface ZipEntry {
  name: string
  data: Buffer
}

/** Minimal ZIP reader (stored + deflate; no zip64, no encryption). */
export function readZipEntries(buf: Buffer): ZipEntry[] {
  const EOCD_SIG = 0x06054b50
  const CEN_SIG = 0x02014b50
  const LFH_SIG = 0x04034b50
  // locate End Of Central Directory (comment can be up to 64KiB)
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65557; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('not a zip archive (no end-of-central-directory)')
  const entryCount = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []
  let pos = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CEN_SIG) break
    const flags = buf.readUInt16LE(pos + 8)
    const method = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const lfhOffset = buf.readUInt32LE(pos + 42)
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    if (flags & 0x1) continue // encrypted: skip
    if (lfhOffset + 30 > buf.length || buf.readUInt32LE(lfhOffset) !== LFH_SIG) continue
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26)
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28)
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen
    if (dataStart + compressedSize > buf.length) continue
    const raw = buf.slice(dataStart, dataStart + compressedSize)
    let data: Buffer
    if (method === 0) data = raw
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw)
      } catch {
        continue
      }
    } else continue // unsupported compression
    entries.push({ name, data })
  }
  return entries
}

/** Reject absolute paths, drive letters and traversal segments (zip-slip). */
function assertSafeEntryName(name: string): void {
  if (/^[a-zA-Z]:/.test(name) || name.startsWith('/') || name.startsWith('\\')) {
    throw new UnsafeEntryError(`Unsafe CHLZ archive entry: ${name}`)
  }
  if (name.split(/[/\\]/).includes('..')) {
    throw new UnsafeEntryError(`Unsafe CHLZ archive entry: ${name}`)
  }
}

interface ChlzHeader {
  firstLine?: string
  headers?: unknown
}
interface ChlzMeta {
  scheme?: string
  host?: string
  actualPort?: number
  clientAddress?: string
  clientPort?: number
  remoteAddress?: string
  protocolVersion?: string
  times?: { start?: number }
  request?: {
    header?: ChlzHeader
    body?: unknown
    bodyBytes?: unknown
  }
  response?: {
    status?: unknown
    header?: ChlzHeader
    body?: unknown
    bodyBytes?: unknown
    content?: unknown
  }
  query?: unknown
}

function headerEntries(raw: unknown): HeaderEntry[] {
  if (!Array.isArray(raw)) return []
  const out: HeaderEntry[] = []
  for (const h of raw) {
    if (Array.isArray(h) && h.length >= 2) out.push({ name: String(h[0]), value: String(h[1]) })
    else if (h && typeof h === 'object') {
      const o = h as Record<string, unknown>
      const name = o.name ?? o.key ?? o.Name
      const value = o.value ?? o.Value
      if (typeof name === 'string') out.push({ name, value: typeof value === 'string' ? value : String(value ?? '') })
    }
  }
  return out
}

function bodyToBase64(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    if (raw.length === 0) return undefined
    // heuristic: meta bodies that arrive as JSON strings are stored as-is
    return Buffer.from(raw, 'utf8').toString('base64')
  }
  if (Array.isArray(raw)) {
    // byte array
    return Buffer.from(raw.map((b) => Number(b) & 0xff)).toString('base64')
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    if (typeof o.base64 === 'string') return o.base64
    if (typeof o.text === 'string') return Buffer.from(o.text, 'utf8').toString('base64')
    return Buffer.from(JSON.stringify(raw), 'utf8').toString('base64')
  }
  return undefined
}

/** Build one Transaction from a CHLZ meta.json + bodies. Returns null to skip. */
export function buildTransaction(n: number, metaJson: string, reqBody: Buffer | null, resBody: Buffer | null): Transaction | null {
  let meta: ChlzMeta
  try {
    meta = JSON.parse(metaJson) as ChlzMeta
  } catch {
    return null
  }
  if (!meta.scheme || !meta.host || !Number.isInteger(meta.actualPort) || (meta.actualPort ?? 0) <= 0) return null

  const firstLine = meta.request?.header?.firstLine ?? ''
  const m = /^([A-Z-]+)\s+(\S+)\s+(HTTP\/[\d.]+)$/i.exec(firstLine.trim())
  let method = m?.[1]?.toUpperCase() ?? 'GET'
  let uri = m?.[2] ?? '/'
  let httpVersion = m?.[3]?.toLowerCase() ?? meta.protocolVersion?.toLowerCase() ?? 'http/1.1'
  // HTTP/2: pseudo headers carry method/path
  const headers = headerEntries(meta.request?.header?.headers)
  if (!m) {
    const pm = headers.find((h) => h.name.toLowerCase() === ':method')
    const pp = headers.find((h) => h.name.toLowerCase() === ':path')
    if (pm && pp) {
      method = pm.value.toUpperCase()
      uri = pp.value
      httpVersion = 'http/2'
    }
  }
  // absolute-form URI → split into host/port/path
  let path = uri
  const abs = /^https?:\/\/([^/:]+)(?::(\d+))?(\/.*)?$/i.exec(uri)
  if (abs) path = abs[3] ?? '/'
  // query entries append to the path when the URI carries none
  if (Array.isArray(meta.query) && !uri.includes('?')) {
    const qs = (meta.query as unknown[])
      .map((q) => {
        const o = (q ?? {}) as Record<string, unknown>
        const k = o.name ?? o.key
        if (typeof k !== 'string') return null
        return `${encodeURIComponent(k)}=${encodeURIComponent(String(o.value ?? ''))}`
      })
      .filter((s): s is string => s !== null)
      .join('&')
    if (qs) path = `${path}${path.includes('?') ? '&' : '?'}${qs}`
  }

  const startedAt = Number.isFinite(meta.times?.start) ? Number(meta.times?.start) : Date.now()
  const resHeaders = headerEntries(meta.response?.header?.headers)
  const resStatus = Number(meta.response?.status ?? 0) || 0
  const contentType =
    resHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value ??
    headers.find((h) => h.name.toLowerCase() === 'content-type')?.value

  const t: Transaction = {
    id: `chlz-${n}`,
    seq: n,
    state: 'complete',
    startedAt,
    completedAt: startedAt,
    duration: 0,
    contentType: contentType || undefined,
    remoteAddress: typeof meta.clientAddress === 'string' ? meta.clientAddress : undefined,
    request: {
      method,
      path,
      scheme: meta.scheme === 'https' ? 'https' : meta.scheme === 'wss' ? 'wss' : 'http',
      host: meta.host,
      port: meta.actualPort,
      httpVersion,
      headers,
      body: reqBody && reqBody.length > 0 ? reqBody.toString('base64') : undefined,
      bodySize: reqBody ? reqBody.length : 0
    },
    response: {
      status: resStatus,
      statusMessage: '',
      httpVersion: httpVersion.replace('h2', '2.0'),
      headers: resHeaders,
      body: resBody && resBody.length > 0 ? resBody.toString('base64') : undefined,
      bodySize: resBody ? resBody.length : 0
    }
  }
  return t
}

/** Convert a CHLZ archive buffer into transactions (bad entries skipped). */
export function chlzToTransactions(buf: Buffer): Transaction[] {
  const entries = readZipEntries(buf)
  const grouped = new Map<number, { meta?: string; req?: Buffer; res?: Buffer }>()
  for (const e of entries) {
    assertSafeEntryName(e.name)
    const m = /^(\d+)-([^/\\]+)$/.exec(e.name)
    if (!m) continue // nested / irrelevant entries ignored
    const n = parseInt(m[1], 10)
    const file = m[2]
    const slot = grouped.get(n) ?? {}
    if (file === 'meta.json') slot.meta = e.data.toString('utf8')
    else if (file.startsWith('req.')) slot.req = e.data
    else if (file.startsWith('res.')) slot.res = e.data
    grouped.set(n, slot)
  }
  const transactions: Transaction[] = []
  const indices = [...grouped.keys()].sort((a, b) => a - b)
  for (const n of indices) {
    const slot = grouped.get(n)!
    if (!slot.meta) continue
    try {
      const t = buildTransaction(n, slot.meta, slot.req ?? null, slot.res ?? null)
      if (t) transactions.push(t)
    } catch {
      // per-entry failures are skipped without interrupting the import
    }
  }
  return transactions
}
