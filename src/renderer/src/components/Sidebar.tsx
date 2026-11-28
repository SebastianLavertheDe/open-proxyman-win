import { t as translate } from '../utils/i18n'
import { requestInput } from './P2Dialogs'
import { DataBarVerticalRegular, PinRegular, SaveRegular, GlobeRegular } from '@fluentui/react-icons'
import { shallowEqual } from '../store/traffic'
// Sidebar: Capture / Favorites / All quick items + the Apps / Domains source
// lists: apps contain one level of domains; no URL-path nesting.
//  - Blueprint tree indentation 23px per level (depth starts at 0)
//  - group label rows on hsl(var(--background-tree-label)), 11px semibold
//  - ns-selected active rows (var(--ns-selected-bg)/-text), neutral hover
//  - per-node context menu (23-item contextMenuSourceList, cropped by type)
//  - top filter bar (SidebarFilterBar, 200ms debounce, Esc clears)
// Local-only session state lives in localStorage (pinned domains/apps, device
// nicknames, tree-hidden nodes) — see handoff_sidebar.md for the contracts.
import type { TrafficRow } from '@shared/protocol'
import { useEffect, useMemo, useState } from 'react'
import { trafficStore, useTrafficSelector } from '../store/traffic'
import { useT } from '../utils/i18n'
import { ContextMenu, type CtxMenuEntry } from './ContextMenu'
import './Sidebar.css'
import { AppIcon, findAppClient } from './AppIcon'
import { SidebarFilterBar, TREE_CONTAINER_ID } from './SidebarFilterBar'
import { toast } from './Toast'
import { api, type ClientEntry } from '../api'
import { ModalWindow } from './ModalWindow'

/* ---------------- localStorage-backed session sets ---------------- */

export const PINNED_DOMAINS_KEY = 'opx-pinned-domains'
export const PINNED_APPS_KEY = 'opx-pinned-apps'
export const HIDDEN_NODES_KEY = 'opx-hidden-nodes'
export const DEVICE_NICKNAMES_KEY = 'opx-device-nicknames'

function readSet(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key)
    return new Set(raw ? (JSON.parse(raw) as string[]) : [])
  } catch {
    return new Set()
  }
}

function writeSet(key: string, set: Set<string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify([...set]))
  } catch {
    /* storage unavailable — session-only fallback */
  }
}

