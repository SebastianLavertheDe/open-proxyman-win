import { base64ToText, utf8ToBase64, base64ToBytes, utf8Length } from './base64'
// HAR 1.2 export/import + CSV export helpers (renderer side).
// File IO goes through the IPC bridge: api.saveSession (JSON.stringify) for HAR,
// api.writeFile (raw utf8) for CSV.
import type { Transaction, TrafficRow, HeaderEntry, RequestSummary } from './protocol'

/* ------------------------------- HAR types ------------------------------- */

export interface HarFile {
  log: HarLog
}

interface HarLog {
  version: string
  creator: { name: string; version: string }
  pages: HarPage[]
  entries: HarEntry[]
}

interface HarPage {
  startedDateTime: string
  id: string
  title: string
  pageTimings: { onContentLoad: number; onLoad: number }
}

interface HarEntry {
  startedDateTime: string
  time: number
  request: HarRequest
  response: HarResponse
  cache: Record<string, never>
  /** Proxyman parity: all phases -1 (unmeasured) */
  timings: HarTimings
  _openproxymanId?: string
  comment?: string
  /* Proxyman private underscore fields */
  _id?: string
  _name?: string
  _isIntercepted?: boolean
  _isHTTPS?: boolean
  _clientAddress?: string
  _clientPort?: number
  _serverPort?: number
  /** standard HAR field, populated from the remote address when known */
  serverIPAddress?: string
  _webSocketMessages?: HarWebSocketMessage[]
}

interface HarWebSocketMessage {
  data: string
  /** 'send' (from client) | 'receive' (from server) */
  type: 'send' | 'receive'
  /** unix seconds (float) */
  time: number
  opcode: number
  _scriptAction?: string
}

/** HAR 1.2 timings (all >= -1; ssl only meaningful for https). */
interface HarTimings {
  blocked: number
  dns: number
  connect: number
  send: number
  wait: number
  receive: number
  ssl?: number
}

interface HarHeader {
  name: string
  value: string
}

interface HarQueryString {
  name: string
  value: string
}

interface HarPostData {
  mimeType: string
  params: { name: string; value: string }[]
  text: string
  /** HAR extension: request postData has no standard binary encoding field. */
  _encoding?: 'base64'
}

interface HarRequest {
  method: string
  url: string
  httpVersion: string
  headers: HarHeader[]
  queryString: HarQueryString[]
  cookies: { name: string; value: string }[]
  headersSize: number
  bodySize: number
  postData?: HarPostData
}

interface HarContent {
  size: number
  mimeType: string
  text?: string
  /** OpenProxyman extension: 'utf8' when text is decoded, 'base64' when kept raw */
  encoding?: 'utf8' | 'base64'
}

interface HarResponse {
  status: number
  statusText: string
  httpVersion: string
  headers: HarHeader[]
  cookies: { name: string; value: string }[]
  redirectURL: string
  headersSize: number
  bodySize: number
  content: HarContent
}

/* ------------------------------- helpers ------------------------------- */

interface DecodedBody {
  text: string
  encoding: 'utf8' | 'base64'
}

/** base64 -> utf8; returns null when the payload does not look like text. */
function b64ToUtf8(b64: string): string | null {
  try {
    const text = base64ToText(b64)
    if (text.includes('\uFFFD')) return null
    return text
  } catch {
    return null
  }
}

function decodeBody(b64: string): DecodedBody {
  const text = b64ToUtf8(b64)
  return text !== null ? { text, encoding: 'utf8' } : { text: b64, encoding: 'base64' }
}

function utf8ToB64(text: string): string {
  return utf8ToBase64(text)
}

function headerValue(headers: HeaderEntry[], name: string): string | undefined {
  const lower = name.toLowerCase()
  return headers.find((h) => h.name.toLowerCase() === lower)?.value
}

