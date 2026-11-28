import { t as translate } from '../utils/i18n'
import { requestInput } from './P2Dialogs'
import { toast } from './Toast'
import { shallowEqual } from '../store/traffic'
// Virtualized traffic table matching the Proxyman layout (v26.3.0 spec).
// - Row height = tableFontSize preference + 20 (default 12px -> 24px rows),
//   column header 31px, zebra odd/even, selection #0059D1 both themes.
// - Column visibility follows AppSettings.columns (22 built-ins per spec
//   §3.1 + custom header columns from AppSettings.customHeaderColumns);
//   right-click the header row to manage them.
// - Row context menu follows spec §3 (Copy/Copy as, Repeat, Tools, Highlight
//   11 colors, Export, SSL Proxying toggle, Delete) with multi-select labels.
import type { CustomColumnDef, TrafficRow, Transaction } from '@shared/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type AppSettings } from '../api'
import { isGraphql, trafficStore as defaultTrafficStore, TrafficStore, useTrafficSelector } from '../store/traffic'
import { toCurl, toFetch, toHttpie, toPython } from '../utils/codegen'
import { formatTimestamp } from '../../../shared/preferences'
import { sortTraffic } from '../utils/tableState'
import { compileFilter } from '../utils/filter'
import { exportHar, toCsv } from '../utils/har'
import { buildHostSpecs, buildOpenApiSpec, folderName, generateSwaggerHtml, specToYaml } from '../utils/openapi'
import { ContextMenu, swatchIcon, type CtxMenuEntry } from './ContextMenu'
import './TrafficTable.css'

/* Upstream highlight palette: 11 fixed Apple swatches (both themes).
   Engine stores the numeric index 0-10 verbatim. */
const HIGHLIGHTS: { name: string; hex: string }[] = [
  { name: 'Red', hex: '#ff453a' },
  { name: 'Orange', hex: '#ff9f0a' },
  { name: 'Yellow', hex: '#ffd60a' },
  { name: 'Green', hex: '#30d158' },
  { name: 'Teal', hex: '#32d2e8' },
  { name: 'Blue', hex: '#0a84ff' },
  { name: 'Indigo', hex: '#5e5ce6' },
  { name: 'Purple', hex: '#bf5af2' },
  { name: 'Pink', hex: '#ff375f' },
  { name: 'Brown', hex: '#ac8e68' },
  { name: 'Gray', hex: '#98989d' }
]

/** Built-in custom-column suggestions (created disabled), mirroring Proxyman. */
const SUGGESTED_REQUEST_HEADERS = ['Content-Type', 'Authorization', 'User-Agent', 'Accept', 'Accept-Language', 'Origin', 'Referer', 'Cookie', 'Cache-Control', 'Content-Length']
const SUGGESTED_RESPONSE_HEADERS = ['Content-Type', 'Cache-Control', 'Content-Encoding', 'Content-Length', 'ETag', 'Last-Modified', 'Location', 'Server', 'Set-Cookie', 'Access-Control-Allow-Origin', 'Vary']
const CUSTOM_COL_WIDTH = 120

/** Spec default visible columns (14): ActiveIcon, ID, URL, Client, Method,
    Status, Time, Duration, Request, Response, SSL, Edited, Tools, Comment. */
const DEFAULT_COLUMNS = ['statusIcon', 'id', 'url', 'client', 'method', 'status', 'time', 'duration', 'reqSize', 'resSize', 'ssl', 'edited', 'tools', 'comment']
/** Table render order (spec §4.3 column enumeration). */
const COLUMN_TABLE_ORDER = ['statusIcon', 'id', 'url', 'client', 'host', 'hostHeader', 'path', 'method', 'status', 'date', 'time', 'duration', 'timeComplete', 'reqSize', 'resSize', 'resSizeC', 'reqSizeC', 'ssl', 'edited', 'tools', 'graphqlQuery', 'comment']
/** Header context-menu order (spec §3.1). */
const COLUMN_MENU_ORDER = ['ssl', 'statusIcon', 'id', 'url', 'client', 'host', 'hostHeader', 'path', 'date', 'time', 'duration', 'timeComplete', 'status', 'method', 'reqSize', 'resSize', 'reqSizeC', 'resSizeC', 'edited', 'tools', 'comment']
/** pre-migration aliases (old registry ids -> spec ids). */
const LEGACY_COLUMN_MAP: Record<string, string> = { request: 'reqSize', response: 'resSize', idx: 'id' }

function headerValueOf(entries: { name: string; value: string }[] | undefined, key: string): string | undefined {
  const lower = key.toLowerCase()
  return entries?.find((h) => h.name.toLowerCase() === lower)?.value
}

/** Normalize saved settings.columns to the spec id set (legacy ids migrate). */
function normalizeColumns(raw?: string[]): string[] {
  if (!raw || raw.length === 0) return DEFAULT_COLUMNS
  const hadLegacyIdx = raw.includes('idx')
  let ids = raw.map((c) => LEGACY_COLUMN_MAP[c] ?? c)
  if (hadLegacyIdx || raw.includes('id')) {
    // legacy 'id' was the status-dot column -> becomes statusIcon
    ids = ids.map((c) => (c === 'id' ? 'statusIcon' : c))
    if (!ids.includes('id')) ids.push('id')
  }
  const wanted = new Set(ids)
  return COLUMN_TABLE_ORDER.filter((id) => wanted.has(id))
}

function rowUrl(row: TrafficRow): string {
  const isTunnel = row.request.method === 'CONNECT'
  const scheme = row.request.scheme === 'tunnel' ? 'https' : row.request.scheme
  const portPart =
    row.request.port && !((scheme === 'https' && row.request.port === 443) || (scheme === 'http' && row.request.port === 80))
      ? `:${row.request.port}`
      : ''
  return isTunnel || scheme === 'https' || scheme === 'http' || scheme === 'ws' || scheme === 'wss'
    ? `${scheme}://${row.request.host}${portPart}${row.request.path}`
    : row.request.path
}

/** Wrap plain-text filter hits in the upstream highlight mark. */
function highlightMatches(text: string, needle: string): React.ReactNode {
  const lower = text.toLowerCase()
  const n = needle.toLowerCase()
  if (!n) return text
  const parts: React.ReactNode[] = []
  let i = 0
  let k = 0
  let at = lower.indexOf(n)
  while (at >= 0) {
    if (at > i) parts.push(text.slice(i, at))
    parts.push(
      <mark key={k++} className="proxyman-filter-highlight">
        {text.slice(at, at + n.length)}
      </mark>
    )
    i = at + n.length
    at = lower.indexOf(n, i)
  }
  if (i < text.length) parts.push(text.slice(i))
  return <>{parts}</>
}

/* ------------------------------ badges ------------------------------ */
/* method -> semantic color (spec §6.1) */
function methodSemantic(method: string): string {
  switch (method) {
    case 'GET':
      return 'success'
    case 'POST':
      return 'info'
    case 'PUT':
    case 'HEAD':
      return 'warning'
    case 'PATCH':
      return 'accent'
    case 'DELETE':
      return 'danger'
    case 'OPTIONS':
      return 'pink'
    default:
      return 'neutral' // CONNECT / TRACE / others
  }
}

function methodBadge(method: string): React.JSX.Element {
  return <span className={`mbadge mbadge-method mbadge-${methodSemantic(method)}`}>{method}</span>
}

