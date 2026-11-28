// ProxymanLogV2 (.proxymanlogv2) binary export/import — reverse-engineered
// from Proxyman 26.3.0 (asar dist/main/main.js, `getProxymnanLogV2Buffer` /
// `handleOpenProxyManLog`). The format is NOT protobuf: it is a standard ZIP
// archive (adm-zip writer: DEFLATE for non-empty members, STORE for empty,
// UTF-8 name flag, version-made-by 0x0A14 on Windows) whose members are one
// minified JSON document per flow, named `request_<host>_<8 random chars>`,
// plus optional `_shared/AppIconStorage` and
// `SharedStorage/ConnectionTraces/trace_<n>` JSON members. Proxyman's reader
// unzips and JSON.parses every member except the `_shared/` and
// `SharedStorage/ConnectionTraces` ones; each must contain a top-level
// `request` object with an absolute `fullPath` URL or the whole import fails.
// Field-by-field spec + evidence: docs/specs/proxymanlogv2-format.md.
import * as zlib from 'node:zlib'
import * as crypto from 'node:crypto'
import type { Transaction, WsFrameInfo, HeaderEntry } from '@shared/protocol'
import { readZipEntries } from './chlz'

// ---------------------------------------------------------------------------
// Per-flow JSON document ("request file") shape, mirroring class n_ (buildFlow)
// in Proxyman's main.js. Optional fields follow Proxyman's writer: undefined
// properties are dropped by JSON.stringify exactly as the real exporter does.
// ---------------------------------------------------------------------------

/** header entry inside a request file: {key:{name,nameInLowercase},value,isNewEntry} */
export interface ProxymanHeaderEntry {
  key: { name: string; nameInLowercase: string }
  value: string
  isNewEntry: boolean
}

export interface ProxymanHeaderList {
  entries: ProxymanHeaderEntry[]
}

export interface ProxymanHttpVersion {
  major: number
  minor: number
}

export interface ProxymanBody {
  method?: { name: string }
  version: ProxymanHttpVersion
  header: ProxymanHeaderList
  scheme?: string
  fullPath: string
  uri: string
  host: string
  port?: number
  isSSL: boolean
  bodyData: string // base64 ("" when empty)
  isWebSocketUpgrade?: boolean
  compressedBodyDataCount?: number
  bodyCaptureTruncated?: boolean
}

export interface ProxymanResponseFile {
  version: ProxymanHttpVersion
  status: { code: number; phrase: string; strict: boolean }
  header: ProxymanHeaderList
  bodyData: string
  compressedBodyDataCount?: number
  bodyCaptureTruncated?: boolean
  createdAt?: number
  error?: never
}

export interface ProxymanSummaryFile {
  serverIpAddress: string
  clientPort?: number
  clientIpAddress?: string
  serverPort?: number
  clientPid?: number
  clientName?: string
  clientPath?: string
  clientTLS?: unknown
  serverTLS?: unknown
  serverCertificate?: unknown
}

export interface ProxymanClientFile {
  pid: number
  name: string
  path: string
  isSimulator: boolean
  iconImagePath: string | null
  bundleIdentifier: string | null
  simulatorDevice: object | null
  executablePath?: string
  iconWrapper: { image: string } // base64 png
}

export interface ProxymanStyleFile {
  comment?: string
  color?: number
  textStyle?: number // 0 = strike-through
}

export interface ProxymanTimingFile {
  requestStartedAt: number
  requestEndedAt: number
  responseEndedAt: number
  responseStartedAt: number
}

export interface ProxymanWsReceipt {
  message: {
    maskBit: true
    payload: { text?: string[]; binary?: string[]; close?: { code?: number; reason?: string }; none?: object }
    finBit: true
    opcode: number
  }
  from: 'client' | 'server'
  createdAt: number // seconds
  scriptAction?: string
  originalMessage?: unknown
}

export interface ProxymanWsStorage {
  receipts: ProxymanWsReceipt[]
}

