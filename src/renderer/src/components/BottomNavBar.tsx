import { useState } from 'react'
import { api } from '../api'
/* =====================================================================
   BottomNavBar — Proxyman v26.3.0 bottom navigation bar (spec §4.4,
   gap G24 / G42 / G43). h-10 (40px) sticky-bottom bar on the
   surface-1000 token with a top border.

   Left   : Clear (disabled without traffic) / Filter (w-50, solid when
            the filter row is open) / Auto Select (w-90, highlighted).
   Center : `{selected}/{total} rows selected` or `0 row selected`.
   Right  : the 14 always-visible tool buttons in upstream order;
            a tool lights up while it has enabled rules/toggles and
            carries a small count badge (buttonNumber).

   Pure props component — no store imports. `rules` comes straight
   from @shared/protocol.
   ===================================================================== */
import type { Rules } from '@shared/protocol'
import { useT } from '../utils/i18n'
import { toast } from './Toast'
import {
  IconAllowList,
  IconBlockList,
  IconBreakpoint,
  IconCustomCertificates,
  IconExternalProxy,
  IconGlobeChecked,
  IconMapLocal,
  IconMapRemote,
  IconNetworkConditions,
  IconNoCaching,
  IconReverseProxy,
  IconScripting,
  IconSocksProxy,
  IconTLSKeyLog
} from './icons'
import './BottomNavBar.css'

export type BottomNavToolTarget =
  | 'mapLocal'
  | 'mapRemote'
  | 'reverseProxy'
  | 'allowList'
  | 'blockList'
  | 'networkConditions'
  | 'scripting'
  | 'tlsKeyLog'
  | 'externalProxy'
  | 'customCertificates'
  | 'breakpoint'
  | 'noCaching'
  | 'socksProxySettings'

export interface BottomNavBarProps {
  /* ---- traffic stats ---- */
  /** Total rows in the session; 0 disables Clear (spec G43). */
  totalRows?: number
  /** Currently visible (filtered) row count -> the `{total}` in the center label. */
  visibleCount?: number
  /** Multi-selection size (store selectedIds.length). */
  selectedCount?: number
  /** Follow-the-latest-request toggle. */
  autoSelect?: boolean

  /* ---- UI state ---- */
  /** Filter input row visibility; Filter button renders solid while open. */
  filterOpen?: boolean

  /* ---- tool state ---- */
  /** Rules store (mapLocal/mapRemote/latency/... counts). */
  rules: Rules
  /** settings.tlsKeyLogEnabled. */
  tlsKeyLogEnabled?: boolean
  /** Inbound SOCKS5 listener on. */
  socksPort?: number
  socksEnabled?: boolean
  /** Imported per-host certificates count (certCustomState().hostCerts.length). */
  customCertsCount?: number
  /** Windows system proxy currently overridden by the engine. */
  systemProxyOverridden?: boolean

  /* ---- live stats (right side, upstream shows Σ size + per-second speed) ---- */
  /** Sum of request+response body bytes across the session. */
  totalBytes?: number
  /** Pre-formatted speed text, e.g. `↑ 12 KB/s ↓ 3 MB/s` (sampled in App). */
  speedText?: string
  memoryMB?: number
  showResourceUsage?: boolean

  /* ---- callbacks ---- */
  onClear(): void
  /** Toggle the filter input row. */
  onToggleFilter(): void
  onToggleAutoSelect(): void
  /** Open a tool window/dialog (App maps targets to its windows). */
  onOpenTool(target: BottomNavToolTarget): void
  /** Toggle the Windows system proxy override (engine takes over / restores). */
  onSocksEnabledChange?(enabled: boolean): void
  onOverrideProxy(): void
}

