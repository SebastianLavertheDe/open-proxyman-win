// OverviewTab: session-level Overview dashboard (Proxyman v26.3.0).
// Spec truth sources (_re_work/ui_spec/): interactions.md §6 (cards, copy,
// empty state, Add a Chart), tokens.md §3.5 + §5.4 (--overview-* theme and
// overview-* class structure), gap_interactions.md G36.
//
// Standalone component: takes rows/live/paused props, no store dependency —
// the app mounts it later (see _re_work/ui_spec/handoff_overview.md):
//   <OverviewTab rows={trafficStore.state.rows} live={engine.recording} paused={trafficStore.paused} />
//
// All aggregation is memoized per rows array inside the component. Time-axis
// charts cover the session in 60 adaptive buckets. Counts and bytes use
// every row so the graphs and headline metrics agree.
//
// Charts are hand-drawn SVG (Requests bars, Bandwidth lines) or div bars
// (distributions); right-click a card to remove it; "Add a Chart" offers the
// remaining cards plus Restore Defaults. Card choices persist locally.
import { DataBarVerticalRegular, ArrowSwapRegular, TimerRegular, AppsRegular, GlobeRegular, DataHistogramRegular, DocumentRegular, ShieldRegular, ShareRegular, AddRegular, CheckmarkCircleRegular, WarningRegular } from '@fluentui/react-icons'
import { trafficStore, useTrafficSelector } from '../store/traffic'
import { AppIcon, findAppClient } from './AppIcon'
import { useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { TrafficRow } from '@shared/protocol'
import './OverviewTab.css'

/* ------------------------------------------------------------------ */
/* Card catalog (interactions.md §6, order + verbatim subtitles)       */
/* ------------------------------------------------------------------ */

export type OverviewCardId =
  | 'requests'
  | 'bandwidth'
  | 'statusCodes'
  | 'topApps'
  | 'topDomains'
  | 'slowestRequests'
  | 'responseTimes'
  | 'contentTypes'
  | 'errorsByDomain'
  | 'largestResponses'
  | 'sslProxying'

export interface OverviewCardMeta {
  id: OverviewCardId
  title: string
  subtitle: string
}

/** All 11 cards in spec order. */
export const OVERVIEW_CARD_CATALOG: Record<OverviewCardId, OverviewCardMeta> = {
  requests: { id: 'requests', title: 'Requests', subtitle: 'Requests over time, with errors and requests in progress.' },
  bandwidth: { id: 'bandwidth', title: 'Bandwidth', subtitle: 'Download and upload speed over time, and its peak.' },
  statusCodes: { id: 'statusCodes', title: 'Status Codes', subtitle: 'Successes, redirects, client and server errors.' },
  topApps: { id: 'topApps', title: 'Top Apps', subtitle: 'By data transferred' },
  topDomains: { id: 'topDomains', title: 'Top Domains', subtitle: 'By data transferred' },
  slowestRequests: { id: 'slowestRequests', title: 'Slowest Requests', subtitle: 'Finished requests, without streams' },
  responseTimes: { id: 'responseTimes', title: 'Response Times', subtitle: 'How many requests finish in under 100 ms, under 1 s, or take longer.' },
  contentTypes: { id: 'contentTypes', title: 'Content Types', subtitle: 'What the data is made of: JSON, images, scripts, media…' },
  errorsByDomain: { id: 'errorsByDomain', title: 'Errors by Domain', subtitle: 'The domains with the most failed requests, and their error rate.' },
  largestResponses: { id: 'largestResponses', title: 'Largest Responses', subtitle: 'The biggest downloads, to trim heavy payloads.' },
  sslProxying: { id: 'sslProxying', title: 'SSL Proxying', subtitle: "How much HTTPS is decrypted, and the domains that aren't yet." }
}

/** Spec card order (interactions.md §6 card list). */
export const OVERVIEW_ALL_CARDS: OverviewCardId[] = [
  'requests',
  'bandwidth',
  'statusCodes',
  'topApps',
  'topDomains',
  'slowestRequests',
  'responseTimes',
  'contentTypes',
  'errorsByDomain',
  'largestResponses',
  'sslProxying'
]

/** Default dashboard observed in Proxyman Windows 26.3.0. */
export const OVERVIEW_DEFAULT_CARDS: OverviewCardId[] = [
  'requests',
  'bandwidth',
  'statusCodes',
  'topApps',
  'topDomains',
  'slowestRequests'
]

/** Cards offered by "Add a Chart" (not on the default board). */
export const OVERVIEW_OPTIONAL_CARDS: OverviewCardId[] = OVERVIEW_ALL_CARDS.filter(
  (id) => !OVERVIEW_DEFAULT_CARDS.includes(id)
)

export interface OverviewTabProps {
  /** Full (unfiltered) session rows from the traffic store. */
  rows: TrafficRow[]
  /** Capturing live traffic (engine recording). */
  live: boolean
  /** Capture paused — shows the PAUSED badge instead of LIVE. */
  paused?: boolean
}

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */

const WINDOW_MINUTES = 60
const VIEW_W = 600
const VIEW_H = 100

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  if (ms >= 86_400_000) return `${Math.floor(ms / 86_400_000)}d ${Math.floor(ms % 86_400_000 / 3_600_000)}h`
  if (ms >= 3_600_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor(ms % 3_600_000 / 60_000)}m`
  const m = Math.floor(ms / 60_000)
  const s = Math.round((ms % 60_000) / 1000)
  return `${m}m ${s}s`
}

function formatCount(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function formatPercent(part: number, total: number): string {
  const percent = part / Math.max(1, total) * 100
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`
}