/** One `request_<host>_<rand>` member inside the .proxymanlogv2 archive. */
export interface ProxymanFlowFile {
  [key: string]: unknown
  id: string
  name: string
  isSSL: boolean
  summary?: ProxymanSummaryFile
  request: ProxymanBody
  response?: ProxymanResponseFile
  isIntercepted: boolean
  isFromFile: boolean
  isRelayed: boolean
  client?: ProxymanClientFile
  remoteDevice?: { ip: string; name: string }
  createAt: number // seconds (sic — Proxyman field name)
  proxyCreatedAt: number // seconds
  endAt?: number // seconds
  requestEndAt?: number // seconds
  websocketMessageStorage?: ProxymanWsStorage
  style?: ProxymanStyleFile
  isUnderNetworkCondition: boolean
  timezone?: string
  timing: ProxymanTimingFile
}

/** `_shared/AppIconStorage` member: client path → icon wrapper. */
export type ProxymanAppIconStorage = Record<string, { imageWrapper: { image: string } }>

// ---------------------------------------------------------------------------
// Constants observed in Proxyman's bundled adm-zip writer (main.js).
// ---------------------------------------------------------------------------

/** 1x1 transparent PNG used by Proxyman as the default client icon (it
 * generates one via Electron nativeImage at runtime; this is the equivalent
 * standard PNG). */
const DEFAULT_ICON_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const ZIP_LFH_SIG = 0x04034b50
const ZIP_CEN_SIG = 0x02014b50
const ZIP_EOCD_SIG = 0x06054b50
const ZIP_UTF8_FLAG = 0x0800 // adm-zip Constants.FLG_EFS = 2048, always set
const ZIP_MADE_BY_WIN = 2580 // 20 | 2560 (isWin) → platform 10 (NTFS), spec 2.0
const ZIP_VERSION_NEEDED = 10 // adm-zip header default (t = 10)
const EXTERNAL_ATTR_FILE = ((32768 | 420) << 16) >>> 0 // regular file 0100644 octal, adm-zip addFile default

// ---------------------------------------------------------------------------
// Small helpers mirroring Proxyman's writer
// ---------------------------------------------------------------------------

/** Proxyman `Fm()`: first 8 chars of a uuid — zip entry name suffix. */
function randomSuffix(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 8)
}

/** Proxyman `Nm(buffer)`: base64 of the raw bytes ("" when absent). */
function toBase64(data: string | undefined): string {
  return data ?? ''
}

/** Wire (still-compressed) byte length of a base64 body. */
function base64ByteLength(data: string | undefined): number | undefined {
  if (!data) return undefined
  const n = Buffer.from(data, 'base64').byteLength
  return n
}

/** Proxyman `getVersion()`: HTTP version → {major,minor} (HTTP/3 → 1.0 quirk). */
function httpVersionPair(httpVersion: string | undefined): ProxymanHttpVersion {
  switch ((httpVersion ?? '').toUpperCase().replace(/^(?=\d)/, 'HTTP/')) {
    case 'HTTP/1.0':
      return { major: 1, minor: 0 }
    case 'HTTP/2':
    case 'HTTP/2.0':
    case 'H2':
      return { major: 2, minor: 0 }
    case 'HTTP/3':
      return { major: 1, minor: 0 } // Proxyman quirk (getVersion case gu.HTTP_3)
    default:
      return { major: 1, minor: 1 }
  }
}

/** Proxyman `getTimeZone()`: "GMT+7"-style name with zeros stripped. */
function timezoneName(now: Date): string | undefined {
  const s = now.toString()
  const offset = -now.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  const zz = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`
  if (s.includes('GMT')) return `GMT${zz}`.replace(/0/g, '')
  if (s.includes('UTC')) return `UTC${zz}`.replace(/0/g, '')
  return undefined
}

/** HeaderEntry[] → {entries:[{key,value,isNewEntry}]} (Proxyman buildHeader). */
function buildHeaderList(headers: { name: string; value: string }[] | undefined): ProxymanHeaderList {
  return {
    entries: (headers ?? []).map((h) => ({
      key: { name: h.name, nameInLowercase: h.name.toLowerCase() },
      value: h.value,
      isNewEntry: false
    }))
  }
}

function defaultPort(scheme: string): number {
  return scheme === 'https' || scheme === 'wss' ? 443 : 80
}

function bracketIPv6(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * Absolute URL for the flow (Proxyman stores `e.request.url`; the reader does
 * `new URL(fullPath)`, so it MUST parse or the whole archive import fails).
 * `tunnel` (CONNECT) flows use their authority-form path.
 */
function buildFullPath(scheme: string, host: string, port: number | undefined, path: string): string {
  const proto = scheme === 'https' || scheme === 'wss' || (scheme === 'tunnel' && (port ?? 443) === 443) ? 'https' : 'http'
  const p = scheme === 'tunnel' ? '/' : path || '/'
  const candidate = `${proto}://${bracketIPv6(host)}:${port ?? defaultPort(scheme === 'tunnel' ? 'https' : scheme)}${p.startsWith('/') ? p : `/${p}`}`
  try {
    return new URL(candidate).toString()
  } catch {
    return `${proto}://localhost/` // last resort: keep the archive importable
  }
}

