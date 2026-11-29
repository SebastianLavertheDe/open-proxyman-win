import { t as translate } from './utils/i18n'
import { normalizePanels } from '../../shared/panels'
import { P2Dialogs, confirmAction, showError, withProgress } from './components/P2Dialogs'
import { SplitTrafficPane } from './components/SplitTrafficPane'
// App shell — Proxyman Windows layout skeleton:
// TitleBar(h-7) → WorkspaceTabBar(36px, >=2 tabs) → SystemBar(h-11) →
// [FilterRow] → main(sidebar | table / bottom+right detail) → BottomNavBar(h-10)
// → overlays (dialogs, windows, breakpoint bar, toasts).
import type { AppSettings, CertificateInfo, CustomCertificatesState, Rules, SSLProxyRule, Transaction } from '@shared/protocol'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import { AboutDialog } from './components/AboutDialog'
import { AccessControlPromptModal, AccessControlWindow } from './components/AccessControlWindow'
import type { BottomNavToolTarget } from './components/BottomNavBar'
import { BreakpointBar } from './components/BreakpointBar'
import { BreakpointsWindow } from './components/BreakpointsWindow'
import { CertificateWindow } from './components/CertificateWindow'
import { ComposeWindow } from './components/ComposeWindow'
import { CustomizePreviewerWindow } from './components/CustomizePreviewerWindow'
import { FilterRow } from './components/FilterRow'
import { FilterTabs } from './components/FilterTabs'
import { LiveBottomNav, LiveDetailPane, LiveOverview, LiveSystemBar } from './components/LiveTrafficViews'
import type { MenuActions, MenuBarCertInfo, MenuBarToolStates } from './components/MenuBar'
import { installShortcuts } from './components/Shortcuts'
import { Sidebar } from './components/Sidebar'
import { TitleBar } from './components/TitleBar'
import { TlsKeyLogWindow } from './components/TlsKeyLogWindow'
import { toast, ToastViewport } from './components/Toast'
import { TrafficTable } from './components/TrafficTable'
import type { WorkspaceTab } from './components/WorkspaceTabBar'
import { WorkspaceTabBar } from './components/WorkspaceTabBar'
import {
  AdvanceProxySettingsDialog,
  CertificateGuideDialog,
  CommentFlowDialog,
  ExportPrivateKeyPasswordDialog,
  ManualSetupDialog,
  ResetCertificateConfirmDialog,
  SocksProxySettingsDialog,
  type CertificateGuideTab
} from './components/dialogs'
import { IconCommandSquare, IconGear, IconPanelBottom, IconPanelLeft, IconPanelRight, IconSplitView } from './components/icons'
import { useSelectedDetail } from './hooks/useSelectedDetail'
import { useSessionAutosave } from './hooks/useSessionAutosave'
import { applyMonacoTheme } from './monacoSetup'
import { shallowEqual, trafficStore, useTrafficSelector, type FilterTabId } from './store/traffic'
import { b64ToUtf8 } from './utils/bodyText'
import { languageFromSettings, setLanguage } from './utils/i18n'
import { createSessionCommands } from './utils/sessionCommands'
import { getDetailForSave } from './utils/trafficDetail'
import { PREFERENCE_DEFAULTS } from '../../shared/preferences'
import { createDefaultRules } from '../../shared/defaultRules'
import { setEditorDefaults } from './utils/editorPreferences'

// Stable shell children subscribe to their own traffic state.
const TrafficSidebar = memo(Sidebar)
const MemoTrafficTable = memo(TrafficTable)
const closeTrafficDetail = (): void => trafficStore.select(null)

// Heavy tool windows load on first open instead of at startup: RulesWindow is
// the biggest renderer module and ScriptingWindow owns the Monaco loader —
// static imports here put all of them into the initial main JS (~8 MB).
const RulesWindow = lazy(async () => {
  const m = await import('./components/rules/RulesWindow')
  return { default: m.RulesWindow }
})
const ScriptingWindow = lazy(async () => {
  const m = await import('./components/ScriptingWindow')
  return { default: m.ScriptingWindow }
})
const SettingsWindow = lazy(async () => {
  const m = await import('./components/SettingsWindow')
  return { default: m.SettingsWindow }
})
const DiffWindow = lazy(async () => {
  const m = await import('./components/DiffWindow')
  return { default: m.DiffWindow }
})
const CommandPalette = lazy(async () => {
  const m = await import('./components/CommandPalette')
  return { default: m.CommandPalette }
})

const EMPTY_RULES = createDefaultRules()

const DEFAULT_SETTINGS: AppSettings = {
  ...PREFERENCE_DEFAULTS,
  listenHost: '127.0.0.1',
  listenPort: 9090,
  autoOverrideSystemProxy: true,
  lanProxyEnabled: false,
  lanAllowedIps: [],
  bodySizeLimit: 8 * 1024 * 1024,
  autoSelectLatest: false,
  theme: 'light',
  keepCommentsOnClear: true,
  showConnectTunnels: true,
  fonts: { ui: 'Segoe UI', mono: 'Consolas' },
  columns: ['id', 'url', 'client', 'method', 'status', 'time', 'duration', 'request', 'response', 'ssl', 'edited', 'tools', 'comment'],
  tlsKeyLogEnabled: false,
  savedFilters: [],
  lastFilterText: '',
  language: 'en',
  updateManifestUrl: '',
  customHeaderColumns: { request: [], response: [] },
  tableFontSize: 12,
  autoStartRecording: false
}

export type RulesTarget =
  | 'all'
  | 'sslProxyingList'
  | 'mapLocal'
  | 'mapRemote'
  | 'blockList'
  | 'allowList'
  | 'noCaching'
  | 'breakpoint'
  | 'networkConditions'
  | 'dnsOverride'
  | 'reverseProxy'
  | 'externalProxy'
  | 'rewrite'
  | 'redirect'
  | 'abort'
  | 'clientTLS'
  | null

export interface ComposeInitial {
  bodyBase64?: string
  method: string
  url: string
  headers: { name: string; value: string }[]
  body: string
}

/** Apply the theme to the document root; 'system' resolves via matchMedia.
 *  Upstream mechanism: `.light`/`.dark` class on <html> plus a JS-injected
 *  inline-variable channel (datagrid-equivalent + workspace tab bar keys). */
function applyTheme(theme: AppSettings['theme']): void {
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const root = document.documentElement
  root.classList.remove('light', 'dark')
  root.classList.add(dark ? 'dark' : 'light')
  // datagrid-equivalent channel (upstream injects --mui-datagrid-* with these values)
  const vars = dark
    ? {
        '--tt-header-bg': '#24272A',
        '--tt-header-color': '#e0e0e0',
        '--tt-row-odd-bg': '#262626',
        '--tt-row-even-bg': '#2d2d2d',
        '--tt-row-color': '#e0e0e0',
        '--tt-hover-bg': 'rgba(1, 99, 225, 0.2)',
        '--tt-root-bg': '#1C2021',
        '--tt-sort-icon-color': '#e0e0e0',
        '--tab-system-bar-bg-selected': '#484848',
        '--tab-system-bar-bg': '#2b2b2b',
        '--tab-system-bar-hover': '#3b3b3b',
        '--tab-system-bar-selected-border': '#626262',
        '--tab-system-bar-divider': '#363636',
        '--tab-system-bar-color': '#eeeeee',
        '--tab-system-bar-color-inactive': '#ababab'
      }
    : {
        '--tt-header-bg': '#fcfcfc',
        '--tt-header-color': 'inherit',
        '--tt-row-odd-bg': '#f5f5f5',
        '--tt-row-even-bg': 'inherit',
        '--tt-row-color': 'inherit',
        '--tt-hover-bg': 'rgba(1, 99, 225, 0.2)',
        '--tt-root-bg': '#ffffff',
        '--tt-sort-icon-color': 'inherit',
        '--tab-system-bar-bg-selected': '#ffffff',
        '--tab-system-bar-bg': '#e6e6e6',
        '--tab-system-bar-hover': '#d6d6d6',
        '--tab-system-bar-selected-border': '#c5c5c5',
        '--tab-system-bar-divider': '#cccccc',
        '--tab-system-bar-color': '#252525',
        '--tab-system-bar-color-inactive': '#626262'
      }
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v)
  // Monaco follows the theme
  applyMonacoTheme(dark ? 'vs-dark' : 'vs')
}