function formatClock(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

/* ------------------------------------------------------------------ */
/* Row semantics                                                       */
/* ------------------------------------------------------------------ */

/** Normalized epoch-ms start time (guards engine sessions in seconds). */
function rowStartedAtMs(row: TrafficRow): number {
  const ts = row.startedAt
  return ts > 0 && ts < 1e12 ? ts * 1000 : ts
}

function rowStatus(row: TrafficRow): number | undefined {
  return row.responseStatus ?? row.response?.status
}

/** Network-level failures (the red "errors" in the Requests chart). */
function isFailedRow(row: TrafficRow): boolean {
  return row.state === 'failure'
}

/** Requests still going (incl. held at breakpoint / streaming body). */
function isInProgressRow(row: TrafficRow): boolean {
  return (
    row.state === 'request' ||
    row.state === 'active' ||
    row.state === 'pending' ||
    row.state === 'breakpoint' ||
    row.responseIncomplete === true
  )
}

type ContentTypeClass = 'json' | 'image' | 'script' | 'media' | 'other'

function classifyContentType(ct: string | undefined): ContentTypeClass {
  if (!ct) return 'other'
  if (/json/i.test(ct)) return 'json'
  if (/image|svg/i.test(ct)) return 'image'
  if (/javascript|ecmascript|css/i.test(ct)) return 'script'
  if (/video|audio|font/i.test(ct)) return 'media'
  return 'other'
}

/* ------------------------------------------------------------------ */
/* Aggregation (one memoized pass per rows array)                      */
/* ------------------------------------------------------------------ */

interface MinuteBucket {
  total: number
  errors: number
  inProgress: number
  download: number
  upload: number
}

interface NamedAmount {
  name: string
  amount: number
}

interface DomainErrors {
  host: string
  failed: number
  total: number
  rate: number
}

interface Aggregate {
  buckets: MinuteBucket[]
  rightEdge: number
  bucketMs: number
  startedAt: number
  uploaded: number
  downloaded: number
  averageDuration: number
  p95: number
  appCount: number
  domainCount: number
  appRequests: Map<string, number>
  domainRequests: Map<string, number>
  total: number
  errors: number
  inProgress: number
  peakIndex: number
  peakDownload: number
  peakUpload: number
  status: { s2: number; s3: number; s4: number; s5: number }
  apps: NamedAmount[]
  domains: NamedAmount[]
  slowest: TrafficRow[]
  responseTimes: { under100: number; under1s: number; over1s: number }
  contentTypes: Record<ContentTypeClass, number>
  errorsByDomain: DomainErrors[]
  largest: TrafficRow[]
  ssl: { decrypted: number; tunnelTotal: number; notDecrypted: NamedAmount[] }
}

/** Bounded top-K list (kept sorted desc; avoids sorting the whole session). */
function pushTopK(list: TrafficRow[], row: TrafficRow, key: (r: TrafficRow) => number, k = 5): void {
  if (list.length < k) {
    list.push(row)
    list.sort((a, b) => key(b) - key(a))
    return
  }
  if (key(row) > key(list[list.length - 1])) {
    list[list.length - 1] = row
    list.sort((a, b) => key(b) - key(a))
  }
}

function topAmounts(map: Map<string, number>, n = 5): NamedAmount[] {
  return [...map.entries()]
    .map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, n)
}