/** Proxyman `buildURI()`: CONNECT → authority form; else pathname+search. */
function buildUri(fullPath: string, scheme: string): string {
  const url = new URL(fullPath)
  if (scheme === 'tunnel') return fullPath.replace(`${url.protocol}//`, '')
  return `${url.pathname}${url.search}`
}

/** Proxyman `buildOpCodeForWebSocketMessageProxymanLog` inverse payload. */
function wsPayload(frame: WsFrameInfo): { payload: ProxymanWsReceipt['message']['payload']; opcode: number } {
  const opcode = frame.opcode
  if (opcode === 8) {
    // close: 2-byte code + utf-8 reason
    const raw = Buffer.from(frame.data || '', 'base64')
    const code = raw.length >= 2 ? raw.readUInt16BE(0) : 1000
    const reason = raw.length > 2 ? raw.subarray(2).toString('utf8') : ''
    return { payload: { close: { code, reason } }, opcode }
  }
  if (opcode === 9 || opcode === 10) return { payload: { none: {} }, opcode }
  if (opcode === 2) return { payload: { binary: [frame.data || ''] }, opcode }
  // opcode 1 (text) — our stored data is base64; decode to the text payload
  return { payload: { text: [Buffer.from(frame.data || '', 'base64').toString('utf8')] }, opcode }
}

// ---------------------------------------------------------------------------
// Flow-file builder (mirrors class n_ buildFlow / buildRequest / buildResponse)
// ---------------------------------------------------------------------------

/** Collect per-client icons (Proxyman `Wv`): first icon per path wins;
 * diverging icons for the same path disable shared storage. */
function collectIcons(transactions: Transaction[]): { shared: boolean; icons: Map<string, string> } {
  const icons = new Map<string, string>()
  let shared = true
  for (const t of transactions) {
    if (!t.client) continue
    const key = t.client.processName ?? t.client.displayName ?? ''
    const image = t.client.icon ?? DEFAULT_ICON_PNG
    const seen = icons.get(key)
    if (seen !== undefined && seen !== image) shared = false
    else if (seen === undefined) icons.set(key, image)
  }
  return { shared, icons }
}

/** Per-flow `client` JSON (Proxyman `Vv`). Shared mode swaps in the default
 * icon because the real one lives in `_shared/AppIconStorage`; non-shared
 * mode carries the flow's own image (Proxyman resolves it via iconId). */
function buildClientFile(t: Transaction, shared: boolean): ProxymanClientFile | undefined {
  const c = t.client
  if (!c) return undefined
  const key = c.processName ?? c.displayName ?? ''
  const image = shared ? DEFAULT_ICON_PNG : c.icon ?? DEFAULT_ICON_PNG
  return {
    pid: typeof c.pid === 'number' ? c.pid : -1,
    name: key,
    path: key,
    isSimulator: false,
    iconImagePath: null,
    bundleIdentifier: c.bundleId ?? null,
    simulatorDevice: null,
    iconWrapper: { image }
  }
}

/** Per-flow websocket storage (Proxyman `buildWebsocketMessageStorage`). */
function buildWsStorage(frames: WsFrameInfo[] | undefined): ProxymanWsStorage | undefined {
  const receipts = (frames ?? []).map((f) => {
    const { payload, opcode } = wsPayload(f)
    return {
      message: { maskBit: true as const, payload, finBit: true as const, opcode },
      from: (f.direction === 'send' ? 'client' : 'server') as 'client' | 'server',
      createdAt: f.timestamp / 1000
    }
  })
  return receipts.length > 0 ? { receipts } : undefined
}