function readNicknames(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(DEVICE_NICKNAMES_KEY)
    return raw ? (JSON.parse(raw) as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/* ---------------- tree model ---------------- */

type NodeKind = 'domain' | 'path' | 'app' | 'appDomain' | 'appPath'

interface TreeNode {
  /** stable id, e.g. `domain:host` / `path:host:a/b` / `app:proc` / `app:proc:domain:host` */
  id: string
  label: string
  /** 0-based nesting level → paddingLeft = depth * 23px */
  depth: number
  count: number
  kind: NodeKind
  /** request host this node belongs to ('' for app roots) */
  host: string
  /** owning app process name for Apps-tree nodes */
  app?: string
  /** slash-joined path segments below the host (path nodes only) */
  chain?: string
  children: TreeNode[]
}

function buildDomainTree(rows: TrafficRow[]): TreeNode[] {
  const byHost = new Map<string, number>()
  for (const row of rows) {
    const host = row.request.host
    byHost.set(host, (byHost.get(host) ?? 0) + 1)
  }
  const nodes: TreeNode[] = []
  for (const [host, count] of byHost) {
    nodes.push({
      id: `domain:${host}`,
      label: host,
      depth: 0,
      count,
      kind: 'domain',
      host,
      children: []
    })
  }
  return nodes
}

function buildAppTree(rows: TrafficRow[]): TreeNode[] {
  const byApp = new Map<string, { count: number; hosts: Map<string, number> }>()
  for (const row of rows) {
    const app = row.client?.processName ?? 'unknown'
    let entry = byApp.get(app)
    if (!entry) {
      entry = { count: 0, hosts: new Map() }
      byApp.set(app, entry)
    }
    entry.count++
    const host = row.request.host
    entry.hosts.set(host, (entry.hosts.get(host) ?? 0) + 1)
  }
  const nodes: TreeNode[] = []
  for (const [app, entry] of byApp) {
    nodes.push({
      id: `app:${app}`,
      label: app,
      depth: 0,
      count: entry.count,
      kind: 'app',
      host: '',
      app,
      children: [...entry.hosts].map(([host, count]) => ({
        id: `app:${app}:domain:${host}`, label: host, depth: 1,
        count, kind: 'appDomain', host, app, children: []
      }))
    })
  }
  return nodes
}

/** Drop locally "deleted" nodes (session exclusion set) with their subtrees. */
function pruneHidden(nodes: TreeNode[], hidden: Set<string>): TreeNode[] {
  if (hidden.size === 0) return nodes
  const walk = (list: TreeNode[]): TreeNode[] =>
    list.filter((n) => !hidden.has(n.id)).map((n) => (n.children.length > 0 ? { ...n, children: walk(n.children) } : n))
  return walk(nodes)
}

/** Pinned first, then alphabetically or by request count (recursive). */
function sortTree(nodes: TreeNode[], alphabet: boolean, isPinned: (n: TreeNode) => boolean, labelOf = (n: TreeNode): string => n.label): TreeNode[] {
  const list = [...nodes].sort((a, b) => {
    const pa = isPinned(a) ? 0 : 1
    const pb = isPinned(b) ? 0 : 1
    if (pa !== pb) return pa - pb
    const byName = labelOf(a).localeCompare(labelOf(b), undefined, { numeric: true, sensitivity: 'base' })
    if (alphabet) return byName
    return b.count - a.count || byName
  })
  return list.map((n) => (n.children.length > 0 ? { ...n, children: sortTree(n.children, alphabet, isPinned) } : n))
}

/** Local tree filter: keep self-matches (with their full subtree) and
    branches that contain a match deeper down. */
function applyTreeFilter(nodes: TreeNode[], needle: string): TreeNode[] {
  const text = needle.trim().toLowerCase()
  if (!text) return nodes
  const walk = (list: TreeNode[]): TreeNode[] => {
    const out: TreeNode[] = []
    for (const n of list) {
      const self = n.label.toLowerCase().includes(text) || n.host.toLowerCase().includes(text)
      if (self) {
        out.push(n) // self match: reveal the entire subtree
      } else {
        const children = walk(n.children)
        if (children.length > 0) out.push({ ...n, children })
      }
    }
    return out
  }
  return walk(nodes)
}

/* ---------------- context menu ---------------- */

function dispatchCustom(name: string, detail: unknown): void {
  window.dispatchEvent(new CustomEvent(name, { detail }))
}

const RULE_TOOLS: { id: string; label: string }[] = [
  { id: 'breakpoint', label: translate("Breakpoint...") },
  { id: 'map-local', label: translate("Map Local...") },
  { id: 'map-remote', label: translate("Map Remote...") },
  { id: 'block-list', label: translate("Block List...") },
  { id: 'allow-list', label: translate("Allow List...") },
  { id: 'scripting', label: translate("Scripting...") },
  { id: 'network-conditions', label: translate("Network Conditions...") }
]

const EXPORT_FORMATS: { id: 'proxyman-log' | 'har' | 'csv'; label: string }[] = [
  { id: 'proxyman-log', label: translate("as Proxyman Log") },
  { id: 'har', label: translate("as HAR (HTTP Archive)") },
  { id: 'csv', label: translate("as CSV") }
]

function buildNodeMenu(
  node: TreeNode,
  actions: {
    pinnedDomains: Set<string>
    pinnedApps: Set<string>
    sortAlphabet: boolean
    nicknames: Record<string, string>
    onPinDomain(host: string, pin: boolean): void
    onPinApp(app: string, pin: boolean): void
    onToggleSort(): void
    onSetNickname(host: string): void
    onHideNode(node: TreeNode): void
    onNewDomain(): void
    sslEnabled(host: string): boolean
    appDetails?: ClientEntry
    onAppDetails(): void
  }
): CtxMenuEntry[] {
  const t = tFn
  const sortItem: CtxMenuEntry = {
    type: 'item',
    label: t('Sort by Alphabet'),
    checked: actions.sortAlphabet,
    onClick: actions.onToggleSort
  }
  const pinItems = (pinned: boolean, onPin: () => void, onUnpin: () => void): CtxMenuEntry[] => [
    { type: 'item', label: t(pinned ? 'Unpin' : 'Pin'), onClick: pinned ? onUnpin : onPin }
  ]

  if (node.kind === 'app') {
    // Apps nodes keep a cropped menu: Pin/Unpin + Sort (SSL Proxying is only
    // offered on non-app nodes, spec §3.2).
    const pinned = actions.pinnedApps.has(node.label)
    return [
      { type: 'item', label: t('App Details...'), onClick: actions.onAppDetails },
      { type: 'item', label: t('Show in File Manager'), disabled: !actions.appDetails?.executablePath, onClick: () => { if (actions.appDetails?.executablePath) void api.shellShowItemInFolder(actions.appDetails.executablePath) } },
      { type: 'separator' },
      ...pinItems(
        pinned,
        () => actions.onPinApp(node.label, true),
        () => actions.onPinApp(node.label, false)
      ),
      sortItem
    ]
  }

  // domain / path nodes (Domains tree + per-app sub-tree)
  const host = node.host
  const pinned = actions.pinnedDomains.has(host)
  return [
    {
      type: 'item',
      label: t('Open in new Tab'),
      onClick: () => dispatchCustom('open-domain-tab', host)
    },
    { type: 'item', label: t('Open as Split View'), onClick: () => dispatchCustom('open-split-view', host) },
    { type: 'sub', label: t('New'), items: [{ type: 'item', label: t('Domain...'), onClick: actions.onNewDomain }] },
    { type: 'item', label: t('Set Device Nickname'), onClick: () => actions.onSetNickname(host) },
    { type: 'separator' },
    ...pinItems(
      pinned,
      () => actions.onPinDomain(host, true),
      () => actions.onPinDomain(host, false)
    ),
    sortItem,
    { type: 'separator' },
    { type: 'item', label: t(actions.sslEnabled(host) ? 'Disable SSL Proxying' : 'Enable SSL Proxying'), onClick: () => dispatchCustom(actions.sslEnabled(host) ? 'disable-ssl-domain' : 'enable-ssl-domain', host) },
    {
      type: 'sub',
      label: t('Tools'),
      items: RULE_TOOLS.flatMap((tool, index): CtxMenuEntry[] => [...([1, 3, 5, 6].includes(index) ? [{ type: 'separator' as const }] : []), {
        type: 'item' as const,
        label: t(tool.label),
        onClick: () => dispatchCustom('open-rule-tool', tool.id)
      }])
    },
    {
      type: 'sub',
      label: t('Export'),
      items: EXPORT_FORMATS.map((fmt) => ({
        type: 'item' as const,
        label: t(fmt.label),
        onClick: () => dispatchCustom('export-node', { nodeId: node.id, format: fmt.id })
      }))
    },
    { type: 'separator' },
    {
      // spec §3.2: Delete requires node depth >= 3 (session-only hide)
      type: 'item',
      label: t('Delete'),
      icon: '🗑', shortcut: 'Ctrl+Backspace',
      disabled: node.depth < 3,
      onClick: () => actions.onHideNode(node)
    }
  ]
}

/** module-level t binding for helpers outside the component */
let tFn: (key: string) => string = (key) => key

/* ---------------- component ---------------- */

export function Sidebar({ sslHosts = [], overviewActive = false, onShowTraffic }: { sslHosts?: string[]; overviewActive?: boolean; onShowTraffic?(): void }): React.JSX.Element {
  const t = useT()
  tFn = t
  const state = useTrafficSelector((s) => ({ rows: s.rows, clients: s.clients, structureVersion: s.structureVersion, filterVersion: s.filterVersion }), shallowEqual)

  const [treeFilter, setTreeFilter] = useState('')
  const [sortAlphabet, setSortAlphabet] = useState(true)
  const [pinnedDomains, setPinnedDomains] = useState<Set<string>>(() => readSet(PINNED_DOMAINS_KEY))
  const [pinnedApps, setPinnedApps] = useState<Set<string>>(() => readSet(PINNED_APPS_KEY))
  const [hiddenNodes, setHiddenNodes] = useState<Set<string>>(() => readSet(HIDDEN_NODES_KEY))
  const [nicknames, setNicknames] = useState<Record<string, string>>(() => readNicknames())
  const [menu, setMenu] = useState<{ x: number; y: number; node: TreeNode } | null>(null)
  const [addApps, setAddApps] = useState<string[]>([])
  const [addAppOpen, setAddAppOpen] = useState(false)
  const [newDomain, setNewDomain] = useState<string | null>(null)
  const [appInfo, setAppInfo] = useState<Record<string, ClientEntry>>({})
  const [detailsApp, setDetailsApp] = useState<string | null>(null)

  const domainTree = useMemo(() => { const tree = buildDomainTree(state.rows); for (const host of pinnedDomains) if (!tree.some((node) => node.host === host)) tree.push({ id: 'domain:' + host, label: host, host, depth: 0, count: 0, kind: 'domain', children: [] }); return pruneHidden(tree, hiddenNodes) }, [state.structureVersion, hiddenNodes, pinnedDomains])
  const appTree = useMemo(() => { const tree = buildAppTree(state.rows); for(const name of pinnedApps) if(!tree.some(node => node.label === name)) tree.push({id:'app:'+name,label:name,app:name,host:'',depth:0,count:0,kind:'app',children:[]}); return pruneHidden(tree,hiddenNodes) }, [state.structureVersion,hiddenNodes,pinnedApps])

  const sortedDomains = useMemo(
    () => sortTree(domainTree, sortAlphabet, (n) => pinnedDomains.has(n.host)),
    [domainTree, sortAlphabet, pinnedDomains]
  )
  const sortedApps = useMemo(
    () => sortTree(appTree, sortAlphabet, (n) => n.kind === 'app' ? pinnedApps.has(n.label) : pinnedDomains.has(n.host), (n) => {
      const client = findAppClient(n.label, state.clients)
      return client?.displayName || client?.processName || n.label
    }),
    [appTree, sortAlphabet, pinnedApps, pinnedDomains, state.clients]
  )

  const visibleDomains = useMemo(() => applyTreeFilter(sortedDomains, treeFilter), [sortedDomains, treeFilter])
  const visibleApps = useMemo(() => applyTreeFilter(sortedApps, treeFilter), [sortedApps, treeFilter])

  const pinnedCount = state.rows.filter((r) => r.pinned).length
  const savedCount = state.rows.filter((r) => r.saved).length
  const f = trafficStore.filter

  const togglePinDomain = (host: string, pin: boolean): void => {
    const next = new Set(pinnedDomains)
    if (pin) next.add(host)
    else next.delete(host)
    writeSet(PINNED_DOMAINS_KEY, next)
    setPinnedDomains(next)
  }

  const togglePinApp = (app: string, pin: boolean): void => {
    const next = new Set(pinnedApps)
    if (pin) next.add(app)
    else next.delete(app)
    writeSet(PINNED_APPS_KEY, next)
    setPinnedApps(next)
  }

  const setDeviceNickname = async (host: string): Promise<void> => {
    const next = await requestInput({ title:translate("Set Device Nickname"), label:translate("Device Nickname"), initial:nicknames[host] ?? '' })
    if (next === null) return
    const trimmed = next.trim()
    const map = { ...nicknames }
    if (trimmed) map[host] = trimmed
    else delete map[host]
    try {
      window.localStorage.setItem(DEVICE_NICKNAMES_KEY, JSON.stringify(map))
    } catch {
      /* ignore */
    }
    setNicknames(map)
    toast.show({ title: t('Set Device Nickname'), description: trimmed || host })
  }

  const hideNode = (node: TreeNode): void => {
    const next = new Set(hiddenNodes)
    next.add(node.id)
    writeSet(HIDDEN_NODES_KEY, next)
    setHiddenNodes(next)
    toast.show({ title: t('Deleted (session only)') })
  }

  const onNodeClick = (node: TreeNode): void => {
    onShowTraffic?.()
    if (node.kind === 'app') {
      const next = f.app === node.label && !f.domain ? null : node.label
      trafficStore.setFilter({ app: next, domain: null, favoritesOnly: 'all' })
    } else {
      const next = f.domain === node.host && (f.app ?? '') === (node.app ?? '') ? null : node.host
      trafficStore.setFilter({ domain: next, app: node.app ?? null, favoritesOnly: 'all' })
    }
  }

  const isNodeActive = (node: TreeNode): boolean => {
    // only selectable nodes light up; path nodes keep their parent highlighted
    if (node.kind === 'app') return f.app === node.label && !f.domain
    if (node.kind === 'domain') return !f.app && f.domain === node.host
    if (node.kind === 'appDomain') return f.app === node.app && f.domain === node.host
    return false
  }

  const nodeLabel = (node: TreeNode): string => {
    if (node.kind === 'app') {
      const client = findAppClient(node.label, state.clients)
      return client?.displayName || client?.processName || node.label
    }
    const nick = nicknames[node.host]
    return nick && (node.kind === 'domain' || node.kind === 'appDomain') ? nick : node.label
  }

  const nodeTitle = (node: TreeNode): string => {
    if (node.kind === 'app') return node.label
    const nick = nicknames[node.host]
    const full = node.chain ? `${node.host}/${node.chain}` : node.host
    return nick ? `${nick} (${full})` : full
  }

  useEffect(() => { const pin = (event: Event): void => togglePinDomain(String((event as CustomEvent).detail), true); window.addEventListener('pin-domain', pin); return () => window.removeEventListener('pin-domain', pin) }, [pinnedDomains])

  const openMenu = (e: React.MouseEvent, node: TreeNode): void => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, node })
    if (node.kind === 'app') void api.clientDetails(node.label).then((info) => { if (info) setAppInfo((prev) => ({ ...prev, [node.label]: info })) }).catch(() => undefined)
  }

  const menuActions = {
    onNewDomain: () => setNewDomain(''),
    sslEnabled: (host: string) => sslHosts.some((pattern) => pattern === '*' || pattern === host || pattern.startsWith('*.') && host.endsWith(pattern.slice(1))),
    appDetails: menu ? appInfo[menu.node.label] : undefined,
    onAppDetails: () => { if (menu) setDetailsApp(menu.node.label) },
    pinnedDomains,
    pinnedApps,
    sortAlphabet,
    nicknames,
    onPinDomain: togglePinDomain,
    onPinApp: togglePinApp,
    onToggleSort: () => setSortAlphabet((v) => !v),
    onSetNickname: setDeviceNickname,
    onHideNode: hideNode
  }

  return (
    <div className="sidebar" onKeyDown={(event) => {
      if (event.target instanceof HTMLInputElement) return
      const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.sidebar-item, .sidebar-tree-item'))
      const index = elements.indexOf(document.activeElement as HTMLElement)
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); const firstTree = event.currentTarget.querySelector<HTMLElement>('.sidebar-tree-item'); if(event.key === 'ArrowDown' && document.activeElement === elements[0] && firstTree) firstTree.focus(); else if(event.key === 'ArrowUp' && document.activeElement === firstTree) elements[0]?.focus(); else elements[Math.max(0, Math.min(elements.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus() }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); (document.activeElement as HTMLElement)?.click() }
      if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && document.activeElement?.hasAttribute('aria-expanded')) { const expanded = document.activeElement.getAttribute('aria-expanded') === 'true'; if (expanded !== (event.key === 'ArrowRight')) document.activeElement.querySelector<HTMLButtonElement>('.tree-caret')?.click() }
      if (event.ctrlKey && event.key === 'Backspace' && menu && menu.node.depth >= 3) { event.preventDefault(); hideNode(menu.node) }
    }}>
      {addAppOpen && <ModalWindow title={translate("Add App")} width={480} onClose={() => setAddAppOpen(false)}>{addApps.length ? addApps.map((name) => <button className="rw-btn" key={name} onClick={() => { togglePinApp(name, true); setAddAppOpen(false) }}>{name}</button>) : <p>{translate("No connected apps. Configure an app to use this proxy, then send a request.")}</p>}</ModalWindow>}
      {newDomain !== null && <ModalWindow title={translate("Add Pinned Domain")} width={480} onClose={() => setNewDomain(null)}>
        <label>{translate("Domain")}<input autoFocus className="rw-input" value={newDomain} onChange={(e) => setNewDomain(e.target.value)} /></label>
        <p>{translate("Only Host: without Port, Path and Query")}</p>
        <button className="rw-btn" disabled={!newDomain.trim() || /[\s/:?#]/.test(newDomain)} onClick={() => { togglePinDomain(newDomain.trim(), true); setNewDomain(null) }}>{translate("Add")}</button>
      </ModalWindow>}
      {detailsApp && <ModalWindow title={translate("App Details")} width={520} onClose={() => setDetailsApp(null)}>
        <dl><dt>{translate("Name")}</dt><dd>{appInfo[detailsApp]?.displayName ?? detailsApp}</dd><dt>{translate("Process")}</dt><dd>{detailsApp}</dd><dt>{translate("PID")}</dt><dd>{appInfo[detailsApp]?.pid ?? '—'}</dd><dt>{translate("Executable")}</dt><dd style={{ overflowWrap: 'anywhere' }}>{appInfo[detailsApp]?.executablePath ?? translate("Not available")}</dd></dl>
      </ModalWindow>}
      <div className="tree-group-label">{t('Capture')}</div>
      <SidebarItem
        icon={<DataBarVerticalRegular />}
        label={t('Overview')}
        active={overviewActive}
        onClick={() => {
          trafficStore.setFilter({ app: null, domain: null, favoritesOnly: 'all' })
          window.dispatchEvent(new CustomEvent('show-overview'))
        }}
      />

      <div className="tree-group-label">{t('Favorites')}</div>
      <SidebarItem
        icon={<PinRegular />}
        label={t('sidebar.pinned')}
        count={pinnedCount}
        active={!overviewActive && f.favoritesOnly === 'pinned'}
        onClick={() => { onShowTraffic?.();
          trafficStore.setFilter({
            favoritesOnly: f.favoritesOnly === 'pinned' ? 'all' : 'pinned',
            app: null,
            domain: null
          })
        }}
      />
      <SidebarItem
        icon={<SaveRegular />}
        label={t('sidebar.saved')}
        count={savedCount}
        active={!overviewActive && f.favoritesOnly === 'saved'}
        onClick={() => { onShowTraffic?.();
          trafficStore.setFilter({
            favoritesOnly: f.favoritesOnly === 'saved' ? 'all' : 'saved',
            app: null,
            domain: null
          })
        }}
      />

      <div className="tree-group-label">{t('All')}</div>
      <SidebarItem
        icon={<GlobeRegular />}
        label={t('All Traffic')}
        count={state.rows.length}
        active={!overviewActive && !f.app && !f.domain && f.favoritesOnly === 'all'}
        onClick={() => { onShowTraffic?.(); trafficStore.setFilter({ app: null, domain: null, favoritesOnly: 'all' }) }}
      />

      <div className="sidebar-tree" id={TREE_CONTAINER_ID} tabIndex={4}>
        {/* ---------- Apps ---------- */}
        <SourceGroup id="apps" label={t('sidebar.apps')} count={sortedApps.length} defaultExpanded>
          {renderBranch(visibleApps, {
            isNodeActive,
            labelOf: nodeLabel,
            titleOf: nodeTitle,
            onClick: onNodeClick,
            onContextMenu: openMenu,
            pinnedDomains,
            pinnedApps,
            nicknames,
            clients: state.clients
          })}
          {sortedApps.length === 0 && (
            <div className="tree-empty">
              {t('Make a request through Proxyman to list an app here.')}
              <button className="tree-empty-add" onClick={() => { void api.clientsList().then((clients) => { setAddApps(clients.map((c) => c.processName)); setAddAppOpen(true) }) }}>
                {t('Add App')}
              </button>
            </div>
          )}
        </SourceGroup>

        {/* ---------- Domains ---------- */}
        <SourceGroup id="domains" label={t('sidebar.domains')} count={sortedDomains.length} defaultExpanded={false}>
          {renderBranch(visibleDomains, {
            isNodeActive,
            labelOf: nodeLabel,
            titleOf: nodeTitle,
            onClick: onNodeClick,
            onContextMenu: openMenu,
            pinnedDomains,
            pinnedApps,
            nicknames,
            clients: state.clients
          })}
          {sortedDomains.length === 0 && <div className="tree-empty">{t('No domains yet')}</div>}
        </SourceGroup>
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={buildNodeMenu(menu.node, menuActions).filter(item => !treeFilter || !('label' in item) || ![t('New'), t('Set Device Nickname'), t('Unpin'), t('Open in new Tab')].includes(item.label ?? ''))} onClose={() => setMenu(null)} />
      )}

      {/* upstream places the tree filter bar at the bottom of the sidebar */}
      <SidebarFilterBar onFilterChange={setTreeFilter} />
    </div>
  )
}