/** Absolute request URL, tolerating tunnelled/relative paths. */
export function fullUrl(req: RequestSummary): string {
  if (/^https?:\/\//i.test(req.path)) return req.path
  const scheme =
    req.scheme === 'wss' || req.scheme === 'tunnel'
      ? 'https'
      : req.scheme === 'ws'
        ? 'http'
        : req.scheme === 'unknown'
          ? 'https'
          : req.scheme
  const defaultPort = scheme === 'https' ? 443 : 80
  const portPart = req.port && req.port !== defaultPort ? `:${req.port}` : ''
  const path = req.path.startsWith('/') ? req.path : `/${req.path}`
  return `${scheme}://${req.host}${portPart}${path}`
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

function parseQueryString(url: string): HarQueryString[] {
  const qIndex = url.indexOf('?')
  if (qIndex < 0) return []
  let query = url.slice(qIndex + 1)
  const hash = query.indexOf('#')
  if (hash >= 0) query = query.slice(0, hash)
  return query
    .split('&')
    .filter((p) => p.length > 0)
    .map((pair) => {
      const eq = pair.indexOf('=')
      if (eq < 0) return { name: decodeURIComponentSafe(pair), value: '' }
      return {
        name: decodeURIComponentSafe(pair.slice(0, eq)),
        value: decodeURIComponentSafe(pair.slice(eq + 1))
      }
    })
}

function toHarHttpVersion(v: string): string {
  if (!v) return 'HTTP/1.1'
  return v.startsWith('HTTP') ? v : `HTTP/${v}`
}

/** Cookie header -> HAR cookies array. */
function parseRequestCookies(headers: HeaderEntry[]): { name: string; value: string }[] {
  const raw = headerValue(headers, 'cookie')
  if (!raw) return []
  return raw
    .split(';')
    .map((p) => {
      const i = p.indexOf('=')
      return i > 0 ? { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() } : { name: p.trim(), value: '' }
    })
    .filter((c) => c.name.length > 0)
}

/** All Set-Cookie headers -> HAR cookies array (name=value only). */
function parseResponseCookies(headers: HeaderEntry[]): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = []
  for (const h of headers.filter((x) => x.name.toLowerCase() === 'set-cookie')) {
    const first = h.value.split(';')[0]
    const i = first.indexOf('=')
    if (i > 0) out.push({ name: first.slice(0, i).trim(), value: first.slice(i + 1).trim() })
  }
  return out
}


/* --------------------------------- export --------------------------------- */

/** Build a HAR 1.2 document from transactions. */
export function toHar(entries: Transaction[]): HarFile {
  const now = new Date().toISOString()
  // one page per unique host:port (Proxyman parity)
  const seen = new Map<string, HarPage>()
  for (const t of entries) {
    const key = `${t.request.host}:${t.request.port}`
    if (!seen.has(key)) {
      seen.set(key, {
        startedDateTime: now,
        id: key,
        title: `${t.request.scheme}://${t.request.host}${t.request.port ? ':' + t.request.port : ''}`,
        pageTimings: { onContentLoad: -1, onLoad: -1 }
      })
    }
  }
  return {
    log: {
      version: '1.2',
      creator: { name: 'OpenProxyman', version: '0.1.0' },
      pages: [...seen.values()],
      entries: entries.map(toHarEntry)
    }
  }
}

function toHarEntry(t: Transaction): HarEntry {
  const url = fullUrl(t.request)
  const startedDateTime = new Date(t.startedAt).toISOString()
  const time = t.duration ?? (t.completedAt ? Math.max(0, t.completedAt - t.startedAt) : 0)

  const request: HarRequest = {
    method: t.request.method,
    url,
    httpVersion: toHarHttpVersion(t.request.httpVersion),
    headers: t.request.headers.map((h) => ({ name: h.name, value: h.value })),
    queryString: parseQueryString(url),
    cookies: parseRequestCookies(t.request.headers),
    // Proxyman parity: headersSize is never measured
    headersSize: -1,
    bodySize: t.request.bodySize
  }
  if (t.request.body) {
    const decoded = decodeBody(t.request.body)
    request.postData = {
      mimeType: headerValue(t.request.headers, 'content-type') ?? 'application/octet-stream',
      params: [],
      text: decoded.text,
      ...(decoded.encoding === 'base64' ? { _encoding: 'base64' as const } : {})
    }
  }

  const resHeaders = t.response ? t.response.headers : []
  let decodedRes: DecodedBody | undefined
  if (t.response?.body) decodedRes = decodeBody(t.response.body)
  const response: HarResponse = {
    status: t.response?.status ?? 0,
    statusText: t.response?.statusMessage ?? '',
    httpVersion: toHarHttpVersion(t.response?.httpVersion ?? 'HTTP/1.1'),
    headers: resHeaders.map((h) => ({ name: h.name, value: h.value })),
    cookies: parseResponseCookies(resHeaders),
    redirectURL: headerValue(resHeaders, 'location') ?? '',
    headersSize: -1,
    bodySize: t.response?.bodySize ?? 0,
    content: {
      size: Math.max(0, t.response?.bodySize ?? 0),
      mimeType: t.contentType ?? headerValue(resHeaders, 'content-type') ?? 'application/octet-stream',
      text: decodedRes?.text,
      encoding: decodedRes?.encoding
    }
  }

  const isHTTPS = t.request.scheme === 'https' || t.request.scheme === 'wss' || t.request.scheme === 'tunnel'
  return {
    startedDateTime,
    time,
    request,
    response,
    cache: {},
    // Proxyman parity: every phase -1 (unmeasured)
    timings: { blocked: -1, dns: -1, connect: -1, send: -1, wait: -1, receive: -1, ssl: -1 },
    _openproxymanId: t.id,
    comment: t.comment,
    _id: t.id,
    _name: t.id,
    _isIntercepted: isHTTPS,
    _isHTTPS: isHTTPS,
    ...(t.remoteAddress ? { serverIPAddress: t.remoteAddress } : {}),
    ...(t.clientAddress ? { _clientAddress: t.clientAddress } : {}),
    _serverPort: t.request.port,
    ...(t.wsFrames && t.wsFrames.length > 0 ? { _webSocketMessages: t.wsFrames.map(wsHarMessage) } : {})
  }
}

/** WsFrameInfo → Proxyman `_webSocketMessages` entry. */
function wsHarMessage(f: { direction: string; opcode: number; data: string; timestamp?: number }): HarWebSocketMessage {
  const opcodeNames: Record<number, number> = { 1: 1, 2: 2, 8: 8, 9: 9, 10: 10 }
  let data: string
  if (f.opcode === 8) {
    // close: payload carries the code in its first two bytes (base64 here)
    let code = 1005
    try {
      const raw = base64ToBytes(f.data)
      if (raw.length >= 2) code = (raw[0] << 8) | raw[1]
    } catch {
      /* default */
    }
    data = `Close (code=${code})`
  } else if (f.opcode === 2) {
    data = f.data // already base64
  } else {
    try {
      data = base64ToText(f.data)
    } catch {
      data = f.data
    }
  }
  return {
    data,
    type: f.direction === 'send' ? 'send' : 'receive',
    time: (f.timestamp ?? Date.now()) / 1000,
    opcode: opcodeNames[f.opcode] ?? f.opcode
  }
}

/* --------------------------------- import --------------------------------- */

/**
 * Convert HAR entries into full transactions (bodies included) so imported
 * entries keep their detail views. Ids 'har-<index>', seq 1..n.
 */
export function parseHarTransactions(har: object): Transaction[] {
  const log = (har as { log?: { entries?: unknown } }).log
  const entries = Array.isArray(log?.entries) ? (log.entries as unknown[]) : []
  const transactions: Transaction[] = []
  entries.forEach((raw, i) => {
    const e = raw as Partial<HarEntry>
    const req = (e.request ?? {}) as Partial<HarRequest>
    const res = e.response as Partial<HarResponse> | undefined
    const url = typeof req.url === 'string' ? req.url : ''
    const parts = parseUrlParts(url)
    const resHeaders = toHeaderEntries(res?.headers)
    const reqText = typeof req.postData?.text === 'string' ? req.postData.text : undefined
    const resContent = res?.content as Partial<HarContent> | undefined
    const resText = typeof resContent?.text === 'string' ? resContent.text : undefined
    const resBodyB64 =
      resText !== undefined ? (resContent?.encoding === 'base64' ? resText : utf8ToB64(resText)) : undefined

    const t: Transaction = {
      id: `har-${i}`,
      seq: i + 1,
      state: 'complete',
      startedAt: Date.parse(typeof e.startedDateTime === 'string' ? e.startedDateTime : '') || Date.now(),
      duration: typeof e.time === 'number' && e.time >= 0 ? e.time : undefined,
      completedAt: (Date.parse(typeof e.startedDateTime === 'string' ? e.startedDateTime : '') || Date.now()) + (typeof e.time === 'number' ? e.time : 0),
      contentType: headerValue(resHeaders, 'content-type'),
      request: {
        method: typeof req.method === 'string' && req.method ? req.method : 'GET',
        path: parts.path,
        scheme: parts.scheme === 'unknown' ? 'https' : parts.scheme,
        host: parts.host,
        port: parts.port,
        httpVersion: typeof req.httpVersion === 'string' ? req.httpVersion : 'http/1.1',
        headers: toHeaderEntries(req.headers),
        body: reqText !== undefined ? (req.postData?._encoding === 'base64' ? reqText : utf8ToB64(reqText)) : undefined,
        bodySize:
          typeof req.bodySize === 'number' && req.bodySize >= 0
            ? req.bodySize
            : reqText !== undefined
              ? utf8Length(reqText)
              : 0
      },
      response: res
        ? {
            status: typeof res.status === 'number' ? res.status : 0,
            statusMessage: typeof res.statusText === 'string' ? res.statusText : '',
            httpVersion: typeof res.httpVersion === 'string' ? res.httpVersion : 'http/1.1',
            headers: resHeaders,
            body: resBodyB64,
            bodySize:
              typeof resContent?.size === 'number' && resContent.size >= 0
                ? resContent.size
                : typeof res.bodySize === 'number' && res.bodySize >= 0
                  ? res.bodySize
                  : 0
          }
        : undefined
    }
    if (typeof e.comment === 'string' && e.comment) t.comment = e.comment
    if (typeof e.time === 'number' && e.time >= 0) {
      t.timing = [
        { label: 'Time To First Byte', start: 0, duration: Math.round(e.time * 0.8) },
        { label: 'Content Download', start: Math.round(e.time * 0.8), duration: Math.round(e.time * 0.2) }
      ]
    }
    transactions.push(t)
  })
  return transactions
}

function toHeaderEntries(headers: { name?: unknown; value?: unknown }[] | undefined): HeaderEntry[] {
  if (!Array.isArray(headers)) return []
  return headers
    .filter((h) => h && typeof h.name === 'string')
    .map((h) => ({ name: h.name as string, value: typeof h.value === 'string' ? h.value : String(h.value ?? '') }))
}

function parseUrlParts(url: string): {
  scheme: 'http' | 'https' | 'unknown'
  host: string
  port?: number
  path: string
} {
  try {
    const u = new URL(url)
    const scheme = u.protocol === 'https:' ? 'https' : u.protocol === 'http:' ? 'http' : 'unknown'
    return {
      scheme,
      host: u.hostname,
      port: u.port ? parseInt(u.port, 10) : undefined,
      path: `${u.pathname}${u.search}`
    }
  } catch {
    const sep = url.indexOf('://')
    if (sep > 0) {
      const scheme = url.slice(0, sep) === 'https' ? 'https' : 'http'
      const rest = url.slice(sep + 3)
      const slash = rest.indexOf('/')
      const authority = slash >= 0 ? rest.slice(0, slash) : rest
      const path = slash >= 0 ? rest.slice(slash) : '/'
      const colon = authority.lastIndexOf(':')
      if (colon > 0) {
        const port = parseInt(authority.slice(colon + 1), 10)
        return { scheme, host: authority.slice(0, colon), port: Number.isNaN(port) ? undefined : port, path }
      }
      return { scheme, host: authority, port: undefined, path }
    }
    return { scheme: 'unknown', host: '', port: undefined, path: url || '/' }
  }
}

/* ----------------------------------- CSV ----------------------------------- */

const CSV_COLUMNS = [
  'ID',
  'Method',
  'Status',
  'URL',
  'Host',
  'Client',
  'Time',
  'Duration',
  'Request Size',
  'Response Size',
  'Content-Type',
  'Comment'
]

function csvEscape(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

/** Serialize traffic rows as quoted CSV (quotes doubled inside fields). */
export function toCsv(rows: TrafficRow[]): string {
  const lines: string[] = [CSV_COLUMNS.map(csvEscape).join(',')]
  for (const r of rows) {
    const status = r.response?.status ?? r.responseStatus
    const fields = [
      r.id,
      r.request.method,
      status !== undefined && status !== null ? String(status) : '',
      fullUrl(r.request),
      r.request.host,
      r.client?.displayName || r.client?.processName || '',
      new Date(r.startedAt).toISOString(),
      r.duration !== undefined && r.duration !== null ? String(Math.round(r.duration)) : '',
      String(r.request.bodySize ?? 0),
      String(r.response?.bodySize ?? 0),
      r.contentType ?? '',
      r.comment ?? ''
    ]
    lines.push(fields.map(csvEscape).join(','))
  }
  return lines.join('\r\n') + '\r\n'
}