/** Per-flow style (comment/color/strike → Proxyman `buildStyle`). */
function buildStyleFile(t: Transaction): ProxymanStyleFile | undefined {
  const color = typeof t.highlight === 'number' ? t.highlight : undefined
  const textStyle = t.strike ? 0 : undefined
  if (t.comment || color !== undefined || textStyle !== undefined) {
    return { comment: t.comment, color, textStyle }
  }
  return undefined
}

/**
 * Build the JSON document for one transaction — byte-structure equivalent of
 * Proxyman's `n_.getRequestFile()`. Returns null for non-HTTP transactions
 * (no valid request host), which the real writer never produces either.
 */
export function buildFlowFile(t: Transaction, shared: boolean): ProxymanFlowFile | null {
  const req = t.request
  const scheme: string = req.scheme
  if (!req.host) return null
  const fullPath = buildFullPath(scheme, req.host, req.port, req.path)
  const port = req.port ?? defaultPort(scheme === 'tunnel' ? 'https' : scheme)
  const isSSL = scheme === 'https' || scheme === 'wss' || (scheme === 'tunnel' && port === 443)
  const flowId = String(t.seq)
  const hasWs = (t.wsFrames?.length ?? 0) > 0

  const request: ProxymanBody = {
    method: { name: req.method },
    version: httpVersionPair(req.httpVersion),
    header: buildHeaderList(req.headers),
    scheme,
    fullPath,
    uri: buildUri(fullPath, scheme),
    host: req.host,
    port,
    isSSL,
    bodyData: toBase64(req.body),
    isWebSocketUpgrade: hasWs,
    compressedBodyDataCount: base64ByteLength(req.body),
    bodyCaptureTruncated: false
  }

  const response: ProxymanResponseFile | undefined = t.response
    ? {
        version: httpVersionPair(t.response.httpVersion),
        status: { code: t.response.status, phrase: t.response.statusMessage, strict: false },
        header: buildHeaderList(t.response.headers),
        bodyData: toBase64(t.response.body),
        compressedBodyDataCount: base64ByteLength(t.response.body),
        bodyCaptureTruncated: false
      }
    : undefined

  const flow: ProxymanFlowFile = {
    // connectionRecord omitted: our engine keeps no connection trace; the
    // reader decodes it only when a matching SharedStorage/ConnectionTraces
    // entry exists, so its absence is the honest, reader-tolerated state.
    id: flowId,
    name: flowId,
    isSSL,
    summary: {
      serverIpAddress: t.remoteAddress ?? '',
      serverPort: port,
      clientPid: t.client?.pid,
      clientName: t.client?.processName
    },
    request,
    response,
    isIntercepted: true,
    isFromFile: false,
    isRelayed: false,
    client: buildClientFile(t, shared),
    createAt: t.startedAt / 1000,
    proxyCreatedAt: t.startedAt / 1000,
    endAt: t.completedAt ? t.completedAt / 1000 : undefined,
    websocketMessageStorage: buildWsStorage(t.wsFrames),
    style: buildStyleFile(t),
    isUnderNetworkCondition: false,
    timezone: timezoneName(new Date()),
    timing: {
      requestStartedAt: t.startedAt / 1000,
      requestEndedAt: 0,
      responseEndedAt: t.completedAt ? t.completedAt / 1000 : 0,
      responseStartedAt: 0
    }
  }
  const original = t.nativeMetadata?.flow as Partial<ProxymanFlowFile> | undefined
  return {
    ...original, ...flow,
    request: { ...original?.request, ...flow.request },
    response: flow.response ? { ...original?.response, ...flow.response } : undefined,
    summary: { serverIpAddress: '', ...original?.summary, ...flow.summary },
    timing: original?.timing ? {...original.timing,requestStartedAt:t.startedAt/1000,responseEndedAt:t.completedAt?t.completedAt/1000:original.timing.responseEndedAt} : flow.timing,
    websocketMessageStorage: flow.websocketMessageStorage ? {receipts:flow.websocketMessageStorage.receipts.map((receipt,index)=>({...original?.websocketMessageStorage?.receipts[index],...receipt}))} : undefined,
    _openproxyman: { timing:t.timing, notes:t.notes, error:t.error, state:t.state, client:t.client, customTabData:t.customTabData, grpcMessages:t.grpcMessages, edited:t.edited, tools:t.tools, pinned:t.pinned, saved:t.saved }
  }
}