/* status -> semantic color (spec §6.2; 998 = in-flight -> warning) */
function statusCell(row: TrafficRow): React.JSX.Element {
  if (row.request.method === 'CONNECT' && row.responseStatus === undefined) {
    return <span className="mbadge mbadge-neutral">{translate("CONNECT")}</span>
  }
  if (row.responseStatus === undefined && (row.state === 'active' || row.state === 'pending' || row.state === 'request')) {
    return <span className="mbadge mbadge-warning">998</span>
  }
  const status = row.responseStatus
  if (status === undefined) {
    return row.state === 'failure' ? <span className="mbadge mbadge-danger">{translate("ERR")}</span> : <span className="mbadge mbadge-warning">–</span>
  }
  const sem =
    status >= 200 && status < 300
      ? 'success'
      : status >= 300 && status < 400
        ? 'info'
        : status >= 400 && status < 500
          ? 'warning'
          : status >= 500
            ? 'danger'
            : 'neutral'
  return <span className={`mbadge mbadge-${sem}`}>{status}</span>
}

function statusDot(row: TrafficRow): React.JSX.Element {
  const status = row.responseStatus
  if (row.state === 'active' || row.state === 'pending') {
    return <span className="dot dot-pending" title={translate("Active")} />
  }
  if (row.state === 'failure') return <span className="dot dot-fail" title={translate("Failed")} />
  if (status === undefined || status === 0) return <span className="dot dot-none" />
  if (status >= 200 && status < 300) return <span className="dot dot-2xx" />
  if (status >= 300 && status < 400) return <span className="dot dot-3xx" />
  if (status >= 400 && status < 500) return <span className="dot dot-4xx" />
  return <span className="dot dot-5xx" />
}

/** GraphQL operation name from the ?query= param (spec column "Query name"). */
function graphqlQueryName(row: TrafficRow): string {
  if (!isGraphql(row)) return '–'
  const qi = row.request.path.indexOf('?')
  if (qi < 0) return '–'
  for (const pair of row.request.path.slice(qi + 1).split('&')) {
    const eq = pair.indexOf('=')
    const key = eq >= 0 ? pair.slice(0, eq) : pair
    if (key !== 'query') continue
    let q = eq >= 0 ? pair.slice(eq + 1) : ''
    try {
      q = decodeURIComponent(q.replace(/\+/g, ' '))
    } catch {
      /* raw */
    }
    const m = /\b(?:query|mutation|subscription)\s+([A-Za-z0-9_]+)/.exec(q)
    return m ? m[1] : '–'
  }
  return '–'
}

function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes === null) return '–'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function formatDuration(ms?: number): string {
  if (ms === undefined) return '–'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/* --------------------------- menu icons --------------------------- */
/* Minimal stroke icons for the items upstream decorates (DOC_ON_DOC,
   REPEAT, PIN, WRENCH_AND_SCREWDRIVER, HIGH_LIGHTER, SQUARE_AND_ARROW_UP,
   TRASH). 14x14, currentColor. */
const ICON_PATHS: Record<string, React.ReactNode> = {
  copy: (
    <>
      <rect x="6" y="6" width="7.5" height="7.5" rx="1.4" />
      <path d="M10 6V4.4A1.4 1.4 0 0 0 8.6 3H4.4A1.4 1.4 0 0 0 3 4.4v4.2A1.4 1.4 0 0 0 4.4 10H6" />
    </>
  ),
  repeat: (
    <>
      <path d="M2.5 5.5h8.5M8.5 3l2.5 2.5L8.5 8" />
      <path d="M13.5 10.5H5M7.5 13L5 10.5 7.5 8" />
    </>
  ),
  pin: (
    <>
      <path d="M9 2.5L13.5 7 11 8l-2.5 2.5L5 7l2.5-1z" />
      <path d="M6.5 9.5L3 13" />
    </>
  ),
  wrench: (
    <>
      <path d="M13.5 4.2l-2.3 2.3-1.7-1.7 2.3-2.3a3.2 3.2 0 0 0-4.3 3.7L3 10.7a1.5 1.5 0 0 0 2.1 2.1l4.5-4.5a3.2 3.2 0 0 0 3.9-4.1z" />
    </>
  ),
  highlight: (
    <>
      <path d="M3 13.5h10" />
      <path d="M5.5 11l6-6 1.7 1.7-6 6L5 13.2z" />
    </>
  ),
  export: (
    <>
      <rect x="2.5" y="6" width="11" height="7.5" rx="1.4" />
      <path d="M8 9.5V1.8M5.2 4.2L8 1.5l2.8 2.7" />
    </>
  ),
  trash: (
    <>
      <path d="M3 4.5h10" />
      <path d="M6 4.5V3h4v1.5" />
      <path d="M4.5 4.5l.8 9.5h5.4l.8-9.5" />
    </>
  )
}

function Icon({ name }: { name: string }): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  )
}

/* --------------------- raw text / export helpers --------------------- */

function b64ToText(b64: string | undefined): string | null {
  if (!b64) return null
  try {
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    return text.includes('\uFFFD') ? null : text
  } catch {
    return null
  }
}

function rawMessage(line: string, headers: { name: string; value: string }[], body: string | undefined): string {
  const head = headers.map((h) => `${h.name}: ${h.value}`).join('\n')
  const text = b64ToText(body)
  const bodyOut = text ?? (body ? `(binary body, ${Math.round((body.length * 3) / 4)} bytes)` : '')
  return `${line}\n${head}\n\n${bodyOut}`
}

function rawRequest(t: Transaction): string {
  return rawMessage(`${t.request.method} ${t.request.path} ${t.request.httpVersion || 'HTTP/1.1'}`.toUpperCase(), t.request.headers, t.request.body)
}

function rawResponse(t: Transaction): string {
  if (!t.response) return '(no response)'
  return rawMessage(`HTTP/1.1 ${t.response.status} ${t.response.statusMessage}`.trim(), t.response.headers, t.response.body)
}

function rawRequestResponse(t: Transaction): string {
  return `${rawRequest(t)}\n\n${rawResponse(t)}`
}

function markdownTable(transactions: Transaction[]): string {
  const lines = ['| Method | URL | Status | Time |', '|---|---|---|---|']
  for (const t of transactions) {
    const status = t.response ? String(t.response.status) : ''
    lines.push(`| ${t.request.method} | ${rowUrl({ request: t.request } as TrafficRow)} | ${status} | ${new Date(t.startedAt).toISOString()} |`)
  }
  return lines.join('\n')
}

function exportFileName(t: Transaction, ext: string): string {
  const raw = `${t.request.method}-${t.request.host}${t.request.path}`.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 120)
  return `${raw}${ext}`
}

/** session-scoped shadow of hosts we know have an enabled SSL Proxying rule.
    (Rules live in App.tsx state which this component cannot read; the
    toggle keeps itself consistent across clicks. See handoff_table.md.) */
const sslProxyHosts = new Set<string>()

interface ColumnDef {
  id: string
  title: string
  width: number
  render(row: TrafficRow, needle: string | null): React.ReactNode
}

