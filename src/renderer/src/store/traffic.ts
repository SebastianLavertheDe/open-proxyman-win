// Client-side traffic store: rows, selection, filter tabs, subscription.
import { useSyncExternalStore, useCallback, useRef } from 'react'
import type { TrafficRow, EngineStatus, PendingBreakpoint, Transaction, Rules, AppSettings } from '@shared/protocol'
import type { ClientEntry } from '../api'
import { collectSpecialClauses, compileFilter, evalFilter, matchFilterStr } from '../utils/filter'

export type FilterTabId = 'all' | 'http' | 'https' | 'websocket' | 'json' | 'form' | 'xml' | 'js' | 'css' | 'graphql' | 'document' | 'media' | 'other'

export interface TrafficFilter {
  tab: FilterTabId
  text: string
  favoritesOnly: 'all' | 'pinned' | 'saved'
  app: string | null
  domain: string | null
  /** hide CONNECT tunnel rows (Settings toggle, default show) */
  showConnectTunnels: boolean
}

export interface TrafficState {
  rows: TrafficRow[]
  byId: Map<string, TrafficRow>
  selectedId: string | null
  /** multi-selection (Ctrl/Shift); selectedId stays the last-clicked row */
  selectedIds: string[]
  detail: Transaction | null
  engine: EngineStatus
  breakpoint: PendingBreakpoint | null
  breakpoints: PendingBreakpoint[]
  clients: ClientEntry[]
  version: number
  filterVersion: number
  filterSearchError: string | null
  structureVersion: number
  speedUp: number
  speedDown: number
  totalBytes: number
  requestCount: number
}

const FILTERED_OUT = new Set<string>()