// ---------------------------------------------------------------------------
// Minimal ZIP writer (mirrors the bundled adm-zip writer's header fields)
// ---------------------------------------------------------------------------

interface ZipInput {
  name: string
  data: Buffer
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f)
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f)
  return { time, date }
}

/** Minimal ZIP writer: DEFLATE for non-empty members, STORE for empty, UTF-8
 * name flag — matching the adm-zip writer Proxyman uses (`setData` sets
 * method DEFLATED when content is non-empty, STORED otherwise). */
export function encodeZip(files: ZipInput[], now = new Date()): Buffer {
  const { time, date } = dosDateTime(now)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const crc = zlib.crc32(file.data)
    let payload = file.data
    let method = 0
    if (file.data.length > 0) {
      payload = zlib.deflateRawSync(file.data)
      method = 8
    }
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(ZIP_LFH_SIG, 0)
    lfh.writeUInt16LE(ZIP_VERSION_NEEDED, 4)
    lfh.writeUInt16LE(ZIP_UTF8_FLAG, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(time, 10)
    lfh.writeUInt16LE(date, 12)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(payload.length, 18)
    lfh.writeUInt32LE(file.data.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)
    locals.push(lfh, nameBuf, payload)

    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(ZIP_CEN_SIG, 0)
    cen.writeUInt16LE(ZIP_MADE_BY_WIN, 4)
    cen.writeUInt16LE(ZIP_VERSION_NEEDED, 6)
    cen.writeUInt16LE(ZIP_UTF8_FLAG, 8)
    cen.writeUInt16LE(method, 10)
    cen.writeUInt16LE(time, 12)
    cen.writeUInt16LE(date, 14)
    cen.writeUInt32LE(crc, 16)
    cen.writeUInt32LE(payload.length, 20)
    cen.writeUInt32LE(file.data.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt16LE(0, 30) // extra len
    cen.writeUInt16LE(0, 32) // comment len
    cen.writeUInt16LE(0, 34) // disk start
    cen.writeUInt16LE(0, 36) // internal attrs
    cen.writeUInt32LE(EXTERNAL_ATTR_FILE, 38)
    cen.writeUInt32LE(offset, 42)
    centrals.push(cen, nameBuf)

    offset += lfh.length + nameBuf.length + payload.length
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16) // cd offset
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, eocd])
}

// ---------------------------------------------------------------------------
// Encoder: Transaction[] → .proxymanlogv2 buffer
// ---------------------------------------------------------------------------

/**
 * Encode transactions into a ProxymanLogV2 archive, mirroring
 * `getProxymnanLogV2Buffer`: one `request_<host>_<rand8>` JSON member per
 * flow, `_shared/AppIconStorage` when every client path has a consistent
 * icon (shared mode), and `SharedStorage/ConnectionTraces/trace_<n>` members
 * (we produce no traces, so none are written).
 */
export function encodeProxymanLogV2(transactions: Transaction[], now = new Date()): Buffer {
  const { shared, icons } = collectIcons(transactions)
  const files: ZipInput[] = []
  if (shared && icons.size > 0) {
    const storage: ProxymanAppIconStorage = {}
    for (const [path, image] of icons) storage[path] = { imageWrapper: { image } }
    files.push({ name: '_shared/AppIconStorage', data: Buffer.from(JSON.stringify(storage), 'utf8') })
  }
  const used = new Set<string>()
  for (const t of transactions) {
    const flow = buildFlowFile(t, shared)
    if (!flow) continue
    const json = JSON.stringify(flow) // Proxyman writes minified JSON
    let name = `request_${t.request.host}_${randomSuffix()}`
    while (used.has(name)) name = `request_${t.request.host}_${randomSuffix()}`
    used.add(name)
    files.push({ name, data: Buffer.from(json, 'utf8') })
  }
  for (const [name, value] of nativeTraces(transactions)) files.push({name:`SharedStorage/ConnectionTraces/${name}`,data:Buffer.from(JSON.stringify(value),'utf8')})
  return encodeZip(files, now)
}