export function TrafficTable({
  onOpenDetail,
  store,
  settings,
  onSettingsChange
}: {
  onOpenDetail(id: string): void
  store?: TrafficStore
  settings?: AppSettings
  onSettingsChange(patch: Partial<AppSettings>): void
}): React.JSX.Element {
  const latestSettings = useRef(settings); latestSettings.current = settings
  const trafficStore = store ?? defaultTrafficStore
  const state = useTrafficSelector((s) => ({ rows: s.rows, byId: s.byId, selectedId: s.selectedId, selectedIds: s.selectedIds, clients: s.clients, filterVersion: s.filterVersion, autoSelect: trafficStore.autoSelect }), shallowEqual, trafficStore)
  const rows = useMemo(() => sortTraffic(trafficStore.filteredRows, settings?.trafficSort), [state.filterVersion, state.rows, settings?.trafficSort])
  // upstream: table font preference -> row height = fontSize + 20 (default 12 -> 24)
  const tableFontSize = settings?.tableFontSize ?? 12
  const rowH = tableFontSize + 12
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(400)
  const [tableW, setTableW] = useState(900)
  const [menu, setMenu] = useState<{ x: number; y: number; row: TrafficRow; cellText: string } | null>(null)
  const [repeatAdv, setRepeatAdv] = useState<{ id: string; name: string } | null>(null)
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number } | null>(null)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const tableRef = useRef<HTMLDivElement>(null)
  const [dragWidths, setDragWidths] = useState<Record<string, number>>({})
  const dragCleanup = useRef<() => void>(() => {})
  useEffect(() => () => dragCleanup.current(), [])
  useEffect(() => {
    if (!state.autoSelect || !tableRef.current) return
    const index = rows.findIndex((r) => r.id === state.selectedId)
    if (index < 0) return
    const el = tableRef.current
    if (index * rowH < el.scrollTop || (index + 1) * rowH > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, (index + 1) * rowH - el.clientHeight)
  }, [rows, state.selectedId, state.autoSelect, rowH])
  const resizeColumn = (e: React.MouseEvent, col: ColumnDef): void => {
    e.preventDefault(); e.stopPropagation(); dragCleanup.current()
    const start = e.clientX
    let width = col.width
    const move = (event: MouseEvent): void => { width = Math.max(40, Math.min(1600, col.width + event.clientX - start)); setDragWidths({ [col.id]: width }) }
    const end = (): void => { cleanup(); onSettingsChange({ columnWidths: { ...latestSettings.current?.columnWidths, [col.id]: width } }); setDragWidths({}) }
    const cleanup = (): void => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', end) }
    dragCleanup.current = cleanup
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', end)
  }
  const rowIds = useMemo(() => rows.map((r) => r.id), [rows])
  const urlWidth = Math.round(Math.min(660, Math.max(380, 0.42 * tableW - 100)))

  // Tools → Customize Columns… (menu/palette) opens the manage dialog here
  useEffect(() => {
    const open = (): void => setColumnsOpen(true)
    window.addEventListener('customize-columns', open)
    return () => window.removeEventListener('customize-columns', open)
  }, [])

  useEffect(() => {
    const el = tableRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setViewportH(el.clientHeight)
      setTableW(el.clientWidth)
    })
    ro.observe(el)
    setViewportH(el.clientHeight)
    setTableW(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  const overscan = 10
  const start = Math.max(0, Math.floor(scrollTop / rowH) - overscan)
  const end = Math.min(rows.length, Math.ceil((scrollTop + viewportH) / rowH) + overscan)
  const visible = rows.slice(start, end)
  const totalH = rows.length * rowH

  const onScroll = useCallback(() => {
    setScrollTop(tableRef.current?.scrollTop ?? 0)
  }, [])

  /** plain-text filter needle for URL hit highlighting (null = expression/no filter) */
  const filterNeedle: string | null = useMemo(() => {
    const text = trafficStore.filter.text.trim()
    if (!text) return null
    // pure free-text filter -> highlight its substring in the URL cell
    const node = compileFilter(text)
    return node && node.kind === 'freetext' && node.value.trim() ? node.value.trim() : null
  }, [state.filterVersion])

  /* ------------------------- keyboard navigation ------------------------- */
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    if (rows.length === 0) return
    const cur = state.selectedId ? rowIds.indexOf(state.selectedId) : -1
    const nextIdx =
      e.key === 'ArrowDown' ? Math.min(rows.length - 1, cur < 0 ? 0 : cur + 1) : Math.max(0, cur < 0 ? 0 : cur - 1)
    const row = rows[nextIdx]
    if (!row) return
    trafficStore.select(row.id)
    const el = tableRef.current
    if (!el) return
    // upstream keyboard scroll steps (spec §4.5): ArrowUp -25px / ArrowDown +35px
    el.scrollTop += e.key === 'ArrowDown' ? 35 : -25
    const rowTop = nextIdx * rowH
    if (rowTop < el.scrollTop) el.scrollTop = rowTop
    else if (rowTop + rowH > el.scrollTop + el.clientHeight) el.scrollTop = rowTop + rowH - el.clientHeight
  }

  /* ------------------------------ columns ------------------------------ */
  const columns: ColumnDef[] = [
    {
      id: 'ssl',
      title: translate("SSL"),
      width: 50,
      render: (row) => {
        const encrypted = row.request.scheme === 'https' || row.request.scheme === 'wss' || row.request.method === 'CONNECT'
        return encrypted ? <span className="ssl-lock" title={translate("Encrypted")}>🔒</span> : <span className="cell-none" />
      }
    },
    {
      id: 'statusIcon',
      title: translate("Status Icon"),
      width: 20,
      render: (row) => <span className="cell-dot">{statusDot(row)}</span>
    },
    {
      id: 'id',
      title: translate("ID"),
      width: 30,
      render: (row) => (
        <span className="cell-idx">
          {row.seq}
        </span>
      )
    },
    {
      id: 'url',
      title: translate("URL"),
      width: urlWidth,
      render: (row, needle) => {
        const url = rowUrl(row)
        const content = needle ? highlightMatches(url, needle) : url
        return (
          <span className={'cell-url' + (settings?.truncationStyle === 'head' ? ' truncate-head' : '')} title={url}>
            {row.strike ? <s>{content}</s> : content}
          </span>
        )
      }
    },
    {
      id: 'client',
      title: translate("Client"),
      width: 160,
      render: (row) => {
        const client = state.clients.find((c) => c.processName === row.client?.processName)
        return (
          <span className="cell-client" title={row.client?.displayName ?? row.client?.processName ?? ''}>
            {client?.icon ? <img src={`data:image/png;base64,${client.icon}`} alt="" className="client-icon" /> : null}
            <span className="client-name">{row.client?.displayName ?? row.client?.processName ?? '–'}</span>
          </span>
        )
      }
    },
    {
      id: 'host',
      title: translate("Host"),
      width: 150,
      render: (row) => (
        <span className="cell-url" title={row.request.host}>
          {row.request.host}
        </span>
      )
    },
    {
      id: 'hostHeader',
      title: translate("Host Header"),
      width: 150,
      render: (row) => {
        const host = headerValueOf(row.request.headers, 'host') ?? row.request.host
        return (
          <span className="cell-url" title={host}>
            {host}
          </span>
        )
      }
    },
    {
      id: 'path',
      title: translate("Path"),
      width: 150,
      render: (row) => (
        <span className="cell-url" title={row.request.path}>
          {row.request.path}
        </span>
      )
    },
    {
      id: 'method',
      title: translate("Method"),
      width: 85,
      render: (row) => methodBadge(row.request.method)
    },
    {
      id: 'status',
      title: translate("Status"),
      width: 90,
      render: (row) => statusCell(row)
    },
    {
      id: 'date',
      title: translate("Date"),
      width: 80,
      render: (row) => <span className="cell-time">{new Date(row.startedAt).toLocaleDateString()}</span>
    },
    {
      id: 'time',
      title: translate("Time"),
      width: 100,
      render: (row) => <span className="cell-time">{formatTimestamp(row.startedAt, settings ?? {})}</span>
    },
    {
      id: 'duration',
      title: translate("Duration"),
      width: 104,
      render: (row) => <span className="cell-duration">{row.state === 'active' ? '–' : formatDuration(row.duration)}</span>
    },
    {
      id: 'timeComplete',
      title: translate("Time Complete"),
      width: 120,
      render: (row) => <span className="cell-time">{row.state === 'active' ? '–' : formatTimestamp(row.startedAt + (row.duration || 0), settings ?? {})}</span>
    },
    {
      id: 'reqSize',
      title: translate("Request"),
      width: 104,
      render: (row) => <span className="cell-size">{row.request.bodySize > 0 ? formatSize(row.request.bodySize) : '–'}</span>
    },
    {
      id: 'resSize',
      title: translate("Response"),
      width: 104,
      render: (row) => <span className="cell-size">{row.response && row.response.bodySize > 0 ? formatSize(row.response.bodySize) : '–'}</span>
    },
    {
      id: 'resSizeC',
      title: translate("Response Body Size (Compressed)"),
      width: 150,
      render: () => <span className="cell-size">–</span>
    },
    {
      id: 'reqSizeC',
      title: translate("Request Body Size (Compressed)"),
      width: 150,
      render: () => <span className="cell-size">–</span>
    },
    {
      id: 'edited',
      title: translate("Edited"),
      width: 70,
      render: (row) =>
        row.edited && (row.edited.requestEdited || row.edited.responseEdited || row.edited.mapLocal || row.edited.mapRemote) ? (
          <span className="edited-badge" title={translate("Edited by rules")}>
            ✓
          </span>
        ) : (
          <span className="cell-none" />
        )
    },
    {
      id: 'tools',
      title: translate("Debugging Tools"),
      width: 140,
      render: (row) =>
        row.tools && (row.tools.breakpoint || row.tools.scripted || row.tools.blocked || row.tools.repeated) ? (
          <span className="tools-badge" title={translate("Affected by tools")}>
            ⚒
          </span>
        ) : (
          <span className="cell-none" />
        )
    },
    {
      id: 'graphqlQuery',
      title: translate("Query name (GraphQL)"),
      width: 120,
      render: (row) => (
        <span className="cell-url" title={graphqlQueryName(row)}>
          {graphqlQueryName(row)}
        </span>
      )
    },
    {
      id: 'comment',
      title: translate("Comment"),
      width: 120,
      render: (row) =>
        row.comment ? (
          <span className="cell-comment" title={row.comment}>
            📝 {row.comment}
          </span>
        ) : (
          <span className="cell-none" />
        )
    }
  ]

  // Custom header columns (enabled only), appended after the built-ins.
  const customColumns: ColumnDef[] = useMemo(() => {
    const cfg = settings?.customHeaderColumns
    const defs: ColumnDef[] = []
    for (const c of cfg?.request ?? []) {
      if (!c.enabled) continue
      defs.push({
        id: `reqH:${c.key.toLowerCase()}`,
        title: c.key,
        width: CUSTOM_COL_WIDTH,
        render: (row) => <span className="cell-custom" title={headerValueOf(row.request.headers, c.key)}>{headerValueOf(row.request.headers, c.key) ?? '–'}</span>
      })
    }
    for (const c of cfg?.response ?? []) {
      if (!c.enabled) continue
      defs.push({
        id: `respH:${c.key.toLowerCase()}`,
        title: c.key,
        width: CUSTOM_COL_WIDTH,
        render: (row) => <span className="cell-custom" title={headerValueOf(row.response?.headers, c.key)}>{headerValueOf(row.response?.headers, c.key) ?? '–'}</span>
      })
    }
    return defs
  }, [settings?.customHeaderColumns])

  const enabledColumns = useMemo(() => normalizeColumns(settings?.columns), [settings?.columns])
  const visibleColumns = useMemo(() => {
    const base = columns.filter((c) => enabledColumns.includes(c.id))
    const order = settings?.columnOrder ?? [...base, ...customColumns].map((c) => c.id)
    return [...base, ...customColumns].map((c) => ({ ...c, width: dragWidths[c.id] ?? settings?.columnWidths?.[c.id] ?? c.width }))
      .sort((a, b) => (order.includes(a.id) ? order.indexOf(a.id) : 999) - (order.includes(b.id) ? order.indexOf(b.id) : 999))
  }, [columns, enabledColumns, customColumns, settings?.columnOrder, settings?.columnWidths, dragWidths])

  /* --------------------- selection / action helpers --------------------- */
  const openRowMenu = (e: React.MouseEvent, row: TrafficRow): void => {
    e.preventDefault()
    if (!state.selectedIds.includes(row.id)) trafficStore.select(row.id)
    const cell = (e.target as HTMLElement).closest('.tt-cell')
    setMenu({ x: e.clientX, y: e.clientY, row, cellText: (cell?.textContent ?? '').trim() })
  }

  async function detailsFor(ids: string[]): Promise<Transaction[]> {
    const out: Transaction[] = []
    for (const id of ids) {
      const local = trafficStore.localDetail(id)
      if (local) {
        out.push(local)
        continue
      }
      let d: Transaction | null
      try { d = await api.engineGetDetail(id, true) }
      catch (error) {
        toast.show({ title: 'Could not read complete captured bodies', description: String(error), variant: 'destructive' })
        return []
      }
      if (d) out.push(d as unknown as Transaction)
    }
    return out
  }

  async function copyAs(row: TrafficRow, generate: (t: Transaction) => string): Promise<void> {
    // reuse the local+engine reader: engine-only lookups dropped imported rows
    const ts = await detailsFor([row.id])
    const detail = ts[0]
    if (!detail) return
    await navigator.clipboard.writeText(generate(detail))
  }

  /** Copy as ▸ payload builders (spec §3). */
  async function copyAsPart(part: 'raw' | 'reqHeader' | 'reqCookie' | 'reqBody' | 'resHeader' | 'resCookie' | 'resBody' | 'markdown' | 'csv'): Promise<void> {
    if (!menu) return
    const ts = await detailsFor([menu.row.id])
    const t = ts[0]
    if (!t) return
    let text = ''
    switch (part) {
      case 'raw':
        text = rawRequestResponse(t)
        break
      case 'reqHeader':
        text = t.request.headers.map((h) => `${h.name}: ${h.value}`).join('\n')
        break
      case 'reqCookie':
        text = headerValueOf(t.request.headers, 'cookie') ?? ''
        break
      case 'reqBody':
        text = b64ToText(t.request.body) ?? ''
        break
      case 'resHeader':
        text = (t.response?.headers ?? []).map((h) => `${h.name}: ${h.value}`).join('\n')
        break
      case 'resCookie':
        text = (t.response?.headers ?? [])
          .filter((h) => h.name.toLowerCase() === 'set-cookie')
          .map((h) => h.value)
          .join('\n')
        break
      case 'resBody':
        text = b64ToText(t.response?.body) ?? ''
        break
      case 'markdown':
        text = markdownTable(ts)
        break
      case 'csv': {
        const targetRows = state.selectedIds.map((id) => state.byId.get(id)).filter((r): r is TrafficRow => !!r)
        text = toCsv(targetRows.length > 0 ? targetRows : [menu.row])
        break
      }
    }
    await navigator.clipboard.writeText(text)
  }

  /** Export bodies / raw message of the (multi-)selected rows to files. */
  async function exportRowsAs(part: 'reqBody' | 'resBody' | 'raw'): Promise<void> {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    const ts = await detailsFor(ids)
    if (ts.length === 0) {
      window.alert('No request details available to export.')
      return
    }
    const fileOf = (t: Transaction): { name: string; text?: string; base64?: string } => {
      if (part === 'raw') return { name: exportFileName(t, '.txt'), text: rawRequestResponse(t) }
      const b64 = part === 'reqBody' ? t.request.body : t.response?.body
      const text = b64ToText(b64)
      if (text !== null) return { name: exportFileName(t, '.txt'), text }
      return { name: exportFileName(t, '.bin'), base64: b64 }
    }
    if (ts.length === 1) {
      const f = fileOf(ts[0])
      await api.saveData({ defaultName: f.name, text: f.text, base64: f.base64 })
      return
    }
    await api.exportFolder({
      defaultName: folderName('requests'),
      files: ts.map((t) => {
        const f = fileOf(t)
        return { name: f.name, text: f.text ?? '' }
      })
    })
  }

  /** Save this Request (Ctrl+Shift+S): export the raw request+response to file(s). */
  async function saveRequests(): Promise<void> {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    const ts = await detailsFor(ids)
    if (ts.length === 0) {
      window.alert('No request details available to save.')
      return
    }
    if (ts.length === 1) {
      await api.saveData({ defaultName: exportFileName(ts[0], '.txt'), text: rawRequestResponse(ts[0]) })
      return
    }
    await api.exportFolder({
      defaultName: folderName('requests'),
      files: ts.map((t) => ({ name: exportFileName(t, '.txt'), text: rawRequestResponse(t) }))
    })
  }

  /** Export the (multi-)selected rows in our session format ("as Proxyman Log"). */
  async function exportProxymanLog(): Promise<void> {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    const ts = await detailsFor(ids)
    if (ts.length === 0) {
      window.alert('No traffic to export.')
      return
    }
    const path = await api.showSaveDialog({ title: 'Export Proxyman Log', defaultPath: 'traffic.proxymanlogv2', filters: [{ name: 'Proxyman Log V2', extensions: ['proxymanlogv2'] }] })
    if (path) await api.saveSession(path, { version: 2, createdAt: Date.now(), transactions: ts })
  }

  /** Export the (multi-)selected rows as HAR / CSV. */
  async function exportSelected(kind: 'har' | 'csv'): Promise<void> {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    if (kind === 'har') {
      const ts = await detailsFor(ids)
      if (ts.length === 0) {
        window.alert('No traffic to export.')
        return
      }
      await exportHar(ts)
      return
    }
    const targetRows = ids.map((id) => state.byId.get(id)).filter((r): r is TrafficRow => !!r)
    if (targetRows.length === 0) return
    const path = await api.showSaveDialog({
      title: translate("Export CSV"),
      defaultPath: 'traffic.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (!path) return
    await api.writeFile(path, toCsv(targetRows))
  }

  /** Highlight helpers applied to the whole (multi-)selection. */
  function applyHighlight(colorIndex: number | undefined): void {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    for (const id of ids) void api.setHighlight(id, colorIndex)
  }
  function applyStrike(): void {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    const next = !menu.row.strike
    for (const id of ids) void api.setStrike(id, next)
  }
  function applyPinned(): void {
    if (!menu) return
    window.dispatchEvent(new CustomEvent('pin-domain', { detail: menu.row.request.host }))
  }
  function deleteSelected(): void {
    if (!menu) return
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    for (const id of ids) trafficStore.deleteRow(id)
  }
  function repeatSelected(): void {
    if (!menu) return
    if (!navigator.onLine) { toast.show({ title: translate("You are offline"), description: translate("Connect to the internet before repeating this request.") }); return }
    const ids = state.selectedIds.length > 0 ? state.selectedIds : [menu.row.id]
    for (const id of ids) void api.engineRepeat({ id, times: 1 })
  }
  function toggleSslProxying(): void {
    if (!menu) return
    const host = menu.row.request.host
    const enabled = !sslProxyHosts.has(host)
    if (enabled) sslProxyHosts.add(host)
    else sslProxyHosts.delete(host)
    // App.tsx listens to 'enable-ssl-domain'; 'disable-ssl-domain' needs a
    // matching listener there (see handoff_table.md wiring note).
    window.dispatchEvent(new CustomEvent(enabled ? 'enable-ssl-domain' : 'disable-ssl-domain', { detail: host }))
  }

  /**
   * Export the visible session as OpenAPI (Proxyman "Export → OpenAPI HTML /
   * YAML Schema"): bodies fetched for schema inference, capped for safety.
   */
  async function exportOpenApi(format: 'html' | 'yaml'): Promise<void> {
    const targets = rows.slice(0, 300)
    if (targets.length === 0) {
      window.alert('No traffic to export.')
      return
    }
    // local+engine reader: imported session/HAR rows keep their bodies here too
    const details = await detailsFor(targets.map((r) => r.id))
    const transactions = details
    if (format === 'yaml') {
      // single host → one file; multi host → Proxyman-style `<name>_…folder`
      // directory with one YAML per host
      const hostSpecs = buildHostSpecs(transactions)
      if (hostSpecs.length <= 1) {
        const spec = hostSpecs[0]?.spec ?? buildOpenApiSpec(transactions).spec
        const r = await api.saveData({ defaultName: 'api-schema.yaml', text: specToYaml(spec) })
        if (r.ok) window.alert(`YAML schema exported (${targets.length} requests).`)
        return
      }
      const r = await api.exportFolder({
        defaultName: folderName('openapi'),
        files: hostSpecs.map((h) => ({ name: `${h.host}.yaml`, text: specToYaml(h.spec) }))
      })
      if (r.ok) window.alert(`YAML schemas exported to ${r.dir} (${r.count} hosts).`)
      return
    }
    const { spec } = buildOpenApiSpec(transactions)
    const r = await api.saveData({ defaultName: 'api-documentation.html', text: generateSwaggerHtml(spec) })
    if (r.ok) window.alert(`OpenAPI HTML exported (${targets.length} requests). Open it in a browser to browse the API.`)
  }

  async function promptComment(row: TrafficRow): Promise<void> {
    // COMMENT_FLOW dialog (App renders it); falls back to prompt if App is not wired
    window.dispatchEvent(
      new CustomEvent('open-comment-flow', { detail: { ids: [row.id], initial: row.comment ?? '', target: `${row.request.method} ${row.request.host}` } })
    )
  }

  /* ------------------------ row context menu (§3) ------------------------ */
  const openTools = (target: string): void => {
    window.dispatchEvent(new CustomEvent('rules-open-target', { detail: target }))
  }

  const menuItems: CtxMenuEntry[] = useMemo(() => {
    if (!menu) return []
    const multi = state.selectedIds.length > 1
    const n = multi ? state.selectedIds.length : 1
    const sslOn = sslProxyHosts.has(menu.row.request.host)
    const openEditor = (): void => {
      // App.tsx fetches the request and opens Compose prefilled
      window.dispatchEvent(new CustomEvent('edit-repeat', { detail: menu.row.id }))
    }
    return [
      {
        type: 'item',
        label: multi ? `Copy ${n} URLs` : 'Copy URL',
        icon: <Icon name="copy" />,
        shortcut: 'Ctrl+C',
        onClick: () => {
          const ids = multi ? state.selectedIds : [menu.row.id]
          const urls = ids
            .map((id) => state.byId.get(id))
            .filter((r): r is TrafficRow => !!r)
            .map(rowUrl)
          void navigator.clipboard.writeText(urls.join('\n'))
        }
      },
      { type: 'item', label: translate("Copy cURL"), disabled: multi, shortcut: 'Ctrl+Shift+C', onClick: () => void copyAs(menu.row, (t) => toCurl(t, settings)) },
      { type: 'item', label: translate("Copy Cell Value"), onClick: () => void navigator.clipboard.writeText(menu.cellText) },
      {
        type: 'sub',
        label: translate("Copy as"),
        items: [
          { type: 'item', label: translate("Raw Request & Response"), onClick: () => void copyAsPart('raw') },
          { type: 'separator' },
          { type: 'item', label: translate("Request Header"), onClick: () => void copyAsPart('reqHeader') },
          { type: 'item', label: translate("Request Cookie"), onClick: () => void copyAsPart('reqCookie') },
          { type: 'item', label: translate("Request Body"), onClick: () => void copyAsPart('reqBody') },
          { type: 'separator' },
          { type: 'item', label: translate("Response Header"), onClick: () => void copyAsPart('resHeader') },
          { type: 'item', label: translate("Response Set-Cookie"), onClick: () => void copyAsPart('resCookie') },
          { type: 'item', label: translate("Response Body"), onClick: () => void copyAsPart('resBody') },
          { type: 'separator' },
          { type: 'item', label: translate("Markdown Table"), onClick: () => void copyAsPart('markdown') },
          { type: 'item', label: translate("CSV"), onClick: () => void copyAsPart('csv') },
          { type: 'separator' },

        ]
      },
      { type: 'separator' },
      { type: 'item', label: multi ? `Repeat ${n} requests` : 'Repeat', icon: <Icon name="repeat" />, shortcut: 'Ctrl+Enter', onClick: repeatSelected },
      {
        type: 'item',
        label: translate("Edit and Repeat..."), inset: true,
        shortcut: 'Ctrl+Alt+Enter',
        disabled: multi,
        onClick: openEditor
      },
      { type: 'sub', label: translate("Extensions"), items: [
{ type: 'item', label: translate("HTTPie"), onClick: () => void copyAs(menu.row, toHttpie) },
          { type: 'item', label: translate("Python"), onClick: () => void copyAs(menu.row, toPython) },
          { type: 'item', label: translate("Fetch"), onClick: () => void copyAs(menu.row, toFetch) },
{ type: 'item', label: translate("Repeat 10 times"), onClick: () => { if(!navigator.onLine) { toast.show({title:translate("You are offline")}); return }; void api.engineRepeat({ id: menu.row.id, times: 10 }) } },
      {
        type: 'item',
        label: translate("Repeat Advanced…"),
        onClick: () => setRepeatAdv({ id: menu.row.id, name: `${menu.row.request.method} ${menu.row.request.path}` })
      }
      ] },
      { type: 'separator' },
      { type: 'item', label: translate("Pin"), icon: <Icon name="pin" />, onClick: applyPinned },
      { type: 'item', label: multi ? `Save ${n} Requests` : 'Save this Request', inset: true, shortcut: 'Ctrl+Shift+S', onClick: () => void saveRequests() },
      { type: 'separator' },
      {
        type: 'sub',
        label: translate("Tools"),
        icon: <Icon name="wrench" />,
        items: [
          { type: 'item', label: translate("Breakpoint..."), disabled: multi, onClick: () => openTools('breakpoint') },
          { type: 'separator' },
          { type: 'item', label: multi ? translate('Map Local for {count} requests', {count:n}) : 'Map Local...', onClick: () => openTools('mapLocal') },
          { type: 'item', label: translate("Map Remote..."), disabled: multi, onClick: () => openTools('mapRemote') },
          { type: 'separator' },
          { type: 'item', label: translate("Scripting..."), disabled: multi, onClick: () => window.dispatchEvent(new CustomEvent('palette-command', { detail: 'scripting' })) },
          { type: 'separator' },
          { type: 'item', label: translate("Block List..."), disabled: multi, onClick: () => openTools('blockList') },
          { type: 'item', label: translate("Allow List..."), disabled: multi, onClick: () => openTools('allowList') },
          { type: 'separator' },
          { type: 'item', label: translate("Network Conditions..."), disabled: multi, onClick: () => openTools('networkConditions') },
          {
            type: 'item',
            label: multi ? `Add ${n} items to Diff Pool...` : 'Add to Diff Pool...',
            onClick: () => {
              const ids = multi ? state.selectedIds : [menu.row.id]
              for (const id of ids) window.dispatchEvent(new CustomEvent('add-to-diff-pool', { detail: id }))
            }
          }
        ]
      },
      { type: 'item', label: translate("Add Comment..."), icon: <Icon name="highlight" />, shortcut: 'Ctrl+L', onClick: () => void promptComment(menu.row) },
      {
        type: 'sub',
        label: translate("Highlight"),
        widthPx: 224,
        items: [
          ...HIGHLIGHTS.map((h, i) => ({
            type: 'item' as const,
            label: h.name,
            icon: swatchIcon(h.hex),
            shortcut: i < 9 ? `Ctrl+Shift+${i + 1}` : undefined,
            onClick: () => applyHighlight(i)
          })),
          { type: 'separator' },
          { type: 'item', label: translate("Strikethrough"), shortcut: 'Ctrl+/', onClick: applyStrike },
          { type: 'separator' },
          { type: 'item', label: translate("Reset"), shortcut: 'Ctrl+0', onClick: () => applyHighlight(undefined) }
        ]
      },
      { type: 'separator' },
      {
        type: 'sub',
        label: translate("Export"),
        icon: <Icon name="export" />,
        items: [
          { type: 'item', label: translate("as Proxyman Log"), onClick: () => void exportProxymanLog() },
          { type: 'separator' },
          { type: 'item', label: translate("as HAR (HTTP Archive)"), onClick: () => void exportSelected('har') },
          { type: 'item', label: translate("as CSV"), onClick: () => void exportSelected('csv') },
          { type: 'separator' },
          { type: 'item', label: translate("Request Body"), onClick: () => void exportRowsAs('reqBody') },
          { type: 'item', label: translate("Response Body"), onClick: () => void exportRowsAs('resBody') },
          { type: 'item', label: translate("Raw Request & Response"), onClick: () => void exportRowsAs('raw') },
          { type: 'separator' },
          {
            type: 'sub',
            label: translate("OpenAPI"),
            items: [
              { type: 'item', label: translate("YAML Schema..."), onClick: () => void exportOpenApi('yaml') },
              { type: 'separator' },
              { type: 'item', label: translate("HTML..."), onClick: () => void exportOpenApi('html') }
            ]
          }
        ]
      },
      { type: 'separator' },
      { type: 'item', label: sslOn ? 'Disable SSL Proxying' : 'Enable SSL Proxying', disabled: multi, inset: true, onClick: toggleSslProxying },
      { type: 'separator' },
      { type: 'item', label: translate("Delete"), icon: <Icon name="trash" />, shortcut: '⌫', onClick: deleteSelected }
    ]
  }, [menu, state.selectedIds, state.byId])

  /* --------------------- header context menu (§3.1) --------------------- */
  const toggleBuiltin = (id: string): void => {
    const cfg = normalizeColumns(settings?.columns)
    const next = cfg.includes(id) ? cfg.filter((x) => x !== id) : [...cfg, id]
    onSettingsChange({ columns: next })
  }
  const toggleCustom = (side: 'request' | 'response', key: string): void => {
    const cfg = settings?.customHeaderColumns ?? { request: [], response: [] }
    const list = cfg[side]
    const existing = list.find((x) => x.key.toLowerCase() === key.toLowerCase())
    const next = existing
      ? list.map((x) => (x.key.toLowerCase() === key.toLowerCase() ? { ...x, enabled: !x.enabled } : x))
      : [...list, { key, enabled: true }]
    onSettingsChange({ customHeaderColumns: { ...cfg, [side]: next } })
  }
  const addCustom = async (side: 'request' | 'response'): Promise<void> => {
    const key = await requestInput({title:translate("Add Header Column"),label:side === 'request' ? 'Request Header Name' : 'Response Header Name',initial:'Content-Type'})
    if (!key || !key.trim()) return
    const cfg = settings?.customHeaderColumns ?? { request: [], response: [] }
    if (cfg[side].some((x) => x.key.toLowerCase() === key.trim().toLowerCase())) {
      // re-adding an existing (disabled) column just enables it
      toggleCustom(side, key.trim())
      return
    }
    onSettingsChange({ customHeaderColumns: { ...cfg, [side]: [...cfg[side], { key: key.trim(), enabled: true }] } })
  }
  const resetColumns = (): void => {
    onSettingsChange({
      columns: DEFAULT_COLUMNS, columnWidths: {}, columnOrder: undefined, trafficSort: undefined,
      customHeaderColumns: {
        request: SUGGESTED_REQUEST_HEADERS.map((key) => ({ key, enabled: false })),
        response: SUGGESTED_RESPONSE_HEADERS.map((key) => ({ key, enabled: false }))
      }
    })
  }

  const headerMenuItems: CtxMenuEntry[] = useMemo(() => {
    const enabled = normalizeColumns(settings?.columns)
    const columnsByIdAll = new Map(columns.map((c) => [c.id, c]))
    const checkboxItems: CtxMenuEntry[] = COLUMN_MENU_ORDER.map((id) => {
      const col = columnsByIdAll.get(id)
      return {
        type: 'checkbox' as const,
        label: id === 'reqSize' ? 'Request Body Size' : id === 'resSize' ? 'Response Body Size' : col?.title ?? id,
        checked: enabled.includes(id),
        onClick: () => toggleBuiltin(id)
      }
    })
    const headerSub = (side: 'request' | 'response'): CtxMenuEntry => ({
      type: 'sub',
      label: side === 'request' ? 'Request Headers' : 'Response Headers',
      items: [
        { type: 'item', label: translate("Add Header Column..."), onClick: () => addCustom(side) },
        { type: 'separator' },
        ...(settings?.customHeaderColumns?.[side] ?? (side === 'request' ? SUGGESTED_REQUEST_HEADERS : SUGGESTED_RESPONSE_HEADERS).map((key) => ({ key, enabled: false }))).map(
          (c) =>
            ({
              type: 'checkbox' as const,
              label: c.key,
              checked: c.enabled,
              onClick: () => toggleCustom(side, c.key)
            }) as CtxMenuEntry
        )
      ]
    })
    return [
      ...checkboxItems,
      { type: 'separator' },
      { type: 'checkbox', label: translate("Query name (GraphQL)"), checked: enabled.includes('graphqlQuery'), onClick: () => toggleBuiltin('graphqlQuery') },
      { type: 'separator' },
      headerSub('request'),
      headerSub('response'),
      { type: 'item', label: translate("Manage Header Columns..."), onClick: () => setColumnsOpen(true) },
      { type: 'item', label: translate("Reset all columns"), onClick: resetColumns }
    ]
  }, [settings?.columns, settings?.customHeaderColumns, columns])

  return (
    <div
      className="traffic-table"
      style={{ '--row-height': `${rowH}px`, fontSize: `${tableFontSize}px` } as React.CSSProperties}
    >
      <div
        className="tt-header"
        style={{ minWidth: totalWidth(visibleColumns) }}
        onContextMenu={(e) => {
          e.preventDefault()
          setHeaderMenu({ x: e.clientX, y: e.clientY })
        }}
      >
        {visibleColumns.map((col) => (
          <div key={col.id} className="tt-hcell" style={{ width: col.width, position: 'relative' }} title={translate("Click to sort; drag to reorder; right-click to manage columns")}
            draggable onDragStart={(e) => e.dataTransfer.setData('application/x-openproxyman-column', col.id)}
            onDragOver={(e) => { if (e.dataTransfer.types.includes('application/x-openproxyman-column')) e.preventDefault() }}
            onDrop={(e) => {
              const id = e.dataTransfer.getData('application/x-openproxyman-column')
              if (!id || id === col.id) return
              e.preventDefault(); e.stopPropagation()
              const order = settings?.columnOrder ?? [...columns, ...customColumns].map((c) => c.id)
              const next = order.filter((key) => key !== id); next.splice(Math.max(0, next.indexOf(col.id)), 0, id)
              onSettingsChange({ columnOrder: next })
            }}
            onClick={() => onSettingsChange({ trafficSort: settings?.trafficSort?.field !== col.id ? { field: col.id, direction: 'asc' } : settings.trafficSort.direction === 'asc' ? { field: col.id, direction: 'desc' } : undefined })}>
            {col.id === 'statusIcon' ? '' : col.title}{settings?.trafficSort?.field === col.id ? (settings.trafficSort.direction === 'asc' ? ' ↑' : ' ↓') : ''}
            {col.id !== 'statusIcon' && <span className="tt-resize-handle" role="separator" aria-label={translate('Resize {column}', {column:col.title})} onMouseDown={(e) => resizeColumn(e, col)} onClick={(e) => e.stopPropagation()} draggable={false} />}
          </div>
        ))}
      </div>
      <div className="tt-body" ref={tableRef} tabIndex={0} onScroll={onScroll} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
        {rows.length === 0 && <div className="tt-empty-overlay">{state.rows.length ? translate("No matching requests. Change or reset your filters.") : translate("No requests yet. Send traffic through the proxy to get started.")}</div>}
        <div style={{ height: totalH, position: 'relative', minWidth: totalWidth(visibleColumns) }}>
          {visible.map((row, i) => {
            const idx = start + i
            const selected = row.id === state.selectedId || state.selectedIds.includes(row.id)
            const zebra = idx % 2 === 0 ? 'even' : 'odd'
            const old = trafficStore.oldIds.has(row.id) ? ' old' : ''
            const hl = row.highlight !== undefined && row.highlight >= 0 && row.highlight < HIGHLIGHTS.length ? ` hl-${row.highlight + 1}` : ''
            return (
              <div
                key={row.id}
                className={`tt-row ${zebra}${selected ? ' selected' : ''}${hl}${old}`}
                style={{ top: idx * rowH, height: rowH, minWidth: totalWidth(visibleColumns) }}
                onClick={(e) => trafficStore.selectMulti(row.id, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }, rowIds)}
                onDoubleClick={() => {
                  trafficStore.select(row.id)
                  onOpenDetail(row.id)
                }}
                onContextMenu={(e) => openRowMenu(e, row)}
              >
                {visibleColumns.map((col) => (
                  <div key={col.id} className="tt-cell" style={{ width: col.width }}>
                    {col.render(row, filterNeedle)}
                  </div>
                ))}
              </div>
            )
          })}
        </div>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
      {headerMenu && <ContextMenu x={headerMenu.x} y={headerMenu.y} items={headerMenuItems} onClose={() => setHeaderMenu(null)} />}
      {columnsOpen && (
        <CustomColumnsDialog
          settings={settings}
          onSettingsChange={onSettingsChange}
          onClose={() => setColumnsOpen(false)}
        />
      )}
      {repeatAdv && (
        <RepeatAdvancedDialog
          rowName={repeatAdv.name}
          onClose={() => setRepeatAdv(null)}
          onRun={(times, intervalMs, concurrency) => { if(!navigator.onLine) { toast.show({title:translate("You are offline")}); return }; void api.engineRepeat({ id: repeatAdv.id, times, intervalMs, concurrency }) }}
        />
      )}
    </div>
  )
}