export function BottomNavBar({
  totalRows = 0,
  visibleCount = 0,
  selectedCount = 0,
  autoSelect = false,
  filterOpen = false,
  rules,
  tlsKeyLogEnabled = false,
  socksEnabled = false,
  socksPort = 8889,
  customCertsCount = 0,
  systemProxyOverridden = false,
  onClear,
  onToggleFilter,
  onToggleAutoSelect,
  onOpenTool,
  onOverrideProxy,
  onSocksEnabledChange,
  totalBytes = 0,
  speedText,
  memoryMB,
  showResourceUsage = true
}: BottomNavBarProps): React.JSX.Element {
  const t = useT()
  const [popover, setPopover] = useState<string | null>(null)
  const [addresses, setAddresses] = useState<string[]>([])
  const openProxy = (): void => { void api.networkInterfaces().then(setAddresses); setPopover(popover === 'proxy' ? null : 'proxy') }

  const mapLocalCount = rules.mapLocal.filter((r) => r.enabled).length
  const mapRemoteCount = rules.mapRemote.filter((r) => r.enabled).length
  const reverseProxyCount = rules.reverseProxy.filter((r) => r.enabled).length
  const allowCount = rules.blockAllow.filter((r) => r.enabled && r.kind === 'allow').length
  const blockCount = rules.blockAllow.filter((r) => r.enabled && r.kind === 'block').length
  const latencyCount = rules.latency.filter((r) => r.enabled).length
  // scripting master switch (CLI/toolToggles) — off means the tool is disabled
  const scriptingCount =
    rules.toolToggles?.scripting === false ? 0 : rules.scripts.filter((s) => s.enabled).length
  const breakpointCount = rules.breakpoints.filter((r) => r.enabled).length
  const noCacheCount = rules.toolToggles?.noCaching === false ? 0 : rules.noCache.filter((r) => r.enabled).length

  const clickOverrideProxy = (): void => {
    onOverrideProxy()
    toast.show({
      title: systemProxyOverridden ? t('System proxy restored') : t('Windows Proxy overridden by Proxyman'),
      variant: 'default'
    })
  }

  const tools: {
    label: string
    icon: React.JSX.Element
    active: boolean
    count: number
    target?: BottomNavToolTarget
    title?: string
    onClick(): void
  }[] = [
    {
      label: t('Map Local'),
      icon: <IconMapLocal size={14} />,
      active: mapLocalCount > 0,
      count: mapLocalCount,
      target: 'mapLocal',
      onClick: () => onOpenTool('mapLocal')
    },
    {
      label: t('Map Remote'),
      icon: <IconMapRemote size={14} />,
      active: mapRemoteCount > 0,
      count: mapRemoteCount,
      target: 'mapRemote',
      onClick: () => onOpenTool('mapRemote')
    },
    {
      label: t('Reverse Proxy'),
      icon: <IconReverseProxy size={14} />,
      active: reverseProxyCount > 0,
      count: reverseProxyCount,
      target: 'reverseProxy',
      onClick: () => onOpenTool('reverseProxy')
    },
    {
      label: t('Allow List'),
      icon: <IconAllowList size={14} />,
      active: allowCount > 0,
      count: allowCount,
      target: 'allowList',
      onClick: () => onOpenTool('allowList')
    },
    {
      label: t('Block List'),
      icon: <IconBlockList size={14} />,
      active: blockCount > 0,
      count: blockCount,
      target: 'blockList',
      onClick: () => onOpenTool('blockList')
    },
    {
      label: t('Network Conditions'),
      icon: <IconNetworkConditions size={14} />,
      active: latencyCount > 0,
      count: latencyCount,
      target: 'networkConditions',
      onClick: () => onOpenTool('networkConditions')
    },
    {
      label: t('Scripting'),
      icon: <IconScripting size={14} />,
      active: scriptingCount > 0,
      count: scriptingCount,
      target: 'scripting',
      onClick: () => onOpenTool('scripting')
    },
    {
      label: t('TLS Key Logging'),
      icon: <IconTLSKeyLog size={14} />,
      active: tlsKeyLogEnabled,
      count: 0,
      target: 'tlsKeyLog',
      onClick: () => onOpenTool('tlsKeyLog')
    },
    {
      label: t('External Proxying'),
      icon: <IconExternalProxy size={14} />,
      active: rules.externalProxy.enabled,
      count: 0,
      target: 'externalProxy',
      onClick: () => onOpenTool('externalProxy')
    },
    {
      label: t('Custom Certificates'),
      icon: <IconCustomCertificates size={14} />,
      active: customCertsCount > 0,
      count: customCertsCount,
      target: 'customCertificates',
      onClick: () => onOpenTool('customCertificates')
    },
    {
      label: t('Breakpoint'),
      icon: <IconBreakpoint size={14} />,
      active: breakpointCount > 0,
      count: breakpointCount,
      target: 'breakpoint',
      onClick: () => onOpenTool('breakpoint')
    },
    {
      label: t('No Caching'),
      icon: <IconNoCaching size={14} />,
      active: noCacheCount > 0,
      count: noCacheCount,
      target: 'noCaching',
      title: t('No Caching Tool is enabled (Ctrl+Shift+N)'),
      onClick: () => onOpenTool('noCaching')
    },
    {
      label: t('SOCKS Proxy'),
      icon: <IconSocksProxy size={14} />,
      active: socksEnabled,
      count: 0,
      target: 'socksProxySettings',
      title: t('SOCKS Proxy Settings...'),
      onClick: () => setPopover(popover === 'socks' ? null : 'socks')
    },
    {
      label: t('Proxy Overridden'),
      icon: <IconGlobeChecked size={14} />,
      active: systemProxyOverridden,
      count: 0,
      title: t('Windows Proxy overridden by Proxyman'),
      onClick: openProxy
    }
  ]

  return (
    <div className="bottomnavbar">
      {popover && <div className="bn-popover" role="dialog" aria-label={popover === 'proxy' ? 'Proxy IP Addresses' : popover === 'socks' ? 'SOCKS Proxy' : 'No Caching'}>
        <button style={{float:'right'}} onClick={() => setPopover(null)}>×</button>
        {popover === 'proxy' ? <><strong>Proxy IP Addresses</strong>{addresses.map((ip) => <p key={ip} onClick={() => void navigator.clipboard.writeText(ip)}>{ip}</p>)}<button onClick={() => { clickOverrideProxy(); setPopover(null) }}>Restore Proxy Settings</button></> : popover === 'socks' ? <><strong>SOCKS 5 Proxy</strong><label className="rw-option"><input type="checkbox" checked={socksEnabled} onChange={event => onSocksEnabledChange?.(event.target.checked)} />Enable SOCKS Proxy</label><p>Port {socksPort}. Uses the HTTP proxy listening address.</p><button onClick={() => { onOpenTool('socksProxySettings'); setPopover(null) }}>SOCKS Proxy Settings...</button></> : <><strong>No Caching Tool is enabled (Ctrl+Shift+N)</strong><p>Removes cache headers for matching rules.</p>{rules.noCache.filter((r) => r.enabled).map((r) => <p key={r.id}>{r.url}</p>)}</>}
      </div>}
      {/* left group */}
      <div className="bn-left">
        <button
          className="bn-btn"
          title={t('Clear captured traffic; saved requests and imported files are kept')}
          disabled={totalRows === 0}
          onClick={onClear}
        >
          {t('Clear')}
        </button>
        <button
          className={'bn-btn bn-w50' + (filterOpen ? ' bn-solid' : '')}
          title={t('Filter')}
          onClick={onToggleFilter}
        >
          {t('Filter')}
        </button>
        <button
          className={'bn-btn bn-w90' + (autoSelect ? ' bn-hl' : '')}
          title={t('Automatically select the latest request')}
          onClick={onToggleAutoSelect}
        >
          {t('Auto Select')}
        </button>
      </div>

      {/* center selection counter */}
      <div className="bn-center">
        {selectedCount > 0
          ? t('{selected}/{total} rows selected')
              .replace('{selected}', String(selectedCount))
              .replace('{total}', String(visibleCount))
          : t('0 row selected')}
      </div>

      {/* right group — live-app form: enabled tool chips + Σ/speed + proxy badge */}
      <div className="bn-right">
        <div className="bn-tools scrollbar-hide">
          {tools
            .filter((tool) => tool.active && tool.target)
            .map((tool) => (
              <button
                key={tool.target ?? tool.label}
                className="bn-tool active"
                title={tool.title ?? tool.label}
                onClick={tool.onClick}
                onMouseEnter={() => tool.target === 'noCaching' && setPopover('cache')}
                onMouseLeave={() => tool.target === 'noCaching' && setPopover(null)}
              >
                <span className="bn-tool-icon">{tool.icon}</span>
                <span className="bn-tool-label">{tool.label}</span>
                {tool.count > 0 && <span className="bn-count">{tool.count}</span>}
              </button>
            ))}
        </div>
        <span className="bn-stats mono">
          Σ {formatBytes(totalBytes)}
          {showResourceUsage && memoryMB !== undefined ? <span className="bn-speed">RAM {memoryMB} MB</span> : null}
          {showResourceUsage && speedText ? <span className="bn-speed">{speedText}</span> : null}
        </span>
        {systemProxyOverridden && <button
          className={'bn-proxy-badge' + (systemProxyOverridden ? ' active' : '')}
          title={t('Windows Proxy overridden by Proxyman')}
          onClick={openProxy}
        >
          {t('Proxy Overridden')}
        </button>}
      </div>
    </div>
  )
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}