function nativeTraces(transactions: Transaction[]): Map<string, unknown> {
  const traces = new Map<string, unknown>()
  for (const t of transactions) for (const [i, value] of (t.nativeMetadata?.connectionTraces ?? []).entries()) {
    const record = value && typeof value === 'object' ? value as Record<string, unknown> : {}
    const name = typeof record.entryName === 'string' ? record.entryName.replace(/\\/g,'/').split('/').pop()! : `trace_${i}`
    if (!traces.has(name)) traces.set(name, Object.prototype.hasOwnProperty.call(record,'value') ? record.value : value)
  }
  return traces
}

/** Native Windows SessionV2: a ZIP of source-tree and shared-flow JSON members.
 * Observed in Proxyman 26.3.0 decodeFile()/decode(), not a renamed LogV2. */
export function encodeProxymanSessionV2(transactions: Transaction[], now = new Date()): Buffer {
  const { shared, icons } = collectIcons(transactions)
  const storage: Record<string, ProxymanFlowFile> = {}, flowIDs: string[] = [], pins: string[] = []
  const oldToNew = new Map<string,string>()
  for (const [index,t] of transactions.entries()) {
    const flow = buildFlowFile(t,shared)
    if (!flow) continue
    const originalKey = flow._openproxymanSessionKey
    let key = typeof originalKey === 'string' ? originalKey : `flow_${index+1}`
    if (storage[key]) key = `${key}_${index}`
    storage[key] = flow; flowIDs.push(key)
    if (typeof originalKey === 'string') oldToNew.set(originalKey,key)
    if (t.pinned) pins.push(key)
  }
  let source: unknown = {groups:[{id:'capture',name:'Capture',folders:[{type:'AllDomainFolder',flowBox:{flowIDs}},{type:'AllAppFolder',flowBox:{flowIDs},treeNodes:[]}]},{id:'favorites',name:'Favorites',folders:[{type:'PinFolder',flowBox:{flowIDs:pins},sources:[]}]}]}
  const originalSource=transactions[0]?.nativeMetadata?.sessionSource
  if (originalSource && transactions.every(t=>t.nativeMetadata?.sessionSource)) {
    const remap=(v:unknown):unknown=> {
      if (Array.isArray(v)) return v.map(remap)
      if (!v||typeof v!=='object') return v
      return Object.fromEntries(Object.entries(v).map(([k,item])=>[k,k==='flowIDs'&&Array.isArray(item)?item.flatMap(id=>oldToNew.has(String(id))?[oldToNew.get(String(id))!]:[]):remap(item)]))
    }
    source=remap(originalSource)
  }
  const iconStorage: ProxymanAppIconStorage={}
  for(const [key,image] of icons) iconStorage[key]={imageWrapper:{image}}
  const files:ZipInput[]=[{name:'SourceListData',data:Buffer.from(JSON.stringify(source),'utf8')},{name:'SharedFlowStorage',data:Buffer.from(JSON.stringify(storage),'utf8')},{name:'AppIconStorage',data:Buffer.from(JSON.stringify(iconStorage),'utf8')}]
  const overview=transactions[0]?.nativeMetadata?.sessionOverview
  if(overview!==undefined) files.push({name:'Overview',data:Buffer.from(JSON.stringify(overview),'utf8')})
  for(const [name,value] of nativeTraces(transactions)) files.push({name:`ConnectionTraces/${name}`,data:Buffer.from(JSON.stringify(value),'utf8')})
  return encodeZip(files,now)
}

// ---------------------------------------------------------------------------
// Reader (verification oracle; mirrors Proxyman `handleOpenProxyManLog`)
// ---------------------------------------------------------------------------

export interface ProxymanLogV2Contents {
  /** `_shared/AppIconStorage` JSON, when present. */
  appIconStorage: ProxymanAppIconStorage | undefined
  /** `SharedStorage/ConnectionTraces/trace_<n>` members (JSON). */
  traces: unknown[]
  /** Every other member, parsed as a flow JSON document. */
  flows: { entryName: string; flow: ProxymanFlowFile }[]
  traceEntries?: { entryName: string; value: unknown }[]
  sourceList?: unknown
  overview?: unknown
  pinnedFlowKeys?: string[]
}