export function aggregateOverview(rows: TrafficRow[]): Aggregate {
  const buckets: MinuteBucket[] = Array.from({ length: WINDOW_MINUTES }, () => ({
    total: 0,
    errors: 0,
    inProgress: 0,
    download: 0,
    upload: 0
  }))
  const status = { s2: 0, s3: 0, s4: 0, s5: 0 }
  const responseTimes = { under100: 0, under1s: 0, over1s: 0 }
  const contentTypes: Record<ContentTypeClass, number> = { json: 0, image: 0, script: 0, media: 0, other: 0 }
  const appMap = new Map<string, number>()
  const domainMap = new Map<string, number>()
  const errByDomain = new Map<string, { failed: number; total: number }>()
  const tunnelHosts = new Map<string, number>()
  const slowest: TrafficRow[] = []
  const largest: TrafficRow[] = []
  let total = 0
  let errors = 0
  let inProgress = 0
  let decrypted = 0
  let tunnelTotal = 0
  let maxTs = 0
  let minTs = Number.POSITIVE_INFINITY
  let uploaded = 0, downloaded = 0
  const durations: number[] = []
  const appRequests = new Map<string, number>(), domainRequests = new Map<string, number>()

  for (const row of rows) {
    const ts = rowStartedAtMs(row)
    if (ts > maxTs) maxTs = ts
    if (ts > 0 && ts < minTs) minTs = ts
  }
  const rightEdge = Math.max(Date.now(), maxTs)
  const bucketMs = Math.max(5000, Math.ceil((rightEdge - (Number.isFinite(minTs) ? minTs : rightEdge)) / ((WINDOW_MINUTES - 1) * 1000)) * 1000)
  const windowStart = rightEdge - (WINDOW_MINUTES - 1) * bucketMs

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    total++
    const failed = isFailedRow(row)
    const prog = !failed && isInProgressRow(row)
    const status_ = rowStatus(row)
    if (failed) errors++
    if (prog) inProgress++

    if (status_ !== undefined && !prog && !failed) {
      if (status_ >= 500) status.s5++
      else if (status_ >= 400) status.s4++
      else if (status_ >= 300) status.s3++
      else if (status_ >= 200) status.s2++
    }

    const reqBytes = row.request.bodySize ?? 0
    const respBytes = row.response?.bodySize ?? 0
    const host = row.request.host || 'unknown'
    const bytes = reqBytes + respBytes
    uploaded += reqBytes; downloaded += respBytes
    const app = row.client?.processName ?? 'unknown'
    appMap.set(app, (appMap.get(app) ?? 0) + bytes)
    appRequests.set(app, (appRequests.get(app) ?? 0) + 1)
    domainRequests.set(host, (domainRequests.get(host) ?? 0) + 1)
    domainMap.set(host, (domainMap.get(host) ?? 0) + bytes)

    const de = errByDomain.get(host) ?? { failed: 0, total: 0 }
    de.total++
    if (failed || (status_ !== undefined && status_ >= 400)) de.failed++
    errByDomain.set(host, de)

    const dur = row.duration
    if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0 && !prog && row.request.method !== 'CONNECT' && status_ !== 101) {
      durations.push(dur)
      if (dur < 100) responseTimes.under100++
      else if (dur < 1000) responseTimes.under1s++
      else responseTimes.over1s++
      pushTopK(slowest, row, (r) => r.duration ?? 0)
    }
    if (respBytes > 0) pushTopK(largest, row, (r) => r.response?.bodySize ?? 0)

    contentTypes[classifyContentType(row.contentType)]++

    if (row.request.method === 'CONNECT' || row.request.scheme === 'tunnel') {
      tunnelTotal++
      tunnelHosts.set(host, (tunnelHosts.get(host) ?? 0) + 1)
    } else if (row.request.scheme === 'https' || row.request.scheme === 'wss') {
      decrypted++
    }

    // Update the fixed-size histogram in the same pass as the totals.
    {
      const ts = rowStartedAtMs(row)
      const idx = Math.floor((ts - windowStart) / bucketMs)
      if (idx >= 0 && idx < WINDOW_MINUTES) {
        const b = buckets[idx]
        b.total++
        if (failed) b.errors++
        if (prog) b.inProgress++
        b.download += respBytes
        b.upload += reqBytes
      }
    }
  }

  let peakIndex = -1
  let peakDownload = 0
  let peakUpload = 0
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]
    if (b.download + b.upload > peakDownload + peakUpload) {
      peakIndex = i
      peakDownload = b.download
      peakUpload = b.upload
    }
  }

  const errorsByDomain: DomainErrors[] = [...errByDomain.entries()]
    .filter(([, v]) => v.failed > 0)
    .map(([host, v]) => ({ host, failed: v.failed, total: v.total, rate: v.total > 0 ? v.failed / v.total : 0 }))
    .sort((a, b) => b.failed - a.failed)
    .slice(0, 5)

  durations.sort((a,b) => a-b)
  return {
    bucketMs, startedAt: Number.isFinite(minTs) ? minTs : rightEdge, uploaded, downloaded,
    averageDuration: durations.length ? durations.reduce((sum,value) => sum+value,0)/durations.length : 0,
    p95: durations.length ? durations[Math.max(0,Math.ceil(durations.length*0.95)-1)] : 0,
    appCount: appMap.size, domainCount: domainMap.size, appRequests, domainRequests,
    buckets,
    rightEdge,
    total,
    errors,
    inProgress,
    peakIndex,
    peakDownload,
    peakUpload,
    status,
    apps: topAmounts(appMap),
    domains: topAmounts(domainMap),
    slowest,
    responseTimes,
    contentTypes,
    errorsByDomain,
    largest,
    ssl: { decrypted, tunnelTotal, notDecrypted: topAmounts(tunnelHosts) }
  }
}

/* ------------------------------------------------------------------ */
/* Shared pieces                                                       */
/* ------------------------------------------------------------------ */

interface TipRow {
  label: string
  value: string
}

interface TipState {
  x: number
  y: number
  title: string
  rows: TipRow[]
}

function ChartTooltip({ tip }: { tip: TipState }) {
  return (
    <div className="overview-tooltip" style={{ left: tip.x, top: tip.y }}>
      <div className="overview-tooltip-title overview-semibold">{tip.title}</div>
      <div className="overview-tooltip-divider" />
      {tip.rows.map((r) => (
        <div key={r.label} className="overview-tooltip-row">
          <span className="overview-tertiary">{r.label}</span>
          <span className="overview-numbers">{r.value}</span>
        </div>
      ))}
    </div>
  )
}

const CARD_ICONS = {requests:DataBarVerticalRegular, bandwidth:ArrowSwapRegular, statusCodes:CheckmarkCircleRegular, topApps:AppsRegular, topDomains:GlobeRegular, slowestRequests:TimerRegular, responseTimes:DataHistogramRegular, contentTypes:DocumentRegular, errorsByDomain:WarningRegular, largestResponses:ArrowSwapRegular, sslProxying:ShieldRegular}
const CARD_COLORS: Record<OverviewCardId,string> = {requests:'blue',bandwidth:'purple',statusCodes:'green',topApps:'orange',topDomains:'cyan',slowestRequests:'brown',responseTimes:'purple',contentTypes:'teal',errorsByDomain:'red',largestResponses:'blue',sslProxying:'green'}