/* ---------------- rendering ---------------- */

function SourceGroup({ id, label, count, defaultExpanded, children }: {
  id: 'apps' | 'domains'; label: string; count: number; defaultExpanded: boolean; children: React.ReactNode
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(() => {
    try { const saved = localStorage.getItem('tree-fold:group:' + id); return saved === null ? defaultExpanded : saved !== 'closed' }
    catch { return defaultExpanded }
  })
  return <section className="sidebar-source-section" data-source-group={id}>
    <button type="button" className="sidebar-tree-item sidebar-source-group" aria-expanded={expanded} aria-controls={'source-group-' + id} onClick={() => {
      const next = !expanded
      setExpanded(next)
      try { localStorage.setItem('tree-fold:group:' + id, next ? 'open' : 'closed') } catch { /* optional persistence */ }
    }}>
      <span className="tree-caret" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      <svg className="tree-group-icon" viewBox="0 0 20 20" aria-hidden="true">
        {id === 'apps'
          ? <path fill="currentColor" d="M2 4a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v2H2V4Zm0 5h16v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V9Z" />
          : <g fill="none" stroke="currentColor" strokeWidth="1.3"><circle cx="10" cy="10" r="8" /><ellipse cx="10" cy="10" rx="3.5" ry="8" /><path d="M2 10h16M4 5.5h12M4 14.5h12" /></g>}
      </svg>
      <span className="tree-label">{label}</span><span className="tree-count-badge">{count}</span>
    </button>
    {expanded && <div className="sidebar-tree-list" id={'source-group-' + id}>{children}</div>}
  </section>
}

interface BranchCtx {
  isNodeActive(node: TreeNode): boolean
  labelOf(node: TreeNode): string
  titleOf(node: TreeNode): string
  onClick(node: TreeNode): void
  onContextMenu(e: React.MouseEvent, node: TreeNode): void
  pinnedDomains: Set<string>
  pinnedApps: Set<string>
  nicknames: Record<string, string>
  clients: ClientEntry[]
}

function renderBranch(nodes: TreeNode[], ctx: BranchCtx): React.JSX.Element[] {
  return nodes.map((node) => (
    <TreeNodeRow key={node.id} node={node} ctx={ctx} />
  ))
}

function TreeNodeRow({ node, ctx }: { node: TreeNode; ctx: BranchCtx }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const hasChildren = node.children.length > 0
  const active = ctx.isNodeActive(node)
  const pinned = node.host !== '' && ctx.pinnedDomains.has(node.host)
  return (
    <>
      <div
        tabIndex={0} role="treeitem" className={'sidebar-tree-item' + (active ? ' active' : '')}
        aria-expanded={hasChildren ? expanded : undefined}
        aria-level={node.depth + 1}
        style={{ paddingLeft: (node.depth + 1) * 23 }}
        title={ctx.titleOf(node)}
        onClick={() => ctx.onClick(node)}
        onContextMenu={(e) => ctx.onContextMenu(e, node)}
      >
        {hasChildren && <button type="button" className="tree-caret" tabIndex={-1}
          aria-label={expanded ? translate("Collapse app domains") : translate("Expand app domains")}
          onClick={(event) => { event.stopPropagation(); setExpanded((value) => !value) }}
        >{expanded ? '▾' : '▸'}</button>}
        {node.kind === 'app' ? <AppIcon app={node.label} clients={ctx.clients} /> : null}
        {node.kind === 'appDomain' && <svg className="tree-app-icon" viewBox="0 0 20 20" aria-hidden="true"><g fill="none" stroke="currentColor" strokeWidth="1.3"><circle cx="10" cy="10" r="8" /><ellipse cx="10" cy="10" rx="3.5" ry="8" /><path d="M2 10h16" /></g></svg>}
        {pinned && <span className="tree-pin" title={translate("Pinned")}>📌</span>}
        <span className="tree-label">{ctx.labelOf(node)}</span>
        <span className="tree-count-badge">{node.count}</span>
      </div>
      {hasChildren && expanded && <div role="group">{renderBranch(node.children, ctx)}</div>}
    </>
  )
}

function SidebarItem({
  icon,
  label,
  count,
  active,
  onClick
}: {
  icon: React.ReactNode
  label: string
  count?: number
  active?: boolean
  onClick(): void
}): React.JSX.Element {
  return (
    <div tabIndex={0} role="button" aria-current={active ? 'page' : undefined} className={'sidebar-item' + (active ? ' active' : '')} onClick={onClick} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onClick() } }}>
      <span className="sidebar-item-icon">{icon}</span>
      <span className="sidebar-item-label">{label}</span>
      {count !== undefined && count > 0 && <span className="tree-count-badge">{count}</span>}
    </div>
  )
}