/**
 * Read a .proxymanlogv2 archive the way Proxyman does: unzip, keep
 * `_shared/AppIconStorage` and the `SharedStorage/ConnectionTraces` members
 * aside, JSON.parse every other member as a flow document. Throws when a
 * member is not valid JSON (Proxyman's reader aborts the whole import too).
 */
export function decodeProxymanLogV2(buf: Buffer): ProxymanLogV2Contents {
  const entries = readZipEntries(buf)
  const byName = new Map(entries.map(e=>[e.name.replace(/\\/g,'/').split('/').pop()!,e]))
  let source: unknown, storage: Record<string,ProxymanFlowFile> | undefined, overview: unknown
  const parseMember=(name:string):unknown=>{const entry=byName.get(name);return entry?JSON.parse(entry.data.toString('utf8')):undefined}
  if (byName.has('SourceListData') || byName.has('SharedFlowStorage')) {
    source=parseMember('SourceListData');storage=parseMember('SharedFlowStorage') as Record<string,ProxymanFlowFile>;overview=parseMember('Overview')
  } else if(entries.length===1) {
    const raw=JSON.parse(entries[0].data.toString('utf8'))
    if(Array.isArray(raw)&&raw.length>=3) { source=raw[0];storage=raw[2] }
  }
  if(source!==undefined||storage!==undefined) {
    if(!source||!Array.isArray((source as {groups?:unknown}).groups)||!storage||typeof storage!=='object'||Array.isArray(storage))throw new Error('Session is missing valid SourceListData or SharedFlowStorage')
    const groups=(source as {groups:{folders?:{type?:string;flowBox?:{flowIDs?:unknown[]}}[]}[]}).groups
    const folders=groups.flatMap(g=>g.folders??[]), selected=new Set<string>(),pins:string[]=[]
    for(const folder of folders) if(['AllDomainFolder','AllAppFolder','PinFolder'].includes(folder.type??''))for(const key of folder.flowBox?.flowIDs??[]) {selected.add(String(key));if(folder.type==='PinFolder')pins.push(String(key))}
    const traceEntries=entries.filter(e=>e.name.replace(/\\/g,'/').startsWith('ConnectionTraces/')).map(e=>({entryName:e.name,value:JSON.parse(e.data.toString('utf8'))}))
    return {appIconStorage:parseMember('AppIconStorage') as ProxymanAppIconStorage|undefined,traces:traceEntries.map(e=>e.value),traceEntries,sourceList:source,overview,pinnedFlowKeys:pins,flows:[...selected].flatMap(key=>storage![key]?[{entryName:key,flow:storage![key]}]:[])}
  }
  let appIconStorage: ProxymanAppIconStorage | undefined
  const traces: unknown[] = []
  const traceEntries: {entryName:string;value:unknown}[]=[]
  const flows: { entryName: string; flow: ProxymanFlowFile }[] = []
  for (const e of entries) {
    if (e.name.startsWith('_shared/')) {
      if (e.name === '_shared/AppIconStorage') appIconStorage = JSON.parse(e.data.toString('utf8')) as ProxymanAppIconStorage
      continue
    }
    if (e.name === 'SharedStorage/ConnectionTraces' || e.name.startsWith('SharedStorage/ConnectionTraces/')) {
      const value=JSON.parse(e.data.toString('utf8'));traces.push(value);traceEntries.push({entryName:e.name,value})
      continue
    }
    flows.push({ entryName: e.name, flow: JSON.parse(e.data.toString('utf8')) as ProxymanFlowFile })
  }
  return { appIconStorage, traces, flows, traceEntries }
}