/** Manage custom header columns: two panels (request/response) of checkbox + key rows. */
function CustomColumnsDialog({
  settings,
  onSettingsChange,
  onClose
}: {
  settings?: AppSettings
  onSettingsChange(patch: Partial<AppSettings>): void
  onClose(): void
}): React.JSX.Element {
  const [columnMenu, setColumnMenu] = useState<{ x: number; y: number; side: 'request' | 'response'; key: string; enabled: boolean } | null>(null)
  const [newColumn, setNewColumn] = useState<{ side: 'request' | 'response'; key: string } | null>(null)
  const cfg = settings?.customHeaderColumns ?? { request: [], response: [] }
  const ensureSuggestions = (side: 'request' | 'response', list: CustomColumnDef[]): CustomColumnDef[] => {
    if (list.length > 0) return list
    return (side === 'request' ? SUGGESTED_REQUEST_HEADERS : SUGGESTED_RESPONSE_HEADERS).map((key) => ({ key, enabled: false }))
  }
  const update = (side: 'request' | 'response', next: CustomColumnDef[]): void => {
    onSettingsChange({ customHeaderColumns: { ...cfg, [side]: next } })
  }
  const addColumn = (side: 'request' | 'response'): void => {
    setNewColumn({ side, key: 'Content-Type' })
  }
  const saveColumn = (): void => {
    if (!newColumn) return
    const { side, key } = newColumn
    if (!key || !key.trim()) return
    setNewColumn(null)
    const list = ensureSuggestions(side, cfg[side])
    if (list.some((x) => x.key.toLowerCase() === key.trim().toLowerCase())) {
      update(side, list.map((x) => (x.key.toLowerCase() === key.trim().toLowerCase() ? { ...x, enabled: true } : x)))
      return
    }
    update(side, [...list, { key: key.trim(), enabled: true }])
  }
  const removeColumn = (side: 'request' | 'response', key: string): void => {
    update(side, ensureSuggestions(side, cfg[side]).filter((x) => x.key.toLowerCase() !== key.toLowerCase()))
  }
  const toggleColumn = (side: 'request' | 'response', key: string): void => {
    update(
      side,
      ensureSuggestions(side, cfg[side]).map((x) => (x.key.toLowerCase() === key.toLowerCase() ? { ...x, enabled: !x.enabled } : x))
    )
  }
  const panel = (side: 'request' | 'response'): React.JSX.Element => (
    <div className="cc-panel">
      <div className="cc-panel-title">{side === 'request' ? translate("Request Headers") : translate("Response Headers")}</div>
      <div className="cc-list">
        {ensureSuggestions(side, cfg[side]).map((c) => (
          <label key={side + c.key} className="cc-row" onContextMenu={(e) => { e.preventDefault(); setColumnMenu({ x: e.clientX, y: e.clientY, side, key: c.key, enabled: c.enabled }) }}>
            <input type="checkbox" checked={c.enabled} onChange={() => toggleColumn(side, c.key)} />
            <span className="cc-key">{c.key}</span>
            <button
              className="cc-del"
              title={translate("Delete column")}
              onClick={(e) => {
                e.preventDefault()
                removeColumn(side, c.key)
              }}
            >
              ✕
            </button>
          </label>
        ))}
      </div>
      <div className="cc-actions">
        <button className="rw-btn" title={translate("Add column")} onClick={() => addColumn(side)}>
          +
        </button>
      </div>
    </div>
  )
  return (
    <div className="repeat-modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      {columnMenu && <ContextMenu x={columnMenu.x} y={columnMenu.y} onClose={() => setColumnMenu(null)} items={[
        { type: 'item', label: translate("Add Column..."), onClick: () => addColumn(columnMenu.side) },
        { type: 'item', label: translate("Delete"), onClick: () => removeColumn(columnMenu.side, columnMenu.key) },
        { type: 'item', label: columnMenu.enabled ? 'Disable' : 'Enable', onClick: () => toggleColumn(columnMenu.side, columnMenu.key) }
      ]} />}
      <div className="repeat-modal cc-modal">
        <div className="repeat-modal-title">{translate("Custom Header Columns")}</div>
        <div className="cc-subtitle">{translate("Get the value of Request/Response headers and display it as a column on the traffic table.")}</div>
        {newColumn && <div className="cc-add-column" role="dialog" aria-label={translate("Add Header Column")}><label>{newColumn.side === 'request' ? translate("Request Header Name") : translate("Response Header Name")}<input autoFocus aria-label={translate("Header column name")} value={newColumn.key} onChange={e => setNewColumn({ ...newColumn, key: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') saveColumn() }} /></label><button className="rw-btn" onClick={() => setNewColumn(null)}>{translate("Cancel")}</button><button className="rw-btn" disabled={!/^[!#$%&'*+.^_`|~\w-]+$/.test(newColumn.key.trim())} onClick={saveColumn}>{translate("Add Column")}</button></div>}
        <div className="cc-panels">
          {panel('request')}
          {panel('response')}
        </div>
        <div className="cc-footer">{translate("To manage the default columns, right-click on the table header.")}</div>
        <div className="repeat-modal-actions">
          <button className="rw-btn primary" onClick={onClose}>
            {translate("Done")}</button>
        </div>
      </div>
    </div>
  )
}

/** Repeat Advanced: times, interval between batches, in-flight concurrency. */
function RepeatAdvancedDialog({
  rowName,
  onClose,
  onRun
}: {
  rowName: string
  onClose(): void
  onRun(times: number, intervalMs: number, concurrency: number): void
}): React.JSX.Element {
  const [times, setTimes] = useState('10')
  const [intervalMs, setIntervalMs] = useState('1000')
  const [concurrency, setConcurrency] = useState('1')
  const run = (): void => {
    const t = Math.max(1, parseInt(times, 10) || 1)
    const iv = Math.max(0, parseInt(intervalMs, 10) || 0)
    const cc = Math.max(1, parseInt(concurrency, 10) || 1)
    onRun(t, iv, cc)
    onClose()
  }
  return (
    <div className="repeat-modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="repeat-modal">
        <div className="repeat-modal-title">{translate("Repeat Advanced")}</div>
        <div className="repeat-modal-row mono">{rowName}</div>
        <label>
          {translate("Times")}<input value={times} onChange={(e) => setTimes(e.target.value.replace(/[^\d]/g, ''))} />
        </label>
        <label>
          {translate("Interval between batches (ms)")}<input value={intervalMs} onChange={(e) => setIntervalMs(e.target.value.replace(/[^\d]/g, ''))} />
        </label>
        <label>
          {translate("Concurrency")}<input value={concurrency} onChange={(e) => setConcurrency(e.target.value.replace(/[^\d]/g, ''))} />
        </label>
        <div className="repeat-modal-actions">
          <button className="rw-btn" onClick={onClose}>
            {translate("Cancel")}</button>
          <button className="rw-btn primary" onClick={run}>
            {translate("Repeat")}</button>
        </div>
      </div>
    </div>
  )
}

function totalWidth(cols: ColumnDef[]): number {
  return cols.reduce((acc, c) => acc + c.width, 0)
}