export class TrafficStore {
  state: TrafficState = {
    rows: [],
    byId: new Map(),
    selectedId: null,
    selectedIds: [],
    detail: null,
    engine: { listening: false, port: 9090, recording: true, systemProxyOverridden: false, requestCount: 0 },
    breakpoint: null,
    breakpoints: [],
    clients: [],
    version: 0,
    filterVersion: 0,
    filterSearchError: null,
    structureVersion: 0,
    speedUp: 0,
    speedDown: 0,
    totalBytes: 0,
    requestCount: 0
  }
  filter: TrafficFilter = { tab: 'all', text: '', favoritesOnly: 'all', app: null, domain: null, showConnectTunnels: true }
  autoSelect = false
  paused = false
  /**
   * Rows restored from a session file / autosave (Proxyman dims them with
   * --row-old). Not part of the reactive state: it never shrinks and is only
   * cleared on reset(), consumers just probe membership.
   */
  oldIds = new Set<string>()
  /** anchor row for Shift range selection (last non-shift clicked id) */
  private selectionAnchor: string | null = null
  private pendingRows: TrafficRow[] = []
  private flushTimer: NodeJS.Timeout | null = null
  private listeners = new Set<() => void>()
  private snapshotCache: TrafficState | null = null
  // id -> index into state.rows (first occurrence wins, mirroring indexOf).
  // Kept in sync by every rows writer so hot row updates locate in O(1)
  // instead of rows.indexOf(existing) scanning the whole array per row.
  private rowIndexById = new Map<string, number>()
  // Engine-backed special clauses (body/header./query.) currently active
  private activeSpecialClauses: { field: string; op: string; value: string }[] = []
  private specialResults = new Map<string, Set<string>>()
  private searchSeq = 0
  private searchInFlight = false
  private searchAgain = false
  private searchTimer: NodeJS.Timeout | null = null
  /** clause-set key of the currently pending (debounced) search run */
  private pendingSearchKey: string | null = null

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): TrafficState => {
    if (!this.snapshotCache) this.snapshotCache = { ...this.state }
    return this.snapshotCache
  }

  private emit(): void {
    this.snapshotCache = null
    this.state = { ...this.state, version: this.state.version + 1 }
    for (const l of this.listeners) l()
  }

  applyRows(rows: TrafficRow[]): void {
    if (this.paused) return
    this.pendingRows.push(...rows)
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushRows(), 50)
    }
  }

  private flushRows(): void {
    this.flushTimer = null
    if (this.pendingRows.length === 0) return
    const byId = this.state.byId
    const rowIndex = this.rowIndexById
    const rows = [...this.state.rows]
    let selectedRow: TrafficRow | null = null
    for (const row of this.pendingRows) {
      const existing = byId.get(row.id)
      if (!existing || existing.request.host !== row.request.host || existing.request.path !== row.request.path || existing.client?.processName !== row.client?.processName) {
        this.state.structureVersion++
      }
      if (existing) {
        const idx = rowIndex.get(row.id)
        if (idx !== undefined && rows[idx] === existing) rows[idx] = row
      } else {
        rows.push(row)
        rowIndex.set(row.id, rows.length - 1)
      }
      byId.set(row.id, row)
      if (row.id === this.state.selectedId) selectedRow = row
    }
    this.pendingRows = []
    this.state.rows = rows
    this.state.requestCount = rows.length
    if (this.activeSpecialClauses.length > 0) this.scheduleSpecialSearch()
    if (this.autoSelect) {
      this.selectLatestVisible()
    } else if (selectedRow) {
      // keep selection info fresh without re-render loop
      this.state.selectedId = selectedRow.id
    }
    this.emit()
  }

  removeRows(ids: string[]): void {
    this.state.structureVersion++
    const dead = new Set(ids)
    // drop not-yet-flushed batches for removed rows: a pending flush used to
    // resurrect just-deleted rows in the table
    this.pendingRows = this.pendingRows.filter((r) => !dead.has(r.id))
    this.state.rows = this.state.rows.filter((r) => !dead.has(r.id))
    for (const id of ids) {
      this.state.byId.delete(id)
      this.localDetails.delete(id)
      this.fileIds.delete(id)
      this.oldIds.delete(id)
    }
    // filtering shifts remaining indices, so rebuild instead of patching
    this.rebuildRowIndex()
    if (this.state.selectedIds.length > 0) {
      this.state.selectedIds = this.state.selectedIds.filter((id) => !dead.has(id))
    }
    if (this.state.selectedId && dead.has(this.state.selectedId)) {
      this.state.selectedId = this.state.selectedIds[this.state.selectedIds.length - 1] ?? null
      this.state.detail = null
    }
    this.emit()
  }

  /** Rebuild id->index map from state.rows (first occurrence wins, like indexOf). */
  private rebuildRowIndex(): void {
    const map = new Map<string, number>()
    const rows = this.state.rows
    for (let i = 0; i < rows.length; i++) {
      const id = rows[i].id
      if (!map.has(id)) map.set(id, i)
    }
    this.rowIndexById = map
  }

  /** Delete one row locally + in the engine. */
  deleteRow(id: string): void {
    void import('../api').then(({ api }) => api.engineDelete(id).catch(() => undefined))
    this.removeRows([id])
  }

  /**
   * Local detail cache for imported sessions/HAR rows (engine has no detail
   * for them). getDetail checks here first.
   */
  private localDetails = new Map<string, Transaction>()
  private fileIds = new Set<string>()

  updateLocalTransaction(transaction: Transaction): void {
    if (!this.localDetails.has(transaction.id)) return
    this.localDetails.set(transaction.id,transaction)
    this.applyRows([this.rowFromTransaction(transaction)])
    if(this.state.selectedId===transaction.id)this.setDetail(transaction)
  }

  /** Import full transactions (session v2 / HAR) as browsable rows. */
  loadTransactions(transactions: Transaction[], file = true): void {
    if (transactions.length === 0) return
    this.state.structureVersion++
    // Copy the rows array ONCE and commit at the end: the old loop spread a
    // fresh array per transaction — O(n²) copying made a 20k-row import spend
    // ~850 ms in array duplication alone.
    const rows = [...this.state.rows]
    for (const t of transactions) {
      this.localDetails.set(t.id, t)
      if (file) this.fileIds.add(t.id)
      this.oldIds.add(t.id) // restored rows render dimmed (--row-old)
      const row = this.rowFromTransaction(t)
      const existing = this.state.byId.get(t.id)
      if (existing) {
        const idx = this.rowIndexById.get(t.id)
        if (idx !== undefined && rows[idx] === existing) rows[idx] = row
      } else {
        this.rowIndexById.set(t.id, rows.length)
        rows.push(row)
      }
      this.state.byId.set(t.id, row)
    }
    this.state.rows = rows
    this.rebuildRowIndex()
    this.state.requestCount = rows.length
    this.emit()
    if (this.activeSpecialClauses.length > 0) this.scheduleSpecialSearch()
  }

  private rowFromTransaction(t: Transaction): TrafficRow {
    return {
      id: t.id,
      seq: t.seq,
      state: t.state,
      request: t.request,
      response: t.response
        ? { ...t.response, incomplete: t.response.incomplete }
        : undefined,
      responseStatus: t.response?.status,
      responseIncomplete: t.response?.incomplete,
      client: t.client,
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

  /** Detail lookup honoring locally imported transactions. */
  localDetail(id: string): Transaction | undefined {
    return this.localDetails.get(id)
  }

  reset(preserveSavedFiles = false): void {
    if (preserveSavedFiles) {
      this.pendingRows = []
      this.removeRows(this.state.rows.filter(row => !row.saved && !this.fileIds.has(row.id)).map(row => row.id))
      return
    }
    this.fileIds.clear()

    this.state.structureVersion++
    this.state.filterVersion++
    this.searchSeq++
    this.searchAgain = false
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.searchTimer = null
    this.pendingSearchKey = null
    // Cancel the not-yet-flushed row batch: rows captured before the clear
    // used to reappear when the pending flush landed after reset().
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.pendingRows = []
    this.state.rows = []
    this.state.byId.clear()
    this.rowIndexById.clear()
    this.state.selectedId = null
    this.state.selectedIds = []
    this.selectionAnchor = null
    this.oldIds.clear()
    // imported session/HAR detail bodies are renderer-local caches — clear them too
    this.localDetails.clear()
    this.state.detail = null
    this.state.filterSearchError = null
    this.specialResults.clear()
    this.activeSpecialClauses = []
    this.emit()
  }

  setEngine(status: EngineStatus): void {
    this.state.engine = status
    this.emit()
  }

  setBreakpoint(p: PendingBreakpoint | null): void {
    this.state.breakpoint = p
    this.emit()
  }

  /** Register a new pending breakpoint (engine may hold several concurrently). */
  addBreakpoint(p: PendingBreakpoint): void {
    if (this.state.breakpoints.some((x) => x.id === p.id)) return
    this.state.breakpoints = [...this.state.breakpoints, p]
    if (!this.state.breakpoint) this.state.breakpoint = p
    this.emit()
  }

  /** Drop one pending breakpoint from the list after it was resolved. */
  removeBreakpoint(id: string): void {
    const next = this.state.breakpoints.filter((x) => x.id !== id)
    this.state.breakpoints = next
    if (this.state.breakpoint?.id === id) this.state.breakpoint = next[0] ?? null
    this.emit()
  }

  setClients(clients: ClientEntry[]): void {
    this.state.clients = clients
    this.emit()
  }

  setDetail(detail: Transaction | null): void {
    if (this.state.detail === detail) return // same-value writes must not re-emit (update-loop guard)
    this.state.detail = detail
    this.emit()
  }

  select(id: string | null): void {
    this.state.selectedId = id
    this.state.selectedIds = id ? [id] : []
    this.selectionAnchor = id
    this.emit()
  }

  /**
   * Click-with-modifiers selection (Proxyman table semantics):
   * - plain: single select (also the anchor for the next Shift range)
   * - Ctrl/Cmd: toggle membership, selectedId moves to the clicked row
   * - Shift: replace selection with the anchor..clicked range over `visibleIds`
   *   (the currently filtered/visible list order)
   */
  selectMulti(id: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean }, visibleIds?: string[]): void {
    const order = visibleIds && visibleIds.length > 0 ? visibleIds : this.state.rows.map((r) => r.id)
    if (mods.shift) {
      const startId = this.selectionAnchor ?? this.state.selectedId
      const a = startId ? order.indexOf(startId) : -1
      const b = order.indexOf(id)
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        this.state.selectedIds = order.slice(lo, hi + 1)
        this.state.selectedId = id
        this.emit()
        return
      }
    }
    if (mods.ctrl || mods.meta) {
      const set = new Set(this.state.selectedIds)
      if (set.has(id)) {
        set.delete(id)
      } else {
        set.add(id)
      }
      this.state.selectedIds = order.filter((x) => set.has(x))
      this.state.selectedId = id
      this.selectionAnchor = id
      this.emit()
      return
    }
    this.select(id)
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    this.emit()
  }

  setAutoSelect(on: boolean): void {
    this.autoSelect = on
    if (on) this.selectLatestVisible()
    this.emit()
  }

  private selectLatestVisible(): void {
    if (this.state.selectedIds.length > 1) return
    const rows = this.filteredRows
    const id = rows[rows.length - 1]?.id ?? null
    if (id !== this.state.selectedId || this.state.selectedIds.length !== (id ? 1 : 0)) { this.state.selectedId = id; this.state.selectedIds = id ? [id] : []; this.selectionAnchor = id }
  }

  setFilter(patch: Partial<TrafficFilter>): void {
    this.searchSeq++
    this.filter = { ...this.filter, ...patch }
    this.state.filterVersion++
    this.scheduleSpecialSearch()
    if (this.autoSelect) this.selectLatestVisible()
    this.emit()
  }

  private filteredCache: { rows: TrafficRow[]; version: number; value: TrafficRow[] } | null = null
  get filteredRows(): TrafficRow[] {
    if (!this.filteredCache || this.filteredCache.rows !== this.state.rows || this.filteredCache.version !== this.state.filterVersion) {
      this.filteredCache = { rows: this.state.rows, version: this.state.filterVersion, value: this.state.rows.filter((r) => this.matches(r)) }
    }
    return this.filteredCache.value
  }

  /** Hidden selections can keep their detail open, but are not selected rows in this view. */
  get visibleSelectedIds(): string[] {
    return this.state.selectedIds.filter(id => { const row = this.state.byId.get(id); return !!row && this.matches(row) })
  }

  matches(row: TrafficRow): boolean {
    const f = this.filter
    if (FILTERED_OUT.has(row.id)) return false
    if (f.app && row.client?.processName !== f.app) return false
    if (f.domain && row.request.host !== f.domain) return false
    if (f.favoritesOnly === 'pinned' && !row.pinned) return false
    if (f.favoritesOnly === 'saved' && !row.saved) return false
    if (!f.showConnectTunnels && row.request.method === 'CONNECT') return false
    switch (f.tab) {
      case 'all':
        break
      case 'http':
        if (row.request.scheme !== 'http' && row.request.method !== 'CONNECT') return false
        break
      case 'https':
        if (row.request.scheme !== 'https' && row.request.scheme !== 'wss' && row.request.method !== 'CONNECT') return false
        break
      case 'websocket':
        if (row.request.scheme !== 'ws' && row.request.scheme !== 'wss') return false
        break
      case 'json':
        if (!isJsonContentType(row.contentType)) return false
        break
      case 'form':
        if (!isFormContentType(row.contentType)) return false
        break
      case 'xml':
        if (!isXmlContentType(row.contentType)) return false
        break
      case 'js':
        if (!isJsContentType(row.contentType)) return false
        break
      case 'css':
        if (!isCssContentType(row.contentType)) return false
        break
      case 'graphql':
        if (!isGraphql(row)) return false
        break
      case 'document':
        if (!isDocumentContentType(row.contentType)) return false
        break
      case 'media':
        if (!isMediaContentType(row.contentType)) return false
        break
      case 'other':
        if (
          isJsonContentType(row.contentType) ||
          isFormContentType(row.contentType) ||
          isXmlContentType(row.contentType) ||
          isJsContentType(row.contentType) ||
          isCssContentType(row.contentType) ||
          isDocumentContentType(row.contentType) ||
          isMediaContentType(row.contentType) ||
          isGraphql(row)
        )
          return false
        break
    }
    if (f.text) {
      const node = compileFilter(f.text)
      if (node) {
      const ok = evalFilter(node, {
        method: row.request.method,
        host: row.request.host,
        port: row.request.port,
        path: row.request.path,
        scheme: row.request.scheme,
        status: row.responseStatus,
        contentType: row.contentType,
        app: row.client?.processName,
        state: row.state,
        comment: row.comment,
        ip: row.remoteAddress,
        highlight: row.highlight,
        graphql: isGraphql(row),
        requestSize: row.request.bodySize, responseSize: row.response?.bodySize,
        size: (row.request.bodySize ?? 0) + (row.response?.bodySize ?? 0),
        duration: row.duration,
        specialMatch: this.activeSpecialClauses.length > 0 ? (field, op, value) => this.evalSpecialFor(row.id, field, op, value) : undefined
      })
        if (!ok) return false
      } else {
        const needle = f.text.toLowerCase()
        const hay = `${row.request.method} ${row.request.host}${row.request.path} ${row.responseStatus ?? ''} ${row.client?.processName ?? ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
    }
    return true
  }

  /* ---------------------------------------------------------------- */
  /* Engine-backed special clauses (body / header.<n> / query.<n>).    */
  /* Engine rows carry no bodies, so these clauses are searched in the */
  /* engine (cached per clause+data version); locally imported rows    */
  /* (sessions/HAR) resolve synchronously from their cached detail.    */
  /* ---------------------------------------------------------------- */

  /** Resolve one special clause for a row; undefined = search still pending. */
  private evalSpecialFor(rowId: string, field: string, op: string, value: string): boolean | undefined {
    const detail = this.localDetails.get(rowId)
    if (detail) return localSpecialMatch(detail, field, op, value)
    const set = this.specialResults.get(JSON.stringify({ field, op, value }))
    if (!set) return undefined
    return set.has(rowId)
  }

  /** Re-extract special clauses and (debounced) re-run the engine search. */
  private scheduleSpecialSearch(): void {
    const clauses = this.filter.text ? collectSpecialClauses(this.filter.text) : []
    this.activeSpecialClauses = clauses
    if (this.state.filterSearchError) { this.state.filterSearchError = null; this.emit() }
    if (clauses.length === 0) return
    const key = JSON.stringify(clauses)
    if (this.searchTimer) {
      // Same clause set: keep the ALREADY-PENDING re-run. Resetting the timer
      // on every unrelated traffic flush postponed results indefinitely under
      // steady traffic (the 350 ms debounce never expired).
      if (key === this.pendingSearchKey) return
      clearTimeout(this.searchTimer)
    }
    this.pendingSearchKey = key
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null
      this.pendingSearchKey = null
      this.runSpecialSearch()
    }, 350)
  }

  private runSpecialSearch(): void {
    const clauses = this.activeSpecialClauses
    if (clauses.length === 0) return
    if (this.searchInFlight) { this.searchAgain = true; return }
    this.searchInFlight = true
    this.searchAgain = false
    const seq = ++this.searchSeq
    void import('../api')
      .then(({ api }) => api.engineFilterSearch(clauses))
      .then((results) => {
        if (seq !== this.searchSeq) return
        for (const r of results) this.specialResults.set(r.key, new Set(r.ids))
        this.state.filterVersion++
        if (this.autoSelect) this.selectLatestVisible()
        this.emit()
      })
      .catch((error) => {
        if (seq !== this.searchSeq) return
        this.state.filterSearchError = String(error)
        this.emit()
      })
      .finally(() => {
        this.searchInFlight = false
        if (this.searchAgain) this.scheduleSpecialSearch()
      })
  }
}

export function isJsonContentType(ct?: string): boolean {
  return !!ct && /json/i.test(ct) && !/graphql/i.test(ct)
}
export function isFormContentType(ct?: string): boolean {
  return !!ct && /urlencoded|multipart\/form-data/i.test(ct)
}
export function isXmlContentType(ct?: string): boolean {
  return !!ct && /xml/i.test(ct) && !/svg/i.test(ct)
}
export function isJsContentType(ct?: string): boolean {
  return !!ct && /(javascript|ecmascript)/i.test(ct)
}
export function isCssContentType(ct?: string): boolean {
  return !!ct && /text\/css/i.test(ct)
}
export function isDocumentContentType(ct?: string): boolean {
  return !!ct && /text\/html|application\/pdf|plain/i.test(ct)
}
export function isMediaContentType(ct?: string): boolean {
  return !!ct && /(image|video|audio|font)/i.test(ct)
}
export function isGraphql(row: TrafficRow): boolean {
  return /graphql/i.test(row.request.path) || /graphql/i.test(row.contentType ?? '')
}

/* ------------------------------------------------------------------ */
/* Special-clause evaluation for locally imported rows (sessions/HAR): */
/* engine search does not know these ids, so match against the cached  */
/* transaction detail directly.                                        */
/* ------------------------------------------------------------------ */

const LOCAL_BODY_CHARS = 1 * 1024 * 1024 // ~1 MiB of body text considered

function bodyTextFromB64(b64: string | undefined): string {
  if (!b64) return ''
  try {
    // keep base64 length a multiple of 4 when truncating
    const capped = b64.length > LOCAL_BODY_CHARS ? b64.slice(0, (LOCAL_BODY_CHARS >> 2) << 2) : b64
    const bin = atob(capped)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes).toLowerCase()
  } catch {
    return ''
  }
}

function headerValueOf(entries: { name: string; value: string }[] | undefined, name: string): string | undefined {
  const lower = name.toLowerCase()
  return entries?.find((h) => h.name.toLowerCase() === lower)?.value
}

function localSpecialMatch(t: Transaction, field: string, op: string, value: string): boolean {
  if (field === 'requestbody' || field === 'responsebody') return matchFilterStr(bodyTextFromB64(field === 'requestbody' ? t.request.body : t.response?.body), value, op as never)
  if (field === 'requestheaders' || field === 'responseheaders') return matchFilterStr((field === 'requestheaders' ? t.request.headers : t.response?.headers ?? []).map((h) => h.name + ': ' + h.value).join('\n'), value, op as never)
  if (field === 'body') {
    const text = `${bodyTextFromB64(t.request.body)}\n${bodyTextFromB64(t.response?.body)}`
    return matchFilterStr(text, value, op as never)
  }
  if (field.startsWith('header.')) {
    const name = field.slice(7)
    const found = headerValueOf(t.request.headers, name) ?? headerValueOf(t.response?.headers, name)
    return matchFilterStr(found ?? '', value, op as never)
  }
  if (field.startsWith('query.')) {
    const qi = t.request.path.indexOf('?')
    if (qi < 0) return matchFilterStr('', value, op as never)
    const name = field.slice(6)
    let found: string | undefined
    for (const pair of t.request.path.slice(qi + 1).split('&')) {
      const eq = pair.indexOf('=')
      let k = eq >= 0 ? pair.slice(0, eq) : pair
      try {
        k = decodeURIComponent(k)
      } catch {
        /* raw */
      }
      if (k === name) {
        let v = eq >= 0 ? pair.slice(eq + 1) : ''
        try {
          v = decodeURIComponent(v.replace(/\+/g, ' '))
        } catch {
          /* raw */
        }
        found = v
        break
      }
    }
    return matchFilterStr(found ?? '', value, op as never)
  }
  return false
}

export const trafficStore = new TrafficStore()

export function useTrafficState(): TrafficState {
  return useSyncExternalStore(trafficStore.subscribe, trafficStore.getSnapshot)
}

export function shallowEqual<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as (keyof T)[]
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]))
}

/** Selectors retain their last value across unrelated store notifications. */
export function useTrafficSelector<T>(selector: (state: TrafficState) => T, equal: (a: T, b: T) => boolean = Object.is, store: TrafficStore = trafficStore): T {
  const current = useRef({ selector, equal })
  current.current = { selector, equal }
  const cache = useRef<{ value: T } | null>(null)
  const snapshot = useCallback(() => {
    const value = current.current.selector(store.state)
    if (!cache.current || !current.current.equal(cache.current.value, value)) cache.current = { value }
    return cache.current.value
  }, [store])
  return useSyncExternalStore(store.subscribe, snapshot)
}

export const contentTypeMatchers = {
  isJsonContentType,
  isFormContentType,
  isXmlContentType,
  isJsContentType,
  isCssContentType,
  isDocumentContentType,
  isMediaContentType
}