function DashboardCard({
  meta,
  badge,
  onRemove,
  children
}: {
  meta: OverviewCardMeta
  badge?: ReactNode
  onRemove: () => void
  children: ReactNode
}) {
  const Icon = CARD_ICONS[meta.id]
  return (
    <section
      className="overview-card"
      onContextMenu={(e) => {
        e.preventDefault()
        onRemove()
      }}
      title="Right-click a chart to remove it."
    >
      <div className="overview-card-header">
        <span className="overview-card-icon" style={{background:`var(--overview-${CARD_COLORS[meta.id]})`}}><Icon /></span><div className="overview-card-heading">
        <div className="overview-card-title-row">
          <span className="overview-card-title overview-semibold">{meta.title}</span>
          {badge}
        </div>
        <div className="overview-card-subtitle">{meta.subtitle}</div></div>
      </div>
      <div className="overview-card-body">{children}</div>
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Requests chart: 60 min buckets, stacked bars + error badge          */
/* ------------------------------------------------------------------ */

function RequestsChart({ agg }: { agg: Aggregate }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [tip, setTip] = useState<TipState | null>(null)
  const slot = VIEW_W / WINDOW_MINUTES
  const windowStart = agg.rightEdge - (WINDOW_MINUTES - 1) * agg.bucketMs

  const handleMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.querySelector('svg')?.getBoundingClientRect() ?? e.currentTarget.getBoundingClientRect()
    const idx = clamp(Math.floor(((e.clientX - rect.left) / rect.width) * WINDOW_MINUTES), 0, WINDOW_MINUTES - 1)
    setHoverIdx(idx)
    const b = agg.buckets[idx]
    if (!b || b.total === 0) {
      setTip(null)
      return
    }
    const rows: TipRow[] = [{ label: 'Requests', value: formatCount(b.total) }]
    if (b.errors > 0) rows.push({ label: 'Errors', value: formatCount(b.errors) })
    if (b.inProgress > 0) rows.push({ label: 'In progress', value: formatCount(b.inProgress) })
    setTip({
      x: clamp(e.clientX - rect.left + 10, 0, Math.max(0, rect.width - 150)),
      y: 4,
      title: formatClock(windowStart + idx * agg.bucketMs),
      rows
    })
  }

  const maximum = Math.max(10, Math.ceil(Math.max(...agg.buckets.map(bucket => bucket.total)) / 10) * 10)
  const bars: ReactNode[] = []
  for (let i = 0; i < WINDOW_MINUTES; i++) {
    const b = agg.buckets[i]
    if (b.total <= 0) continue
    const normal = Math.max(0, b.total - b.errors - b.inProgress)
    const scale = (v: number) => Math.max(0, (v / maximum) * VIEW_H)
    const hNormal = scale(normal)
    const hError = b.errors > 0 ? scale(b.errors) : 0
    const hProg = b.inProgress > 0 ? scale(b.inProgress) : 0
    const x = i * slot + 1
    const w = Math.max(1, slot - 2)
    let y = VIEW_H
    bars.push(<rect key={`n${i}`} className="overview-req-normal" x={x} y={y - hNormal} width={w} height={hNormal} />)
    y -= hNormal
    if (hError > 0) {
      bars.push(<rect key={`e${i}`} className="overview-req-error" x={x} y={y - hError} width={w} height={hError} />)
      y -= hError
    }
    if (hProg > 0) {
      bars.push(<rect key={`p${i}`} className="overview-req-progress" x={x} y={y - hProg} width={w} height={hProg} />)
    }
  }

  return (
    <div
      className="overview-chart"
      onMouseMove={handleMove}
      onMouseLeave={() => {
        setHoverIdx(null)
        setTip(null)
      }}
    >
      <div className="overview-chart-summary"><span><i style={{background:'var(--overview-green)'}} />Success <b>{agg.total - agg.errors - agg.inProgress}</b></span><span><i style={{background:'var(--overview-red)'}} />Errors <b>{agg.errors}</b></span><span><i style={{background:'var(--overview-yellow)'}} />In Progress <b>{agg.inProgress}</b></span></div>
      <div className="overview-axis-y" aria-hidden="true">{[maximum, maximum / 2, 0].map((value, index) => <span key={index}>{formatCount(value)}</span>)}</div>
      <svg className="overview-chart-plot" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="none">
        <line className="overview-grid-line-svg" x1={0} y1={25} x2={VIEW_W} y2={25} />
        <line className="overview-grid-line-svg" x1={0} y1={50} x2={VIEW_W} y2={50} />
        <line className="overview-grid-line-svg" x1={0} y1={75} x2={VIEW_W} y2={75} />
        {hoverIdx !== null && (
          <rect className="overview-hover-band" x={hoverIdx * slot} y={0} width={slot} height={VIEW_H} />
        )}
        {bars}
      </svg>
      <div className="overview-axis-row">
        <span className="overview-axis-label">{formatClock(windowStart)}</span>
        <span className="overview-axis-label">{formatClock(windowStart + 20 * agg.bucketMs)}</span>
        <span className="overview-axis-label">{formatClock(windowStart + 40 * agg.bucketMs)}</span>
        <span className="overview-axis-label">{formatClock(agg.rightEdge)}</span>
      </div>
      {tip && <ChartTooltip tip={tip} />}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Bandwidth chart: download/upload lines + peak marker                */
/* ------------------------------------------------------------------ */

function BandwidthChart({ agg }: { agg: Aggregate }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [tip, setTip] = useState<TipState | null>(null)
  const slot = VIEW_W / WINDOW_MINUTES
  const windowStart = agg.rightEdge - (WINDOW_MINUTES - 1) * agg.bucketMs
  const max = Math.max(1, agg.peakDownload + agg.peakUpload)

  const handleMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.querySelector('svg')?.getBoundingClientRect() ?? e.currentTarget.getBoundingClientRect()
    const idx = clamp(Math.floor(((e.clientX - rect.left) / rect.width) * WINDOW_MINUTES), 0, WINDOW_MINUTES - 1)
    setHoverIdx(idx)
    const b = agg.buckets[idx]
    if (!b || (b.download === 0 && b.upload === 0)) {
      setTip(null)
      return
    }
    setTip({
      x: clamp(e.clientX - rect.left + 10, 0, Math.max(0, rect.width - 150)),
      y: 4,
      title: formatClock(windowStart + idx * agg.bucketMs),
      rows: [
        { label: 'Download', value: `${formatBytes(b.download / (agg.bucketMs / 1000))}/s` },
        { label: 'Upload', value: `${formatBytes(b.upload / (agg.bucketMs / 1000))}/s` }
      ]
    })
  }

  const toPoints = (pick: (b: MinuteBucket) => number): string =>
    agg.buckets
      .map((b, i) => `${((i + 0.5) * slot).toFixed(1)},${(VIEW_H - (pick(b) / max) * VIEW_H).toFixed(1)}`)
      .join(' ')

  return (
    <div
      className="overview-chart"
      onMouseMove={handleMove}
      onMouseLeave={() => {
        setHoverIdx(null)
        setTip(null)
      }}
    >
      <div className="overview-chart-summary"><span><i style={{background:'var(--overview-blue)'}} />Download <b>{formatBytes(agg.downloaded)}</b></span><span><i style={{background:'var(--overview-purple)'}} />Upload <b>{formatBytes(agg.uploaded)}</b></span></div>
      <div className="overview-axis-y" aria-hidden="true">{[max, max / 2, 0].map((value, index) => <span key={index}>{`${formatBytes(value / (agg.bucketMs / 1000))}/s`}</span>)}</div>
      <svg className="overview-chart-plot" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="none">
        <line className="overview-grid-line-svg" x1={0} y1={25} x2={VIEW_W} y2={25} />
        <line className="overview-grid-line-svg" x1={0} y1={50} x2={VIEW_W} y2={50} />
        <line className="overview-grid-line-svg" x1={0} y1={75} x2={VIEW_W} y2={75} />
        {hoverIdx !== null && (
          <rect className="overview-hover-band" x={hoverIdx * slot} y={0} width={slot} height={VIEW_H} />
        )}
        <polygon className="overview-bw-area" points={`0,${VIEW_H} ${toPoints((b) => b.download)} ${VIEW_W},${VIEW_H}`} />
        <polyline className="overview-bw-download" points={toPoints((b) => b.download)} />
        <polyline className="overview-bw-upload" points={toPoints((b) => b.upload)} />
        {agg.peakIndex >= 0 && agg.peakDownload + agg.peakUpload > 0 && (
          <line
            className="overview-bw-peak"
            x1={(agg.peakIndex + 0.5) * slot}
            y1={0}
            x2={(agg.peakIndex + 0.5) * slot}
            y2={VIEW_H}
          />
        )}
      </svg>
      <div className="overview-axis-row">
        <span className="overview-axis-label">{formatClock(windowStart)}</span>
        <span className="overview-axis-label">{formatClock(windowStart + 20 * agg.bucketMs)}</span>
        <span className="overview-axis-label">{formatClock(windowStart + 40 * agg.bucketMs)}</span>
        <span className="overview-axis-label">{formatClock(agg.rightEdge)}</span>
      </div>
      {tip && <ChartTooltip tip={tip} />}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Horizontal bar lists (Status Codes / Top Apps / Top Domains /       */
/* Response Times / Content Types / Errors by Domain)                  */
/* ------------------------------------------------------------------ */

interface BarItem {
  key: string
  label: string
  amount: number
  color: string
  pill?: { text: string; cls: string }
}

function BarList({
  items,
  format,
  tipLabel,
  emptyText,
  tipRows
}: {
  items: BarItem[]
  format: (n: number) => string
  tipLabel: string
  emptyText: string
  tipRows?: (item: BarItem) => TipRow[]
}) {
  const [tip, setTip] = useState<TipState | null>(null)
  const ref = useRef<HTMLDivElement | null>(null)
  const max = items.reduce((m, it) => Math.max(m, it.amount), 0)

  if (items.length === 0) {
    return <div className="overview-placeholder">{emptyText}</div>
  }

  const show = (e: ReactMouseEvent<HTMLDivElement>, it: BarItem) => {
    const host = ref.current
    if (!host) return
    const base = host.getBoundingClientRect()
    const r = e.currentTarget.getBoundingClientRect()
    setTip({
      x: clamp(r.left - base.left + 18, 0, Math.max(0, base.width - 150)),
      y: clamp(r.top - base.top - 44, 0, Number.MAX_SAFE_INTEGER),
      title: it.label,
      rows: tipRows ? tipRows(it) : [{ label: tipLabel, value: format(it.amount) }]
    })
  }

  return (
    <div className="overview-rows" ref={ref} onMouseLeave={() => setTip(null)}>
      {items.map((it) => (
        <div key={it.key} className="overview-row" onMouseMove={(e) => show(e, it)}>
          {it.pill && <span className={`overview-status-pill ${it.pill.cls}`}>{it.pill.text}</span>}
          <span className="overview-row-label overview-truncate" title={it.label}>
            {it.label}
          </span>
          <span className="overview-bar">
            <span
              className="overview-bar-fill"
              style={{ width: `${max > 0 ? (it.amount / max) * 100 : 0}%`, background: it.color }}
            />
          </span>
          <span className="overview-row-value overview-numbers overview-secondary">{format(it.amount)}</span>
        </div>
      ))}
      {tip && <ChartTooltip tip={tip} />}
    </div>
  )
}

function StatusCodesCard({ agg }: { agg: Aggregate }) {
  const items = [
    { label: '2xx Success', amount: agg.status.s2, color: 'var(--overview-green)' },
    { label: '3xx Redirect', amount: agg.status.s3, color: 'var(--overview-blue)' },
    { label: '4xx Client Error', amount: agg.status.s4, color: 'var(--overview-yellow)' },
    { label: '5xx Server Error', amount: agg.status.s5, color: 'var(--overview-red)' },
    { label: 'In Progress', amount: agg.inProgress, color: 'var(--overview-yellow)' },
    { label: 'Failed', amount: agg.errors, color: 'var(--overview-red)' }
  ]
  const other = agg.total - items.reduce((sum, item) => sum + item.amount, 0)
  if (other > 0) items.push({ label: 'Other', amount: other, color: 'var(--overview-gray)' })
  const visible = items.filter(item => item.amount > 0)
  return <div className="overview-status-summary">
    <div className="overview-status-stack" aria-label={`${agg.total} requests by status`}>{visible.map(item => <span key={item.label} title={`${item.label}: ${item.amount}`} style={{width:`${item.amount / Math.max(1,agg.total) * 100}%`,background:item.color}} />)}</div>
    {visible.map(item => <div className="overview-status-line" key={item.label}><span className="overview-dot" style={{background:item.color}} /><span>{item.label}</span><strong>{item.amount}</strong><small>{formatPercent(item.amount, agg.total)}</small></div>)}
    {!agg.total && <div className="overview-placeholder">No requests yet</div>}
  </div>
}

function ResponseTimesCard({ agg }: { agg: Aggregate }) {
  const items: BarItem[] = [
    { key: 'u100', label: '< 100 ms', amount: agg.responseTimes.under100, color: 'var(--overview-mint)' },
    { key: 'u1s', label: '< 1 s', amount: agg.responseTimes.under1s, color: 'var(--overview-yellow)' },
    { key: 'o1s', label: '> 1 s', amount: agg.responseTimes.over1s, color: 'var(--overview-red)' }
  ]
  return <BarList items={items} format={formatCount} tipLabel="Requests" emptyText="No finished requests yet" />
}

function ContentTypesCard({ agg }: { agg: Aggregate }) {
  const ct = agg.contentTypes
  const items: BarItem[] = [
    { key: 'json', label: 'JSON', amount: ct.json, color: 'var(--overview-blue)' },
    { key: 'image', label: 'Image', amount: ct.image, color: 'var(--overview-teal)' },
    { key: 'script', label: 'Script', amount: ct.script, color: 'var(--overview-orange)' },
    { key: 'media', label: 'Media', amount: ct.media, color: 'var(--overview-purple)' },
    { key: 'other', label: 'Other', amount: ct.other, color: 'var(--overview-gray)' }
  ]
  return <BarList items={items} format={formatCount} tipLabel="Requests" emptyText="No requests yet" />
}

function ErrorsByDomainCard({ agg }: { agg: Aggregate }) {
  const items: BarItem[] = agg.errorsByDomain.map((d) => ({
    key: d.host,
    label: d.host,
    amount: d.failed,
    color: 'var(--overview-red)'
  }))
  return (
    <BarList
      items={items}
      format={formatCount}
      tipLabel="Failed"
      emptyText="No failed requests"
      tipRows={(it) => {
        const d = agg.errorsByDomain.find((x) => x.host === it.key)
        if (!d) return [{ label: 'Failed', value: formatCount(it.amount) }]
        return [
          { label: 'Failed', value: formatCount(d.failed) },
          { label: 'Total', value: formatCount(d.total) },
          { label: 'Error rate', value: `${Math.round(d.rate * 100)}%` }
        ]
      }}
    />
  )
}

/* ------------------------------------------------------------------ */
/* Entry lists (Slowest Requests / Largest Responses)                  */
/* ------------------------------------------------------------------ */

function EntryList({
  rows,
  format,
  emptyText
}: {
  rows: TrafficRow[]
  format: (row: TrafficRow) => string
  emptyText: string
}) {
  if (rows.length === 0) {
    return <div className="overview-placeholder">{emptyText}</div>
  }
  return (
    <div className="overview-rows">
      {rows.map((row) => (
        <div key={row.id} className="overview-row" title={`${row.request.host}${row.request.path}`}>
          <span className="overview-entry-status">{rowStatus(row) ?? "—"}</span><span className="overview-method">{row.request.method}</span>
          <span className="overview-entry-main">
            <span className="overview-secondary">{row.request.host}</span>
            <span className="overview-entry-path">{row.request.path.split(/[?#]/)[0] || '/'}</span>
          </span>
          <span className="overview-row-value overview-numbers overview-secondary">{format(row)}</span>
        </div>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* SSL Proxying                                                        */
/* ------------------------------------------------------------------ */

function SslProxyingCard({ agg }: { agg: Aggregate }) {
  const httpsTotal = agg.ssl.decrypted + agg.ssl.tunnelTotal
  const pct = httpsTotal > 0 ? Math.round((agg.ssl.decrypted / httpsTotal) * 100) : 0
  return (
    <div className="overview-rows">
      <div className="overview-row">
        <span className="overview-row-label overview-secondary">HTTPS decrypted</span>
        <span className="overview-bar">
          <span
            className="overview-bar-fill"
            style={{ width: `${pct}%`, background: 'var(--overview-green)' }}
          />
        </span>
        <span className="overview-row-value overview-numbers overview-secondary">{pct}%</span>
      </div>
      <div className="overview-ssl-summary overview-tertiary">
        {formatCount(agg.ssl.decrypted)} of {formatCount(httpsTotal)} HTTPS requests decrypted
      </div>
      {agg.ssl.notDecrypted.length > 0 && (
        <>
          <div className="overview-axis-label">Not decrypted yet</div>
          {agg.ssl.notDecrypted.map((d) => (
            <div key={d.name} className="overview-row" title={d.name}>
              <span className="overview-row-label overview-truncate">{d.name}</span>
              <span className="overview-bar">
                <span
                  className="overview-bar-fill"
                  style={{
                    width: `${agg.ssl.tunnelTotal > 0 ? (d.amount / agg.ssl.tunnelTotal) * 100 : 0}%`,
                    background: 'var(--overview-yellow)'
                  }}
                />
              </span>
              <span className="overview-row-value overview-numbers overview-secondary">
                {formatCount(d.amount)}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Card body dispatcher                                                */
/* ------------------------------------------------------------------ */

function SourcesCard({ agg, kind }: { agg: Aggregate; kind: 'apps' | 'domains' }): React.JSX.Element {
  const clients = useTrafficSelector(state => state.clients)
  const items = kind === 'apps' ? agg.apps : agg.domains
  const counts = kind === 'apps' ? agg.appRequests : agg.domainRequests
  const total = agg.uploaded + agg.downloaded
  return <div className="overview-sources">{items.map(item => <button key={item.name} className="overview-source" onClick={() => { trafficStore.setFilter({app:kind === 'apps' ? item.name : null,domain:kind === 'domains' ? item.name : null,favoritesOnly:'all'}); window.dispatchEvent(new CustomEvent('show-traffic')) }}><span className={'overview-source-icon' + (kind === 'apps' ? ' overview-source-app' : '')}>{kind === 'apps' ? <AppIcon app={item.name} clients={clients} /> : <GlobeRegular />}</span><span className="overview-source-content"><span><span className="overview-truncate">{kind === 'apps' ? findAppClient(item.name, clients)?.displayName || item.name : item.name}</span><strong>{formatBytes(item.amount)}</strong></span><span><span className="overview-bar"><span className="overview-bar-fill" style={{width:`${item.amount/Math.max(1,...items.map(x=>x.amount))*100}%`,background:'var(--overview-blue)'}} /></span><small>{counts.get(item.name) ?? 0} req · {formatPercent(item.amount, total)}</small></span></span></button>)}</div>
}

function CardBody({ id, agg }: { id: OverviewCardId; agg: Aggregate }) {
  switch (id) {
    case 'requests':
      return <RequestsChart agg={agg} />
    case 'bandwidth':
      return <BandwidthChart agg={agg} />
    case 'statusCodes':
      return <StatusCodesCard agg={agg} />
    case 'topApps': return <SourcesCard agg={agg} kind="apps" />
    case 'topDomains': return <SourcesCard agg={agg} kind="domains" />
    case 'slowestRequests':
      return (
        <EntryList rows={agg.slowest} format={(r) => formatDuration(r.duration ?? 0)} emptyText="No finished requests" />
      )
    case 'responseTimes':
      return <ResponseTimesCard agg={agg} />
    case 'contentTypes':
      return <ContentTypesCard agg={agg} />
    case 'errorsByDomain':
      return <ErrorsByDomainCard agg={agg} />
    case 'largestResponses':
      return (
        <EntryList rows={agg.largest} format={(r) => formatBytes(r.response?.bodySize ?? 0)} emptyText="No responses yet" />
      )
    case 'sslProxying':
      return <SslProxyingCard agg={agg} />
  }
}

/* ------------------------------------------------------------------ */
/* Main component                                                      */
/* ------------------------------------------------------------------ */

export function OverviewTab({ rows, live, paused = false }: OverviewTabProps) {
  const agg = useMemo(() => aggregateOverview(rows), [rows])
  const [cards, setCards] = useState<OverviewCardId[]>(() => { try { const value=JSON.parse(localStorage.getItem('opx-overview-cards') ?? 'null'); if (Array.isArray(value)) return [...new Set(value)].filter((id): id is OverviewCardId => typeof id === 'string' && id in OVERVIEW_CARD_CATALOG) } catch { /* Use defaults when storage is unavailable. */ } return OVERVIEW_DEFAULT_CARDS })
  const [pickerOpen, setPickerOpen] = useState(false)
  const [shared, setShared] = useState(false)
  const empty = rows.length === 0
  const available = OVERVIEW_ALL_CARDS.filter((id) => !cards.includes(id))

  const saveCards = (next: OverviewCardId[]): void => { setCards(next); try { localStorage.setItem('opx-overview-cards',JSON.stringify(next)) } catch { /* Session still works without storage. */ } }
  const removeCard = (id: OverviewCardId) => saveCards(cards.filter(c => c !== id))

  const liveBadge =
    paused || live ? (
      <span
        className={`overview-live overview-semibold ${paused ? 'overview-live--paused' : 'overview-live--live'}`}
      >
        <span className="overview-dot" />
        {paused ? 'PAUSED' : 'LIVE'}
      </span>
    ) : null

  return (
    <div className="overview-theme overview">
      <div className="overview-header">
        <div className="overview-heading">
          <div className="overview-title-row"><span className="overview-title-icon"><DataBarVerticalRegular /></span><div className="overview-title overview-bold">Overview</div>{liveBadge}</div>
          <div className="overview-subtitle">
            {empty ? 'No requests yet' : `${paused ? 'Capture paused' : 'Live capture'} · Started ${formatClock(agg.startedAt)} · ${formatDuration(Math.max(0, agg.rightEdge - agg.startedAt))}`}
          </div>
        </div>
        <button className="overview-share" onClick={() => void navigator.clipboard.writeText(`# OpenProxyman Overview\n\nRequests: ${agg.total}\nData transferred: ${formatBytes(agg.uploaded + agg.downloaded)}\nErrors: ${agg.errors}\nAverage duration: ${formatDuration(agg.averageDuration)}\nP95: ${formatDuration(agg.p95)}\nApps: ${agg.appCount}\nDomains: ${agg.domainCount}`).then(() => setShared(true)).catch(() => setShared(false))}><ShareRegular />{shared ? 'Copied' : 'Share'}</button>
      </div>
      <div className="overview-content overview-scroll">
        <div className="overview-metrics">{[
          {label:'Requests',value:formatCount(agg.total),detail:`${agg.inProgress} in progress`,Icon:ArrowSwapRegular,color:'blue'},
          {label:'Data Transferred',value:formatBytes(agg.uploaded+agg.downloaded),detail:`↑ ${formatBytes(agg.uploaded)} ↓ ${formatBytes(agg.downloaded)}`,Icon:ArrowSwapRegular,color:'purple'},
          {label:'Errors',value:formatCount(agg.errors),detail:agg.errors ? `${formatPercent(agg.errors,agg.total)} of requests` : 'No failed requests',Icon:WarningRegular,color:'gray'},
          {label:'Average Duration',value:formatDuration(agg.averageDuration),detail:`P95 ${formatDuration(agg.p95)}`,Icon:TimerRegular,color:'orange'},
          {label:'Apps',value:formatCount(agg.appCount),detail:`${agg.domainCount} domains`,Icon:AppsRegular,color:'green'}
        ].map(({label,value,detail,Icon,color}) => <section className="overview-metric" key={label}><div className="overview-metric-label"><span style={{background:`var(--overview-${color})`}}><Icon /></span>{label}</div><strong className="overview-metric-value">{value}</strong><small>{detail}</small></section>)}</div>
        {empty ? (
          <div className="overview-empty">
            <div className="overview-empty-title overview-semibold">
              This session doesn&apos;t have any requests.
            </div>
            <div className="overview-empty-subtitle">The overview fills in as Proxyman captures requests.</div>
          </div>
        ) : (
          <div className="overview-grid">
            {cards.map((id) => (
              <DashboardCard key={id} meta={{...OVERVIEW_CARD_CATALOG[id], subtitle: id === 'requests' ? `Requests started every ${formatDuration(agg.bucketMs)}` : id === 'bandwidth' ? `Peak ${formatBytes((agg.peakDownload + agg.peakUpload) / (agg.bucketMs / 1000))}/s · per ${formatDuration(agg.bucketMs)}` : id === 'statusCodes' ? `${agg.total} requests` : OVERVIEW_CARD_CATALOG[id].subtitle}} onRemove={() => removeCard(id)}>
                <CardBody id={id} agg={agg} />
              </DashboardCard>
            ))}
            {cards.length === 0 && (
              <div className="overview-placeholder">Add a chart to the Overview</div>
            )}
            <div className="overview-grid-item">
              <button
                type="button"
                className="overview-add-card overview-add-card-border"
                onClick={() => setPickerOpen((o) => !o)}
              >
                <span className="overview-add-card-plus"><AddRegular /></span>
                <strong>Add Chart</strong><small>Response Times, Content Types, Errors by Domain…</small>
              </button>
              {pickerOpen && (
                <>
                  <div className="overview-picker-backdrop" onClick={() => setPickerOpen(false)} />
                  <div className="overview-picker">
                    <div className="overview-picker-title overview-semibold">Add a Chart</div>
                    {available.length === 0 ? (
                      <div className="overview-picker-empty">Every chart is already on the Overview.</div>
                    ) : (
                      available.map((id) => (
                        <button
                          key={id}
                          type="button"
                          className="overview-picker-row"
                          onClick={() => {
                            saveCards([...cards, id])
                            setPickerOpen(false)
                          }}
                        >
                          <span className="overview-picker-plus">+</span>
                          <span>
                            <span className="overview-picker-name overview-medium">
                              {OVERVIEW_CARD_CATALOG[id].title}
                            </span>
                            <span className="overview-picker-desc">{OVERVIEW_CARD_CATALOG[id].subtitle}</span>
                          </span>
                        </button>
                      ))
                    )}
                    <div className="overview-picker-divider" />
                    <div className="overview-picker-footer">
                      <button
                        type="button"
                        className="overview-link"
                        onClick={() => {
                          saveCards(OVERVIEW_DEFAULT_CARDS)
                          setPickerOpen(false)
                        }}
                      >
                        Restore Defaults
                      </button>
                      <span className="overview-picker-hint overview-tertiary">
                        Right-click a chart to remove it.
                      </span>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