/** Convert native LogV2 and SessionV2 archives without dropping WS or trace metadata. */
export function proxymanLogToTransactions(buffer: Buffer): Transaction[] {
  const namespace = crypto.randomUUID()
  const decoded = decodeProxymanLogV2(buffer)
  const headers = (value?: ProxymanHeaderList): HeaderEntry[] => (value?.entries ?? []).map(entry => ({name:entry.key.name,value:entry.value}))
  return decoded.flows.filter(({flow})=>!!flow.request).map(({flow,entryName},index)=> {
    const req=flow.request,res=flow.response
    const extra=(flow._openproxyman && typeof flow._openproxyman==='object' ? flow._openproxyman : {}) as Partial<Transaction>
    let pathname=req.uri||'/'
    try {const url=new URL(req.fullPath);pathname=url.pathname+url.search}catch{/* preserve relative URI */}
    const scheme=(req.scheme?.toLowerCase()||(flow.isSSL?'https':'http')) as Transaction['request']['scheme']
    const start=(flow.timing?.requestStartedAt||flow.createAt||flow.proxyCreatedAt||Date.now()/1000)*1000
    const end=flow.timing?.responseEndedAt||flow.endAt
    const frames:WsFrameInfo[]=(flow.websocketMessageStorage?.receipts??[]).map(receipt=> {
      const message=receipt.message,payload=message.payload
      let data:Buffer
      if(payload.binary) data=Buffer.from(payload.binary.join(''),'base64')
      else if(payload.text) data=Buffer.from(payload.text.join(''),'utf8')
      else if(payload.close){const reason=Buffer.from(payload.close.reason??'','utf8');data=Buffer.alloc(2+reason.length);data.writeUInt16BE(payload.close.code??1000);reason.copy(data,2)}
      else data=Buffer.alloc(0)
      return {direction:receipt.from==='client'?'send':'receive',opcode:message.opcode,masked:message.maskBit===true,payloadLength:data.length,data:data.toString('base64'),timestamp:receipt.createdAt*1000}
    })
    const client=flow.client
    const icon=client?(decoded.appIconStorage?.[client.path]?.imageWrapper.image??client.iconWrapper?.image):undefined
    const timing=extra.timing??[
      ...(flow.timing?.requestEndedAt>0?[{label:'Request',start:0,duration:Math.max(0,flow.timing.requestEndedAt*1000-start)}]:[]),
      ...(flow.timing?.responseStartedAt>0?[{label:'Waiting',start:Math.max(0,(flow.timing.requestEndedAt||flow.timing.requestStartedAt)*1000-start),duration:Math.max(0,(flow.timing.responseStartedAt-(flow.timing.requestEndedAt||flow.timing.requestStartedAt))*1000)}]:[]),
      ...(flow.timing?.responseStartedAt>0&&end?[{label:'Content Download',start:Math.max(0,flow.timing.responseStartedAt*1000-start),duration:Math.max(0,(end-flow.timing.responseStartedAt)*1000)}]:[])
    ]
    return {
      ...extra,id:'import-'+namespace+'-'+index,seq:index+1,state:extra.state??(res?'complete':'failure'),startedAt:start,
      completedAt:end?end*1000:undefined,duration:end?Math.max(0,end*1000-start):undefined,
      request:{method:req.method?.name||'GET',scheme,host:req.host,port:req.port,path:pathname,httpVersion:(req.version?.major??1)+'.'+(req.version?.minor??1),headers:headers(req.header),body:req.bodyData||undefined,bodySize:Buffer.from(req.bodyData||'','base64').length},
      response:res?{status:res.status.code,statusMessage:res.status.phrase,httpVersion:(res.version?.major??1)+'.'+(res.version?.minor??1),headers:headers(res.header),body:res.bodyData||undefined,bodySize:Buffer.from(res.bodyData||'','base64').length}:undefined,
      client:extra.client??(client?{processName:client.name,pid:client.pid,bundleId:client.bundleIdentifier??undefined,icon}:flow.summary?.clientName?{processName:flow.summary.clientName,pid:flow.summary.clientPid}:undefined),
      remoteAddress:flow.summary?.serverIpAddress,comment:flow.style?.comment,highlight:flow.style?.color,strike:flow.style?.textStyle===0,
      contentType:headers(res?.header).find(h=>h.name.toLowerCase()==='content-type')?.value,
      ...(frames.length?{wsFrames:frames}:{}),timing:timing.length?timing:undefined,
      pinned:decoded.pinnedFlowKeys?.includes(entryName)||extra.pinned,
      nativeMetadata:{flow:{...flow,_openproxymanSessionKey:decoded.sourceList?entryName:flow._openproxymanSessionKey},connectionTraces:decoded.traceEntries??decoded.traces,sessionSource:decoded.sourceList,sessionOverview:decoded.overview}
    }
  })
}