/** base64 -> UTF-8 string (best effort). */
export default function App(): React.JSX.Element {
  const state = useTrafficSelector((s) => ({ selectedId: s.selectedId, selectedIds: s.selectedIds, engine: s.engine, breakpoint: s.breakpoint, filterVersion: s.filterVersion, filterSearchError: s.filterSearchError }), shallowEqual)
  useSelectedDetail()
  const [rules, setRules] = useState<Rules>(EMPTY_RULES)
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS)
  useEffect(() => setEditorDefaults(settings.editorDefaults), [settings.editorDefaults])
  const [diffSelection, setDiffSelection] = useState<{ open: boolean; selectedId: string }>({ open: false, selectedId: '' })
  useEffect(() => {
    const listener = (e: Event): void => setDiffSelection((e as CustomEvent).detail)
    window.addEventListener('diff-selection', listener)
    return () => window.removeEventListener('diff-selection', listener)
  }, [])
  const [rulesTarget, setRulesTarget] = useState<RulesTarget>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [composeOpen, setComposeOpen] = useState(false)
  const [scriptingOpen, setScriptingOpen] = useState(false)
  const [breakpointsOpen, setBreakpointsOpen] = useState(false)
  const [accessOpen, setAccessOpen] = useState(false)
  const [accessPrompts, setAccessPrompts] = useState<{ id: number; ip: string }[]>([])
  const [tlsKeylogOpen, setTlsKeylogOpen] = useState(false)
  const [previewerOpen, setPreviewerOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [certOpen, setCertOpen] = useState(false)
  const [certInitialTab, setCertInitialTab] = useState<'root' | 'custom' | 'client'>('root')
  const [sidebarWidth, setSidebarWidth] = useState(240)
  const [detailHeight, setDetailHeight] = useState(340)
  const [detailWidth, setDetailWidth] = useState(420)
  const [rightOpen, setRightOpen] = useState(true)
  const [bottomOpen, setBottomOpen] = useState(false)
  const [splitOpen, setSplitOpen] = useState(false)
  const [splitDomain, setSplitDomain] = useState<string | undefined>()
  const [layoutReady, setLayoutReady] = useState(false)
  const [updatesAvailable, setUpdatesAvailable] = useState(false)
  const [filterRowOpen, setFilterRowOpen] = useState(false)
  const [composeInitial, setComposeInitial] = useState<ComposeInitial | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [certInfo, setCertInfo] = useState<CertificateInfo | null>(null)
  const [customCerts, setCustomCerts] = useState<CustomCertificatesState | null>(null)
  // workspace tabs (upstream: a single traffic tab by default -> tab bar hidden)
  const [tabs, setTabs] = useState<WorkspaceTab[]>([{ id: 't1', title: translate("Session 1"), kind: 'traffic' }])
  const [activeTabId, setActiveTabId] = useState('t1')
  const [activeOverview, setActiveOverview] = useState(false)
  const [composeDrafts, setComposeDrafts] = useState<{ id: string; initial: ComposeInitial | null }[]>([])
  useEffect(() => {
    if (!composeOpen) return
    const id = 'compose-' + crypto.randomUUID()
    setComposeDrafts(prev => [...prev, { id, initial: composeInitial }])
    setTabs(prev => [...prev, { id, title: translate('Compose'), kind: 'compose' }])
    setActiveTabId(id)
    setActiveOverview(false)
    setComposeOpen(false)
    setComposeInitial(null)
  }, [composeOpen, composeInitial])
  useEffect(() => {
    setComposeDrafts(prev => prev.filter(draft => tabs.some(tab => tab.id === draft.id)))
  }, [tabs])
  // dialogs (CB.* parity)
  const [socksOpen, setSocksOpen] = useState(false)
  const [advanceOpen, setAdvanceOpen] = useState(false)
  const [commentFlow, setCommentFlow] = useState<{ ids: string[]; initial: string; target: string } | null>(null)
  const [certGuideTab, setCertGuideTab] = useState<CertificateGuideTab | null>(null)
  const [manualSetupOpen, setManualSetupOpen] = useState(false)
  const [resetCertBusy, setResetCertBusy] = useState(false)
  const [resetCertOpen, setResetCertOpen] = useState(false)
  const [exportKeyOpen, setExportKeyOpen] = useState(false)

  const selectedIdRef = useRef<string | null>(null)
  selectedIdRef.current = state.selectedId
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const rulesRef = useRef(rules)
  rulesRef.current = rules
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeTabRef = useRef(activeTabId)
  activeTabRef.current = activeTabId
  const paletteRef = useRef(paletteOpen)
  paletteRef.current = paletteOpen
  const lastFilterSave = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lanIP = useRef<string>('')
  /** autosave/save reentrancy guard (overlapping runs duplicated IPC transfers) */
  const sessionBusy = useRef(false)
  useSessionAutosave(sessionBusy)
  const { doSaveSession, doOpenSession, importSessionPath, doDiffClipboard, doImportHar, exportNode } = useMemo(() => createSessionCommands(sessionBusy), [sessionBusy])
  useEffect(() => {
    const over = (event: DragEvent): void => { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); event.stopPropagation() } }
    const drop = (event: DragEvent): void => {
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (!files.length) return
      event.preventDefault(); event.stopPropagation()
      if (sessionBusy.current) { toast.show({title:translate("A session operation is already running")}); return }
      sessionBusy.current = true
      void (async () => { try {
        for (const file of files) {
          const path = api.filePath(file)
          if (!/\.(json|har|chlz|proxymanlog|proxymanlogv2|proxymansessionv2)$/i.test(path)) continue
          try { await importSessionPath(path) } catch (error) { toast.show({ title: translate("Import failed"), description: `${file.name}: ${(error as Error).message}`, variant: 'destructive' }) }
        }
      } finally { sessionBusy.current = false } })()
    }
    document.addEventListener('dragover', over); document.addEventListener('drop', drop)
    return () => { document.removeEventListener('dragover', over); document.removeEventListener('drop', drop) }
  }, [importSessionPath])
  const openTrafficDetail = useCallback(() => {
    if (!rightOpen && !bottomOpen) setRightOpen(true)
    setActiveOverview(false)
  }, [rightOpen, bottomOpen])
  const [stats, setStats] = useState({ totalBytes: 0, speedText: '↑ 0 B/s ↓ 0 B/s' })
  const [memoryMB, setMemoryMB] = useState<number>()
  useEffect(() => {
    if (settings.showResourceUsage === false) return
    let alive = true
    const sample = (): void => { void api.resourceUsage().then((r) => { if (alive) setMemoryMB(r.memoryMB) }).catch(() => undefined) }
    sample()
    const timer = setInterval(sample, 5000)
    return () => { alive = false; clearInterval(timer) }
  }, [settings.showResourceUsage])
  const lastCounts = useRef({ req: 0, resp: 0, at: Date.now() })

  // per-second traffic stats (Σ + speed), old status-bar behavior
  useEffect(() => {
    const timer = setInterval(() => {
      let req = 0
      let resp = 0
      for (const r of trafficStore.state.rows) {
        req += r.request.bodySize ?? 0
        resp += r.response?.bodySize ?? 0
      }
      const now = Date.now()
      const dt = (now - lastCounts.current.at) / 1000
      const up = dt > 0 ? Math.max(0, Math.round((req - lastCounts.current.req) / dt)) : 0
      const down = dt > 0 ? Math.max(0, Math.round((resp - lastCounts.current.resp) / dt)) : 0
      lastCounts.current = { req, resp, at: now }
      const speedText = `↑ ${formatBps(up)} ↓ ${formatBps(down)}`
      setStats((prev) => prev.totalBytes === req + resp && prev.speedText === speedText ? prev : { totalBytes: req + resp, speedText })
    }, 1000)
    return () => clearInterval(timer)
  }, [])

  function formatBps(bps: number): string {
    if (bps < 1024) return `${bps} B/s`
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`
    return `${(bps / 1024 / 1024).toFixed(1)} MB/s`
  }

  // wire engine events
  useEffect(() => {
    const offs = [
      api.on('state:rules', value => { rulesRef.current = value as Rules; setRules(rulesRef.current) }),
      api.on('state:settings', value => {
        const next = value as AppSettings
        settingsRef.current = next
        setSettings(next)
        applyTheme(next.theme)
        setLanguage(languageFromSettings(next))
        trafficStore.setFilter({ showConnectTunnels: next.showConnectTunnels })
        trafficStore.setAutoSelect(next.autoSelectLatest)
      }),
      api.on('engine:cleanup', value => { const count = (value as { count: number }).count; if (count) toast.show({ title: translate("Memory cleanup"), description: translate('{count} completed requests were removed to keep the interface running.', {count}) }) }),
      api.on('engine:status', (status) => trafficStore.setEngine(status as never)),
      api.on('engine:rows', (rows) => trafficStore.applyRows(rows as never)),
      api.on('engine:clients', (clients) => trafficStore.setClients(clients as import('./api').ClientEntry[])),
      api.on('engine:removed', (ids) => trafficStore.removeRows(ids as string[])),
      api.on('engine:reset', () => trafficStore.reset(true)),
      api.on('engine:breakpoint', (p) => trafficStore.addBreakpoint(p as never)),
      api.on('engine:log', (log) => console.log('[engine]', log)),
      api.on('engine:accessControlPrompt', (p) => {
        const prompt = p as { id: number; ip: string }
        setAccessPrompts((cur) => [...cur, prompt])
      })
    ]
    return () => offs.forEach((off) => off())
  }, [])

  // initial app info + persisted state + clients + autosave
  useEffect(() => {
    void api.appInfo().then(() => undefined)
    void api.clientsList().then((clients) => trafficStore.setClients(clients))
    void api.certInfo().then((info) => setCertInfo(info as CertificateInfo)).catch(() => setCertInfo(null))
    void api.certCustomState().then((s) => setCustomCerts(s as CustomCertificatesState | null)).catch(() => setCustomCerts(null))
    void api.networkInterfaces().then((ips) => {
      lanIP.current = ips[0] ?? ''
    })
    void api.stateLoad().then(async ({ settings: savedSettings, rules: savedRules, autosave }) => {
      const panel = savedSettings?.panels ? normalizePanels(savedSettings.panels) : undefined
      if (panel) { setSidebarWidth(panel.left ? panel.sidebarWidth : 0); setBottomOpen(panel.bottom); setRightOpen(!panel.bottom && panel.right); setDetailHeight(panel.detailHeight); setDetailWidth(panel.detailWidth); setSplitOpen(panel.split) }
      setLayoutReady(true)
      const initialRules = createDefaultRules(savedRules)
      setRules(initialRules)
      if (savedSettings) {
          const next = { ...settingsRef.current, ...savedSettings }
          applyTheme(next.theme)
          setLanguage(languageFromSettings(next))
          trafficStore.setFilter({ showConnectTunnels: next.showConnectTunnels })
          trafficStore.setAutoSelect(next.autoSelectLatest)
          if (next.lastFilterText) trafficStore.setFilter({ text: next.lastFilterText })
          setSettings(next)
      } else {
        setLanguage(languageFromSettings(undefined))
      }
      // restore the previous session's rows when starting clean
      if (autosave?.transactions?.length && trafficStore.state.rows.length === 0) {
        trafficStore.loadTransactions(autosave.transactions, false)
      }
      // first-run certificate hint
      try {
        if (!localStorage.getItem('opx-cert-prompt-shown')) {
          localStorage.setItem('opx-cert-prompt-shown', '1')
          void api.certInfo().then((info) => {
            const ci = info as CertificateInfo
            setCertInfo(ci)
            if (!ci.installed) setCertOpen(true)
          })
        }
      } catch {
        /* localStorage unavailable */
      }
      // Restore preferences and rules before starting the listener, then apply
      // the launch recording state after the engine acknowledges startup.
      const s = { ...DEFAULT_SETTINGS, ...savedSettings }
      await api.engineSetSettings(s)
      void api.reportDiagnostic('analytics').catch(() => undefined)
      await api.engineSetRules(initialRules)
      const startup = await api.engineStart({ host: s.listenHost, port: s.listenPort, overrideSystemProxy: s.autoOverrideSystemProxy })
      if (!startup.ok) toast.show({ title: translate("Proxy could not start"), description: translate("Check the listen address and port in Settings."), variant: 'destructive' })
      await api.engineRecording(s.autoStartRecording === true)
      if (s.showUpdateNotification && s.updateManifestUrl) void api.checkUpdates().then(result => { setUpdatesAvailable(result.status === 'available'); if(result.status === 'available') toast.show({title:translate("New Updates"),description:result.version}) }).catch(() => undefined)
    })
    // system theme follows the OS when theme === 'system'
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onSystem = (): void => {
      if (settingsRef.current.theme === 'system') applyTheme('system')
    }
    mq.addEventListener?.('change', onSystem)
    return () => mq.removeEventListener?.('change', onSystem)
  }, [])

  // rules-open-target events (Settings/Sidebar open a rule window pre-scoped)
  useEffect(() => {
    const onRulesOpenTarget = (e: Event): void => {
      setRulesTarget((e as CustomEvent<RulesTarget>).detail)
    }
    window.addEventListener('rules-open-target', onRulesOpenTarget)
    return () => {
      window.removeEventListener('rules-open-target', onRulesOpenTarget)
    }
  })

  useEffect(() => {
    const addRule = (event: Event): void => { const p = (event as CustomEvent<import('../../shared/protocol').PendingBreakpoint>).detail; updateRules({ breakpoints: [...rules.breakpoints, { id: crypto.randomUUID(), enabled: true, name: p.method + ' ' + p.url, url: p.url, method: p.method, scope: p.direction }] }); setRulesTarget('breakpoint') }
    window.addEventListener('breakpoint-add-rule', addRule)
    return () => window.removeEventListener('breakpoint-add-rule', addRule)
  }, [rules])

  // ------- global events: SSL domain switch, rule tools, node export, overview tab
  useEffect(() => {
    const onEnableSslDomain = (e: Event): void => {
      const host = (e as CustomEvent<string>).detail
      if (!host) return
      const rule: SSLProxyRule = { host, enabled: true }
      enableSSLProxying(rule)
    }
    const onDisableSslDomain = (e: Event): void => {
      const host = (e as CustomEvent<string>).detail
      if (!host) return
      updateRules({
        sslProxying: rulesRef.current.sslProxying.map((r) => (r.host === host && r.enabled ? { ...r, enabled: false } : r))
      })
    }
    const onOpenRuleTool = (e: Event): void => {
      const tool = String((e as CustomEvent<string>).detail)
      const map: Record<string, RulesTarget | 'scripting'> = {
        breakpoint: 'breakpoint',
        'map-local': 'mapLocal',
        'map-remote': 'mapRemote',
        'block-list': 'blockList',
        'allow-list': 'allowList',
        'network-conditions': 'networkConditions',
        scripting: 'scripting'
      }
      const target = map[tool]
      if (target === 'scripting') setScriptingOpen(true)
      else if (target) setRulesTarget(target)
    }
    const onExportNode = (e: Event): void => {
      const { nodeId, format } = (e as CustomEvent<{ nodeId: string; format: 'proxyman-log' | 'har' | 'csv' }>).detail
      void exportNode(nodeId, format)
    }
    const onOpenDomainTab = (e: Event): void => {
      const host = (e as CustomEvent<string>).detail
      if (!host) return
      const id = 'd' + Date.now()
      setTabs((prev) => [...prev, { id, title: host, kind: 'domain' }])
      setActiveTabId(id)
      trafficStore.setFilter({ app: null, domain: host, favoritesOnly: 'all' })
    }
    const onShowOverview = (): void => {
      setActiveOverview(true)
    }
    const onOpenCommentFlow = (e: Event): void => {
      const d = (e as CustomEvent<{ ids: string[]; initial: string; target: string }>).detail
      if (!d?.ids?.length) return
      setCommentFlow({ ids: d.ids, initial: d.initial ?? '', target: d.target ?? '' })
    }
    window.addEventListener('enable-ssl-domain', onEnableSslDomain)
    window.addEventListener('disable-ssl-domain', onDisableSslDomain)
    window.addEventListener('open-rule-tool', onOpenRuleTool)
    window.addEventListener('export-node', onExportNode)
    window.addEventListener('open-domain-tab', onOpenDomainTab)
    const onShowTraffic = (): void => setActiveOverview(false)
    window.addEventListener('show-traffic', onShowTraffic)
    window.addEventListener('show-overview', onShowOverview)
    window.addEventListener('open-comment-flow', onOpenCommentFlow)
    return () => {
      window.removeEventListener('enable-ssl-domain', onEnableSslDomain)
      window.removeEventListener('disable-ssl-domain', onDisableSslDomain)
      window.removeEventListener('open-rule-tool', onOpenRuleTool)
      window.removeEventListener('export-node', onExportNode)
      window.removeEventListener('open-domain-tab', onOpenDomainTab)
      window.removeEventListener('show-traffic', onShowTraffic)
      window.removeEventListener('show-overview', onShowOverview)
      window.removeEventListener('open-comment-flow', onOpenCommentFlow)
    }
  })

  // ------- central shortcut registry (35 upstream entries)
  useEffect(() => {
    const focusInputEnd = (el: HTMLInputElement | null): void => {
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange?.(end, end)
    }
    return installShortcuts(
      {
        // workspace tabs
        newTab: () => newTrafficTab(),
        closeTab: () => closeTab(activeTabRef.current),
        selectNextTab: () => stepTab(1),
        selectPrevTab: () => stepTab(-1),
        selectTabIndex: (i) => {
          const t = tabsRef.current[i]
          if (t) selectTab(t.id)
        },
        selectLastTab: () => {
          const t = tabsRef.current[tabsRef.current.length - 1]
          if (t) selectTab(t.id)
        },
        // dialogs
        openSettings: () => setSettingsOpen(true),
        openFile: () => void doOpenSession(),
        openSslProxyingList: () => setRulesTarget('sslProxyingList'),
        openCompose: () => {
          setComposeInitial(null)
          setComposeOpen(true)
        },
        openMapLocal: () => setRulesTarget('mapLocal'),
        openMapRemote: () => setRulesTarget('mapRemote'),
        openBreakpointRules: () => setRulesTarget('breakpoint'),
        openBreakpointsList: () => openBreakpointTab(),
        openBlockList: () => setRulesTarget('blockList'),
        openAllowList: () => setRulesTarget('allowList'),
        openNetworkConditions: () => setRulesTarget('networkConditions'),
        openScriptingList: () => setScriptingOpen(true),
        openDiff: () => window.dispatchEvent(new CustomEvent('open-diff')),
        // toggles
        toggleOverrideProxy: () => void (trafficStore.state.engine.systemProxyOverridden ? api.restoreSystemProxy() : api.overrideSystemProxy()),
        toggleNoCaching: () => toggleNoCaching(),
        toggleExternalProxy: () => updateRules({ externalProxy: { ...rulesRef.current.externalProxy, enabled: !rulesRef.current.externalProxy.enabled } }),
        // focus behaviors
        showFilter: () => {
          setFilterRowOpen(true)
          setTimeout(() => document.querySelector<HTMLInputElement>('.statusbar-filter-input')?.focus(), 0)
        },
        focusTreeFilter: () => document.getElementById('tree-filter-input')?.focus(),
        focusComposeUrl: () => {
          const el = (document.querySelector<HTMLInputElement>('.compose-url-input') ?? document.querySelector<HTMLInputElement>('.compose-url')) as HTMLInputElement | null
          focusInputEnd(el)
        },
        focusCommandPaletteSearch: () =>
          setTimeout(() => document.querySelector<HTMLInputElement>('#commandPaletteSearchInput, .palette-input')?.focus(), 0),
        openCommandPalette: () => setPaletteOpen(true),
        toggleFullScreen: () => void api.windowToggleFullScreen(),
        // selection actions
        diffAddPool: () => {
          for (const id of trafficStore.state.selectedIds) window.dispatchEvent(new CustomEvent('add-to-diff-pool', { detail: id }))
        },
        setHighlight: (colorIndex) => {
          for (const id of trafficStore.state.selectedIds) void api.setHighlight(id, colorIndex)
        },
        toggleStrikethrough: () => {
          for (const id of trafficStore.state.selectedIds) {
            const row = trafficStore.state.rows.find((r) => r.id === id)
            void api.setStrike(id, !row?.strike)
          }
        },
        resetHighlight: () => {
          for (const id of trafficStore.state.selectedIds) void api.setHighlight(id, undefined)
        },
        closeTopOverlay: () => closeTopOverlay(),
        beautifyScripting: () => window.dispatchEvent(new CustomEvent('scripting-beautify'))
      },
      {
        isCommandPaletteOpen: () => paletteRef.current,
        isScriptingEditorOpen: () => scriptingOpen
      }
    )
    // Deliberately narrow deps: selection/rows are read through the store
    // inside the callbacks — depending on them re-registered every shortcut
    // on each traffic flush.
  }, [rules, settings, tabs, activeTabId, paletteOpen, scriptingOpen])

  // ------- workspace tab helpers
  const selectTab = useCallback(
    (id: string): void => {
      const prev = tabsRef.current.find((t) => t.id === activeTabRef.current)
      const next = tabsRef.current.find((t) => t.id === id)
      if (prev?.kind === 'domain') trafficStore.setFilter({ domain: null })
      setActiveTabId(id)
      setActiveOverview(false)
      if (next?.kind === 'domain') trafficStore.setFilter({ app: null, domain: next.title, favoritesOnly: 'all' })
    },
    []
  )

  const openBreakpointTab = (): void => {
    const existing = tabsRef.current.find(tab => tab.kind === 'breakpoints')
    const id = existing?.id ?? 'breakpoints'
    if (!existing) setTabs(prev => [...prev, { id, title: translate("Breakpoints"), kind: 'breakpoints' }])
    setActiveTabId(id); setActiveOverview(false)
  }

  const newTrafficTab = useCallback((): void => {
    const n = tabsRef.current.filter((t) => t.kind === 'traffic' || t.kind === 'domain').length + 1
    const id = 't' + Date.now()
    setTabs((prev) => [...prev, { id, title: `Session ${n}`, kind: 'traffic' }])
    setActiveTabId(id)
  }, [])

  const closeTab = useCallback(
    (id: string): void => {
      if (tabsRef.current.length <= 1) return
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === id)
        if (idx < 0) return prev
        const next = prev.filter((t) => t.id !== id)
        if (id === activeTabRef.current) {
          const neighbour = next[idx] ?? next[idx - 1] ?? next[0]
          if (neighbour) setTimeout(() => selectTab(neighbour.id), 0)
        }
        return next
      })
    },
    [selectTab]
  )

  const stepTab = useCallback(
    (dir: 1 | -1): void => {
      const list = tabsRef.current
      const idx = list.findIndex((t) => t.id === activeTabRef.current)
      const next = list[(idx + dir + list.length) % list.length]
      if (next) selectTab(next.id)
    },
    [selectTab]
  )

  // ------- Esc stack for windows not hosted in ModalDialog
  const escClosers = useRef<Array<() => void>>([])
  const closeTopOverlay = useCallback((): void => {
    // menus / context menus / modal dialogs consume Esc themselves
    if (document.querySelector('.ctx-menu, .modal-backdrop, .menu-panel')) return
    if (paletteRef.current) {
      setPaletteOpen(false)
      return
    }
    setFilterRowOpen(false)
    const top = escClosers.current.pop()
    top?.()
  }, [])

  const updateRules = useCallback(
    (patch: Partial<Rules>): void => {
      const next = { ...rulesRef.current, ...patch }
      rulesRef.current = next
      setRules(next)
      void api.engineSetRules(next)
    },
    []
  )

  function toggleNoCaching(): void { const current = rulesRef.current; const enabled = current.toolToggles?.noCaching !== false && current.noCache.some(rule => rule.enabled); updateRules({ toolToggles: { ...current.toolToggles, noCaching: !enabled }, noCache: !enabled && !current.noCache.some(rule => rule.enabled) ? [...current.noCache, { id: crypto.randomUUID(), enabled: true, url: '*' }] : current.noCache }) }

  const updateSettings = useCallback((patch: Partial<AppSettings>): void => {
    const next = { ...settingsRef.current, ...patch }
    settingsRef.current = next
    setSettings(next)
    void api.engineSetSettings(next)
    if (patch.theme !== undefined) applyTheme(patch.theme)
    if (patch.language !== undefined) setLanguage(languageFromSettings(next))
    if (patch.showConnectTunnels !== undefined) trafficStore.setFilter({showConnectTunnels:patch.showConnectTunnels})
    if (patch.autoSelectLatest !== undefined) trafficStore.setAutoSelect(patch.autoSelectLatest)
  }, [])

  useEffect(() => { const reset = (): void => { trafficStore.setFilter({text:'',domain:null,app:null,favoritesOnly:'all',tab:'all'}); updateSettings({ filterRules: [], lastFilterText: '' }) }; window.addEventListener('reset-traffic-filters', reset); return () => window.removeEventListener('reset-traffic-filters', reset) }, [])

  const checkUpdates = async (): Promise<void> => {
    try { const result = await api.checkUpdates(); setUpdatesAvailable(result.status === 'available'); toast.show({ title: result.status === 'available' ? 'New Updates' : result.status === 'current' ? 'You are up to date' : 'Update Settings', description: result.message ?? result.version, ...(result.url && /^https?:\/\//.test(result.url) ? { action: { label: translate("Download"), onClick: () => void api.shellOpenExternal(result.url!) } } : {}) }) }
    catch (error) { showError('Update check failed', String(error)) }
  }
  useEffect(() => {
    if (!layoutReady) return
    const timer = setTimeout(() => updateSettings({ panels: { left: sidebarWidth > 0, bottom: bottomOpen, right: rightOpen, sidebarWidth: sidebarWidth || settingsRef.current.panels?.sidebarWidth || 240, detailHeight, detailWidth, split: splitOpen } }), 350)
    return () => clearTimeout(timer)
  }, [layoutReady, sidebarWidth, bottomOpen, rightOpen, detailHeight, detailWidth, splitOpen])
  useEffect(() => { const open = (event: Event): void => { setSplitDomain((event as CustomEvent<string>).detail || undefined); setSplitOpen(true); setActiveOverview(false) }; window.addEventListener('open-split-view', open); return () => window.removeEventListener('open-split-view', open) }, [])

  const handleMenu = useCallback(
    async (action: string): Promise<void> => {
      switch (action) {
        case 'closeApp':
          api.appQuit()
          break
        case 'toggleFullScreen':
          api.windowToggleFullScreen()
          break
        case 'newTab':
          newTrafficTab()
          break
        case 'closeTab':
          closeTab(activeTabRef.current)
          break
        case 'selectNextTab':
          stepTab(1)
          break
        case 'selectPrevTab':
          stepTab(-1)
          break
        case 'closeOtherTabs':
          setTabs((prev) => prev.filter((tab) => tab.id === activeTabRef.current))
          break
        case 'diffLeft':
        case 'diffRight':
          if (!diffSelection.open || !diffSelection.selectedId) break
          window.dispatchEvent(new CustomEvent(action === 'diffLeft' ? 'diff-left' : 'diff-right'))
          break
        case 'certGenerate': {
          const result = await api.certGenerate()
          if (result.ok) {
            setCertInfo(await api.certInfo())
            setSettingsOpen(false)
            setCertOpen(true)
          } else if (result.message) toast.show({ title: translate("Certificate"), description: result.message, variant: 'destructive' })
          break
        }
        case 'toggleRecording':
          await toggleRecording()
          break
        case 'clearSession':
          await api.engineClear(settings.keepCommentsOnClear)
          trafficStore.reset(true)
          break
        case 'showFilter':
        case 'filter':
          setFilterRowOpen(true)
          document.querySelector<HTMLInputElement>('.statusbar-filter-input')?.focus()
          break
        case 'autoSelect':
          updateSettings({ autoSelectLatest: !trafficStore.autoSelect })
          break
        case 'toggleSidebar':
          setSidebarWidth((w) => (w === 0 ? 240 : 0))
          break
        case 'toggleSplit':
          setRightOpen((v) => { if (!v) setBottomOpen(false); return !v })
          break
        case 'settings':
          setSettingsOpen(true)
          break
        case 'sslProxyingList':
          setRulesTarget('sslProxyingList')
          break
        case 'mapLocal':
          setRulesTarget('mapLocal')
          break
        case 'mapRemote':
          setRulesTarget('mapRemote')
          break
        case 'blockList':
          setRulesTarget('blockList')
          break
        case 'allowList':
          setRulesTarget('allowList')
          break
        case 'noCaching':
          toggleNoCaching()
          break
        case 'breakpoint':
          setRulesTarget('breakpoint')
          break
        case 'networkConditions':
          setRulesTarget('networkConditions')
          break
        case 'dnsOverride':
          setRulesTarget('dnsOverride')
          break
        case 'reverseProxy':
          setRulesTarget('reverseProxy')
          break
        case 'externalProxySettings':
        case 'externalProxy':
          setRulesTarget('externalProxy')
          break
        case 'rewrite':
          setRulesTarget('rewrite')
          break
        case 'redirect':
          setRulesTarget('redirect')
          break
        case 'abort':
          setRulesTarget('abort')
          break
        case 'clientTLS':
          setRulesTarget('clientTLS')
          break
        case 'addCustomCertificates':
          setCertInitialTab('custom')
          setCertOpen(true)
          break
        case 'accessControl':
          setAccessOpen(true)
          break
        case 'customizeColumns':
          window.dispatchEvent(new CustomEvent('customize-columns'))
          break
        case 'customizePreviewerTab':
          setPreviewerOpen(true)
          break
        case 'compose':
          setComposeInitial(null)
          setComposeOpen(true)
          break
        case 'scripting':
          setScriptingOpen(true)
          break
        case 'diffView':
        case 'diff':
          window.dispatchEvent(new CustomEvent('open-diff'))
          break
        case 'diffClipboard':
          await doDiffClipboard()
          break
        case 'copyUrl': {
          const row = trafficStore.state.rows.find((r) => r.id === trafficStore.state.selectedId)
          if (row) {
            const r0 = row.request
            await navigator.clipboard.writeText(`${r0.scheme}://${r0.host}${r0.port ? ':' + r0.port : ''}${r0.path}`)
          }
          break
        }
        case 'exportCsv':
          window.dispatchEvent(new CustomEvent('export-csv'))
          break
        case 'certInstall':
          await doCertInstall()
          break
        case 'certReset':
        case 'certRemove':
          setResetCertOpen(true)
          break
        case 'certExport':
          setCertOpen(true)
          break
        case 'about':
          setAboutOpen(true)
          break
        case 'checkUpdate':
          await checkUpdates()
          break
        case 'overrideProxy':
          await (trafficStore.state.engine.systemProxyOverridden ? api.restoreSystemProxy() : api.overrideSystemProxy())
          break
        case 'restoreProxy':
          await api.restoreSystemProxy()
          break
        case 'saveSession':
          await doSaveSession()
          break
        case 'openSession':
        case 'openFile':
          await doOpenSession()
          break
        case 'exportHar':
          window.dispatchEvent(new CustomEvent('export-har'))
          break
        case 'importHar':
          await doImportHar()
          break
        case 'copyCurl':
          window.dispatchEvent(new CustomEvent('copy-curl', { detail: settings }))
          break
        case 'dnsFlush':
          await api.engineDnsFlush()
          break
        case 'socksProxySettings':
          setSocksOpen(true)
          break
        case 'advanceProxySettings':
          setAdvanceOpen(true)
          break
        case 'breakpoints':
          openBreakpointTab()
          break
        case 'palette':
        case 'commandPalette':
          setPaletteOpen(true)
          break
        case 'proxySettings':
          setSettingsOpen(true)
          break
        case 'tlsKeyLogging':
          setTlsKeylogOpen(true)
          break
        case 'rules':
          setRulesTarget('all')
          break
        case 'useExternalProxy':
          updateRules({ externalProxy: { ...rules.externalProxy, enabled: !rules.externalProxy.enabled } })
          break
        case 'scriptingToggle': {
          const toggles = rules.toolToggles ?? {}
          updateRules({ toolToggles: { ...toggles, scripting: toggles.scripting === false } })
          break
        }
        case 'scriptingBeautify':
          window.dispatchEvent(new CustomEvent('scripting-beautify'))
          break
        case 'scriptingSaveActivate':
          window.dispatchEvent(new CustomEvent('scripting-save-activate'))
          break
        case 'openDataDir': {
          const info = await api.appInfo()
          await api.shellShowItemInFolder(info.dataDir)
          break
        }
        // ------- Command Palette new ids (handoff_palette §1.2)
        case 'addComment': {
          const ids = trafficStore.state.selectedIds
          if (ids.length === 0) break
          const first = trafficStore.state.rows.find((r) => r.id === ids[0])
          setCommentFlow({ ids, initial: first?.comment ?? '', target: ids.length > 1 ? `${ids.length} selected Requests` : first ? `${first.request.method} ${first.request.host}` : '' })
          break
        }
        case 'repeat': {
          if (!navigator.onLine) { toast.show({ title: translate("You are offline"), description: translate("Connect to the internet before repeating this request.") }); break }
          const id = trafficStore.state.selectedId
          if (id) void api.engineRepeat({ id, times: 1 })
          break
        }
        case 'editAndRepeat':
          if (trafficStore.state.selectedId) window.dispatchEvent(new CustomEvent('edit-repeat', { detail: trafficStore.state.selectedId }))
          break
        case 'diffAddPool':
        case 'addToDiffPool':
          for (const id of trafficStore.state.selectedIds) window.dispatchEvent(new CustomEvent('add-to-diff-pool', { detail: id }))
          break
        case 'saveRequest':
        case 'exportRawRequestResponse':
          window.dispatchEvent(new CustomEvent('save-selected-request'))
          break
        case 'copyRequestBody':
        case 'copyResponseBody': {
          const id = trafficStore.state.selectedId
          if (!id) break
          const detail = (await getDetailForSave(id)) as Transaction | null
          const b64 = action === 'copyRequestBody' ? detail?.request?.body : detail?.response?.body
          await navigator.clipboard.writeText(b64 ? b64ToUtf8(b64) : '')
          break
        }
        case 'copyRequestHeaders':
        case 'copyResponseHeaders': {
          const row = trafficStore.state.rows.find((r) => r.id === trafficStore.state.selectedId)
          const headers = row ? (action === 'copyRequestHeaders' ? row.request?.headers : row.response?.headers) : undefined
          if (headers) await navigator.clipboard.writeText(headers.map((h) => `${h.name}: ${h.value}`).join('\n'))
          break
        }
        case 'toggleNoCaching':
        case 'toggleAllowList':
        case 'toggleBlockList':
        case 'toggleBreakpointTool':
        case 'toggleMapLocal':
        case 'toggleReverseProxy':
        case 'toggleSslProxyingListTool': {
          const key = action
            .replace('toggle', '')
            .replace(/^./, (c) => c.toLowerCase()) as keyof NonNullable<Rules['toolToggles']>
          const toggles = { ...(rules.toolToggles ?? {}) }
          toggles[key] = toggles[key] === false ? true : false
          updateRules({ toolToggles: toggles })
          break
        }
        case 'toggleSocksProxy':
          updateSettings({ socksEnabled: settings.socksEnabled !== true })
          break
        case 'manualSetup':
          setManualSetupOpen(true)
          break
        case 'copyDiagnostics':
          await doCopyDiagnostics()
          break
        case 'factoryReset':
          if (await confirmAction({ title: translate("Factory Reset"), message: 'Reset app settings, rules and the current session? A settings backup will be kept. Certificate files and imported script files will be preserved.', confirmLabel: translate("Reset") })) { await withProgress('Restoring default settings...', () => api.factoryReset()); localStorage.clear(); window.location.reload() }
          break
        case 'exportPrivateKey':
          setExportKeyOpen(true)
          break
        case 'certExportP12':
          await exportCert('p12')
          break
        case 'certExportPem':
          await exportCert('pem')
          break
        case 'certExportDer':
          await exportCert('der')
          break
        case 'certGuideIOS':
          setCertGuideTab('ios')
          break
        case 'certGuideAndroid':
          setCertGuideTab('android')
          break
        case 'certGuideAndroidEmulator':
          setCertGuideTab('androidEmulator')
          break
        case 'certGuideDevDocs':
          setCertGuideTab('dev')
          break
        default:
          break
      }
    },
    [settings, rules, updateRules, updateSettings, newTrafficTab, closeTab, stepTab, diffSelection]
  )

  const toggleRecording = async (): Promise<void> => {
    // Read the CURRENT value from the store: handleMenu is memoized without
    // engine deps, so a closure over render state sent stale toggles
    // (two clicks produced false,false and recording never resumed).
    const on = !trafficStore.state.engine.recording
    await api.engineRecording(on)
    trafficStore.setEngine({ ...trafficStore.state.engine, recording: on })
  }

  const doCertInstall = async (): Promise<void> => {
    const res = await withProgress('Installing Certificate...', () => api.certInstall())
    if(!res.ok) showError('Could Not Install Certificate', res.message, 'https://docs.proxyman.com/getting-started/install-certificate')
    toast.show({ title: res.ok ? 'Certificate installed' : 'Certificate install failed', description: res.message, variant: res.ok ? 'default' : 'destructive' })
    void api.certInfo().then((info) => setCertInfo(info as CertificateInfo))
  }

  const exportCert = async (fmt: 'pem' | 'p12' | 'der'): Promise<void> => {
    const res = await api.certExportFormat(fmt)
    if (!res.ok) toast.show({ title: translate("Export failed"), description: res.message, variant: 'destructive' })
  }

  const doCopyDiagnostics = async (): Promise<void> => {
    const [info, clients, cert] = await Promise.all([api.appInfo(), api.clientsList().catch(() => []), api.certInfo().catch(() => null)])
    const text = JSON.stringify({ app: info, cert: cert ? { installed: cert.installed, trusted: cert.trusted } : null, knownClients: (clients as unknown[]).length }, null, 2)
    await navigator.clipboard.writeText(text)
    toast.show({ title: translate("Client detection diagnostics copied"), description: translate("Paste the report into your support request. It includes scanner status and errors, without captured request or response content.") })
  }

  const startEngine = useCallback(
    async (override: boolean): Promise<void> => {
      const res = await api.engineStart({ port: settings.listenPort, host: settings.listenHost, overrideSystemProxy: override })
      if (!res.ok) { toast.show({ title: translate("Proxy could not start"), description: res.error, variant:'destructive' }); return }
      trafficStore.setEngine({ ...trafficStore.state.engine, listening: true, port: res.port ?? settings.listenPort, systemProxyOverridden: res.overridden })
      await api.engineSetRules(rules)
    },
    [rules, settings, state.engine]
  )

  const stopEngine = useCallback(async (): Promise<void> => {
    await api.engineStop()
    trafficStore.setEngine({ ...state.engine, listening: false, systemProxyOverridden: false })
  }, [state.engine])

  /** Quick SSL-proxying enable used by the detail pane placeholder. */
  const enableSSLProxying = useCallback(
    (rule: SSLProxyRule): void => {
      const existing = rules.sslProxying.findIndex((r) => r.host === rule.host)
      const next =
        existing >= 0
          ? rules.sslProxying.map((r, i) => (i === existing ? { ...r, enabled: rule.enabled } : r))
          : [...rules.sslProxying, rule]
      updateRules({ sslProxying: next })
    },
    [rules, updateRules]
  )

  // ------- MenuBar actions (9 top-level menus, handoff_shell §3.3)
  const menuActions: MenuActions = {
    isEnabled: (id) => id === 'diffLeft' || id === 'diffRight' ? diffSelection.open && !!diffSelection.selectedId : id === 'showFilter' ? !activeOverview && ['traffic', 'domain'].includes(tabs.find((tab) => tab.id === activeTabId)?.kind ?? '') : true,
    run: (id) => {
      void handleMenu(id)
    },
    runWith: (_id, arg) => selectTab(arg)
  }
  const menuCert: MenuBarCertInfo | null = certInfo ? { installed: certInfo.installed, trusted: certInfo.trusted } : null
  const menuTools: MenuBarToolStates = {
    noCaching: rules.toolToggles?.noCaching !== false && rules.noCache.some(rule => rule.enabled),
    externalProxy: rules.externalProxy.enabled
  }

  // title bar right-side widgets (live upstream: badge + tool toggles live here)
  // ------- BottomNavBar tool mapping (handoff_systembar §4.3)
  const openBottomTool = (t: BottomNavToolTarget): void => {
    switch (t) {
      case 'mapLocal':
      case 'mapRemote':
      case 'reverseProxy':
      case 'allowList':
      case 'blockList':
      case 'networkConditions':
      case 'noCaching':
        setRulesTarget(t as RulesTarget)
        break
      case 'scripting':
        setScriptingOpen(true)
        break
      case 'tlsKeyLog':
        setTlsKeylogOpen(true)
        break
      case 'externalProxy':
        setRulesTarget('externalProxy')
        break
      case 'customCertificates':
        setCertInitialTab('custom')
        setCertOpen(true)
        break
      case 'breakpoint':
        openBreakpointTab()
        break
      case 'socksProxySettings':
        setSocksOpen(true)
        break
    }
  }

  // Esc stack registration for windows not hosted in ModalDialog
  useEffect(() => {
    const closers: Array<() => void> = []
    if (breakpointsOpen) closers.push(() => setBreakpointsOpen(false))
    if (accessOpen) closers.push(() => setAccessOpen(false))
    if (tlsKeylogOpen) closers.push(() => setTlsKeylogOpen(false))
    if (previewerOpen) closers.push(() => setPreviewerOpen(false))
    escClosers.current = closers
  }, [breakpointsOpen, accessOpen, tlsKeylogOpen, previewerOpen])

  // Edit & Repeat: fetch the selected request and open Compose prefilled
  useEffect(() => {
    const onEditRepeat = (e: Event): void => {
      const id = (e as CustomEvent<string>).detail
      if (!id) return
      void getDetailForSave(id).then((detail) => {
        const t = detail as unknown as Transaction | null
        if (!t) return
        let bodyText = ''
        if (t.request.body) {
          try {
            bodyText = new TextDecoder().decode(Uint8Array.from(atob(t.request.body),c=>c.charCodeAt(0)))
          } catch {
            bodyText = ''
          }
        }
        setComposeInitial({
          method: t.request.method,
          url: `${t.request.scheme}://${t.request.host}${t.request.port ? ':' + t.request.port : ''}${t.request.path}`,
          headers: t.request.headers.map((h: { name: string; value: string }) => ({ name: h.name, value: h.value })),
          body: bodyText,
          bodyBase64:t.request.body
        })
        setComposeOpen(true)
      })
    }
    window.addEventListener('edit-repeat', onEditRepeat)
    return () => window.removeEventListener('edit-repeat', onEditRepeat)
  }, [])

  // Command Palette: run the picked command through the same menu path
  useEffect(() => {
    const onPaletteCommand = (e: Event): void => {
      void handleMenu(String((e as CustomEvent).detail))
    }
    window.addEventListener('palette-command', onPaletteCommand)
    return () => window.removeEventListener('palette-command', onPaletteCommand)
  }, [handleMenu])

  const activeTab = tabs.find((t) => t.id === activeTabId)
  const composeWorkspace = activeTab?.kind === 'compose'
  const showOverview = activeOverview && activeTab?.kind !== 'overview'
  const detailVisible = (rightOpen || bottomOpen) && !showOverview
  const detailInRight = rightOpen && !bottomOpen

  const refreshCert = (): void => {
    void api.certInfo().then((info) => setCertInfo(info as CertificateInfo))
    void api.certCustomState().then((s) => setCustomCerts(s as CustomCertificatesState | null))
  }

  return (
    <div className="app-root">
      <TitleBar
        actions={menuActions}
        certInfo={menuCert}
        toolStates={menuTools}
        systemProxyOverridden={state.engine.systemProxyOverridden}
        tabs={tabs}
        activeTabId={activeTabId}
        hasSelection={state.selectedIds.length > 0}
        scriptingEditorOpen={scriptingOpen}
      />
      <WorkspaceTabBar tabs={tabs} activeId={activeTabId} onSelect={selectTab} onClose={closeTab}
        onCloseMany={(ids, keepId) => { setTabs((prev) => prev.filter((tab) => !ids.includes(tab.id))); selectTab(keepId) }} onNew={newTrafficTab} />
      <LiveSystemBar
        engine={state.engine}
        paused={!state.engine.recording}
        h2Enabled={rules.h2Enabled === true}
        listenHost={settings.listenHost}
        listenPort={settings.listenPort}
        socksPort={state.engine.socksPort ?? settings.socksPort ?? 8889}
        certInstalled={certInfo ? certInfo.installed && certInfo.validNameEncoding !== false : undefined}
        updatesAvailable={updatesAvailable}
        onCommandPalette={() => setPaletteOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        leftOpen={sidebarWidth > 0} bottomOpen={bottomOpen} rightOpen={rightOpen}
        splitOpen={splitOpen} onToggleSplit={() => { setSplitOpen(value => !value); setActiveOverview(false) }}
        onToggleLeft={open => setSidebarWidth(open ? settings.panels?.sidebarWidth || 240 : 0)}
        onToggleBottom={open => { setBottomOpen(open); if (open) setRightOpen(false) }}
        onToggleRight={open => { setRightOpen(open); if (open) setBottomOpen(false) }}
        onToggleRecording={() => void toggleRecording()}
        onCompose={() => {
          setComposeInitial(null)
          setComposeOpen(true)
        }}
        onClear={() => {
          void api.engineClear(settings.keepCommentsOnClear)
          trafficStore.reset(true)
        }}
        onCheckUpdates={() => void checkUpdates()}
        onCertInstall={() => void doCertInstall()}
        onOpenProxySettings={() => setAdvanceOpen(true)}
      />
      {filterRowOpen && (
        <FilterRow
          searchError={state.filterSearchError}
          filter={trafficStore.filter.text}
          onFilterChange={(text) => {
            trafficStore.setFilter({ text })
            // remember the last filter expression (restored at startup)
            if (lastFilterSave.current) clearTimeout(lastFilterSave.current)
            lastFilterSave.current = setTimeout(() => {
              const s = settingsRef.current
              if ((s.lastFilterText ?? '') !== text) {
                const next = { ...s, lastFilterText: text }
                settingsRef.current = next
                setSettings(next)
                void api.engineSetSettings(next)
              }
            }, 600)
          }}
          settings={settings}
          onSettingsChange={updateSettings}
          onClose={() => setFilterRowOpen(false)}
        />
      )}
      {!composeWorkspace && <FilterTabs value={trafficStore.filter.tab} onChange={(tab: FilterTabId) => { setActiveOverview(false); trafficStore.setFilter({ tab }) }} />}
      <div className="main-flex" hidden={composeWorkspace}>
        {sidebarWidth > 0 && (
          <>
            <div className="sidebar-wrap" style={{ width: sidebarWidth }}>
              <TrafficSidebar overviewActive={showOverview} onShowTraffic={() => setActiveOverview(false)} sslHosts={rules.sslProxying.filter((r) => r.enabled).map((r) => r.host)} />
            </div>
            <div className="sidebar-resizer" onMouseDown={startSidebarDrag} />
          </>
        )}
        <div data-traffic-pane="left" className={'content-flex' + (detailVisible && detailInRight ? ' row' : '')}>
          {activeTab?.kind === 'breakpoints' ? <BreakpointsWindow inline onClose={() => closeTab(activeTabId)} /> : showOverview ? (
            <div className="table-pane">
              <LiveOverview live={state.engine.recording} paused={!state.engine.recording} />
            </div>
          ) : (
            <>
              <div
                className="table-pane"
                style={
                  detailVisible && !detailInRight ? { height: `calc(100% - ${detailHeight}px)` } : undefined
                }
              >
                <MemoTrafficTable
                  onOpenDetail={openTrafficDetail}
                  settings={settings}
                  onSettingsChange={updateSettings}
                />
              </div>
              {detailVisible && detailInRight && <div className="detail-resizer vertical" onMouseDown={startDetailWidthDrag} />}
              {detailVisible && detailInRight && (
                <div className="detail-pane right" style={{ width: detailWidth }}>
                  <LiveDetailPane
                    onClose={closeTrafficDetail}
                    userTabs={settings.userCustomTabs}
                    contentLayout={settings.contentLayout}
                  />
                </div>
              )}
              {detailVisible && !detailInRight && (
                <>
                  <div className="detail-resizer" onMouseDown={startDetailDrag} />
                  <div className="detail-pane" style={{ height: detailHeight }}>
                    <LiveDetailPane
                        onClose={() => {
                        trafficStore.select(null)
                      }}
                      userTabs={settings.userCustomTabs}
                      contentLayout={settings.contentLayout}
                    />
                  </div>
                </>
              )}
            </>
          )}
        </div>
        {splitOpen && <SplitTrafficPane settings={settings} onSettingsChange={updateSettings} domain={splitDomain} onClose={() => setSplitOpen(false)} />}
      </div>
      {composeDrafts.map(draft => (
        <div key={draft.id} className="compose-workspace" hidden={draft.id !== activeTabId}>
        <ComposeWindow inline active={draft.id === activeTabId}
          defaultTimeoutSeconds={settings.requestTimeoutSeconds}
          settings={settings}
          initial={draft.initial}
          onClose={() => closeTab(draft.id)}
        />
        </div>
      ))}
      <LiveBottomNav
        filterOpen={filterRowOpen}
        rules={rules}
        tlsKeyLogEnabled={settings.tlsKeyLogEnabled === true}
        socksPort={state.engine.socksPort ?? settings.socksPort ?? 8889}
        socksEnabled={!!state.engine.socksPort}
        customCertsCount={customCerts?.hostCerts?.length ?? 0}
        totalBytes={stats.totalBytes}
        speedText={stats.speedText}
        memoryMB={memoryMB}
        showResourceUsage={settings.showResourceUsage !== false}
        systemProxyOverridden={state.engine.systemProxyOverridden}
        onClear={() => {
          void api.engineClear(settings.keepCommentsOnClear)
          trafficStore.reset(true)
        }}
        onToggleFilter={() => setFilterRowOpen((v) => !v)}
        onToggleAutoSelect={() => updateSettings({ autoSelectLatest: !trafficStore.autoSelect })}
        onOpenTool={openBottomTool}
        onSocksEnabledChange={enabled => updateSettings({socksEnabled:enabled})}
        onOverrideProxy={() => {
          void (state.engine.systemProxyOverridden ? api.restoreSystemProxy() : api.overrideSystemProxy())
        }}
      />
      <BreakpointBar pending={state.breakpoint} />
      {breakpointsOpen && (
        <BreakpointsWindow
          onClose={() => {
            setBreakpointsOpen(false)
          }}
        />
      )}
      {rulesTarget && (
        <Suspense fallback={null}>
          <RulesWindow target={rulesTarget} rules={rules} onPatch={updateRules} onClose={() => setRulesTarget(null)} />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsWindow
            settings={settings}
            rules={rules}
            onChangeRules={updateRules}
            onOpenAdvanced={() => setAdvanceOpen(true)}
            onCertificateAction={(action) => { void handleMenu(action) }}
            onChange={updateSettings}
            onClose={() => setSettingsOpen(false)}
            onOpenRules={(target) => setRulesTarget(target as RulesTarget)}
            onOpenCert={() => setCertOpen(true)}
            onOpenAccessControl={() => setAccessOpen(true)}
          />
        </Suspense>
      )}
      {scriptingOpen && (
        <Suspense fallback={null}>
          <ScriptingWindow rules={rules} onPatch={updateRules} onClose={() => setScriptingOpen(false)} />
        </Suspense>
      )}
      <Suspense fallback={null}>
        <DiffWindow />
      </Suspense>
      {certOpen && (
        <CertificateWindow settings={settings} onChangeSettings={updateSettings} onClose={() => { setCertOpen(false); refreshCert() }} clientTLS={rules.clientTLSIdentities} onChangeClientTLS={(clientTLSIdentities) => updateRules({ clientTLSIdentities })} initialTab={certInitialTab} />
      )}
      {accessOpen && (
        <AccessControlWindow
          config={rules.accessControl}
          onPatch={(conf) => updateRules({ accessControl: conf })}
          onClose={() => setAccessOpen(false)}
        />
      )}
      {accessPrompts.map((p) => (
        <AccessControlPromptModal key={p.id} id={p.id} ip={p.ip} onDone={() => setAccessPrompts((cur) => cur.filter((x) => x.id !== p.id))} />
      ))}
      {tlsKeylogOpen && <TlsKeyLogWindow settings={settings} onChange={updateSettings} onClose={() => setTlsKeylogOpen(false)} />}
      {previewerOpen && (
        <CustomizePreviewerWindow
          tabs={settings.userCustomTabs ?? []}
          onAdd={(def) => updateSettings({ userCustomTabs: [...(settings.userCustomTabs ?? []), { ...def, id: 'ut-' + Math.random().toString(36).slice(2, 10) }] })}
          onUpdate={(def) => updateSettings({ userCustomTabs: (settings.userCustomTabs ?? []).map((t) => (t.id === def.id ? def : t)) })}
          onDelete={(id) => updateSettings({ userCustomTabs: (settings.userCustomTabs ?? []).filter((t) => t.id !== id) })}
          onClose={() => setPreviewerOpen(false)}
        />
      )}
      {aboutOpen && <AboutDialog version={'0.1.0'} updateManifestUrl={settings.updateManifestUrl || undefined} onClose={() => setAboutOpen(false)} />}
      <Suspense fallback={null}>
        <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      </Suspense>

      {/* CB.* parity dialogs */}
      {socksOpen && (
        <SocksProxySettingsDialog
          enabled={settings.socksEnabled === true}
          port={settings.socksPort ?? 8889}
          autoSelect={settings.socksAutoSelectPort === true}
          onSave={(enabled, port, auto) => updateSettings({ socksEnabled: enabled, socksPort: port, socksAutoSelectPort: auto })}
          onClose={() => setSocksOpen(false)}
        />
      )}
      {advanceOpen && (
        <AdvanceProxySettingsDialog
          settings={settings} onChangeSettings={updateSettings}
          httpPort={settings.listenPort}
          socksPort={settings.socksPort ?? 8889}
          useHttp2={rules.h2Enabled === true}
          onPatch={(patch) => {
            const s: Partial<AppSettings> = {}
            if (patch.httpPort !== undefined) s.listenPort = patch.httpPort
            if (patch.socksPort !== undefined) s.socksPort = patch.socksPort
            if (Object.keys(s).length) updateSettings(s)
            if (patch.useHttp2 !== undefined) updateRules({ h2Enabled: patch.useHttp2 })
            setAdvanceOpen(false)
          }}
          onOpenSocksSettings={() => setSocksOpen(true)}
          onOpenExternalProxySettings={() => setRulesTarget('externalProxy')}
          onClose={() => setAdvanceOpen(false)}
        />
      )}
      {commentFlow && (
        <CommentFlowDialog
          initialComment={commentFlow.initial}
          target={commentFlow.target}
          onSave={(text) => {
            for (const id of commentFlow.ids) void api.addComment(id, text || undefined)
            setCommentFlow(null)
          }}
          onDeleteComment={
            commentFlow.initial
              ? () => {
                  for (const id of commentFlow.ids) void api.addComment(id, undefined)
                  setCommentFlow(null)
                }
              : undefined
          }
          onClose={() => setCommentFlow(null)}
        />
      )}
      {certGuideTab && (
        <CertificateGuideDialog
          tab={certGuideTab}
          onTabChange={(t) => setCertGuideTab(t)}
          host={lanIP.current || '192.168.1.10'}
          port={settings.listenPort}
          onExportPem={() => void exportCert('pem')}
          onClose={() => setCertGuideTab(null)}
        />
      )}
      {manualSetupOpen && (
        <ManualSetupDialog
          proxyHost={settings.listenHost}
          proxyPort={settings.listenPort}
          onExportPem={() => void exportCert('pem')}
          onClose={() => setManualSetupOpen(false)}
        />
      )}
      {resetCertOpen && (
        <ResetCertificateConfirmDialog
          busy={resetCertBusy}
          onConfirm={() => {
            setResetCertBusy(true)
            void api.certRemove().then((res) => {
              toast.show({ title: res.ok ? 'Certificate reset' : 'Reset failed', description: res.message, variant: res.ok ? 'default' : 'destructive' })
              refreshCert()
            }).catch(error => toast.show({title:translate("Reset failed"),description:String(error),variant:'destructive'})).finally(() => { setResetCertBusy(false); setResetCertOpen(false) })
          }}
          onClose={() => setResetCertOpen(false)}
        />
      )}
      {exportKeyOpen && (
        <ExportPrivateKeyPasswordDialog
          onExport={(password) => {
            void navigator.clipboard.writeText(password)
            void exportCert('p12')
            return undefined
          }}
          onClose={() => setExportKeyOpen(false)}
        />
      )}

      <P2Dialogs />
      <ToastViewport />
    </div>
  )

  function startSidebarDrag(e: React.MouseEvent): void {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidth
    const move = (ev: MouseEvent): void => {
      setSidebarWidth(Math.min(420, Math.max(0, startW + ev.clientX - startX)))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  function startDetailDrag(e: React.MouseEvent): void {
    e.preventDefault()
    const startY = e.clientY
    const startH = detailHeight
    const move = (ev: MouseEvent): void => {
      setDetailHeight(Math.min(window.innerHeight - 220, Math.max(120, startH - (ev.clientY - startY))))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  function startDetailWidthDrag(e: React.MouseEvent): void {
    e.preventDefault()
    const startX = e.clientX
    const startW = detailWidth
    const move = (ev: MouseEvent): void => {
      setDetailWidth(Math.min(Math.max(280, startW - (ev.clientX - startX)), window.innerWidth - 420))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
}
