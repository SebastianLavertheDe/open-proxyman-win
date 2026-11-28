/* =====================================================================
   SystemBar — Proxyman v26.3.0 "system bar" (spec interactions.md §5,
   gap G19-G23 / G54). Second row of the window shell: an h-11 (44px)
   three-column grid `minmax(0,1fr) auto minmax(0,1fr)` on the
   background-topbar token.

   Left   : record/pause toggle, Compose, Clear (disabled w/o traffic).
   Center : status pill `Proxyman | Listening on {ip}:{port} [| HTTP/2]
            [| Paused]` with the tri-color LED; click opens the Proxy
            Information popover; badges (New Updates / cert invalid).
   Right  : OPEN SOURCE badge, Command Palette, Split View toggle,
            panel toggles (left / bottom / right, bottom-right mutually
            exclusive — the exclusion lives in this component),
            Settings gear.

   Pure props component — no store imports, so App wiring stays thin
   and the bar is testable in isolation.
   ===================================================================== */
import { useEffect, useRef, useState } from 'react'
import type { EngineStatus } from '@shared/protocol'
import { api } from '../api'
import { useT } from '../utils/i18n'
import {
  IconGear,
  IconPanelBottom,
  IconPanelLeft,
  IconPanelRight,
  IconPauseFill,
  IconPlayFill,
  IconSplitView,
  IconCommandSquare,
  IconSquareAndPencil,
  IconTrash,
  IconXMarkCircleFill
} from './icons'
import './SystemBar.css'

export type SystemBarLed = 'green' | 'orange' | 'red'

export interface SystemBarProps {
  /** Engine status (listening / port / systemProxyOverridden). */
  engine: EngineStatus
  /** Capture paused (store `paused`); recording = engine.recording && !paused. */
  paused?: boolean
  /** HTTP/2 parsing enabled (rules.h2Enabled). */
  h2Enabled?: boolean
  /** Engine listen host; empty/undefined falls back to '127.0.0.1'. */
  listenHost?: string
  /** Proxy port; falls back to engine.port. */
  listenPort?: number
  /** SOCKS listener port for the popover (undefined hides nothing — shows dash). */
  socksPort?: number
  /** LAN IP shown as `IP:`; when absent the popover fetches networkInterfaces(). */
  externalIP?: string
  /** Root certificate installed; `false` renders the red X badge. */
  certInstalled?: boolean
  /** Update manifest configured -> show the `New Updates` badge. */
  updateManifestUrl?: string
  updatesAvailable?: boolean
  /** Total rows in the session; 0 disables Clear. */
  totalRows?: number

  /* ---- callbacks (App owns the state mutations) ---- */
  onToggleRecording(): void
  onCompose(): void
  onClear(): void
  onCheckUpdates?(): void
  onCertInstall?(): void
  /** `Change proxy port` / `Advanced Settings...` rows. */
  onOpenProxySettings(): void
  onCommandPalette?(): void
  /** Split View toggle; active styling when splitOpen. */
  splitOpen?: boolean
  onToggleSplit?(): void
  /** Panel toggles — state lives in App; mutual exclusion is applied here. */
  leftOpen?: boolean
  bottomOpen?: boolean
  rightOpen?: boolean
  onToggleLeft?(open: boolean): void
  onToggleBottom?(open: boolean): void
  onToggleRight?(open: boolean): void
  onOpenSettings?(): void
}

export function SystemBar({
  engine,
  paused = false,
  h2Enabled = false,
  listenHost,
  listenPort,
  socksPort,
  externalIP,
  certInstalled,
  updatesAvailable,
  totalRows = 0,
  onToggleRecording,
  onCompose,
  onClear,
  onCheckUpdates,
  onCertInstall,
  onOpenProxySettings,
  onCommandPalette,
  splitOpen = false,
  onToggleSplit,
  leftOpen = true,
  bottomOpen = false,
  rightOpen = false,
  onToggleLeft,
  onToggleBottom,
  onToggleRight,
  onOpenSettings
}: SystemBarProps): React.JSX.Element {
  const t = useT()
  const [infoOpen, setInfoOpen] = useState(false)
  const [netIPs, setNetIPs] = useState<string[]>([])
  const centerRef = useRef<HTMLDivElement | null>(null)

  const listening = Boolean(engine.listening)
  const recording = Boolean(engine.recording) && !paused
  // LED priority: not listening / system proxy not overridden -> red,
  // paused -> orange, otherwise recording -> green (spec §5).
  const led: SystemBarLed =
    listening && engine.systemProxyOverridden ? (recording ? 'green' : 'orange') : 'red'

  const host = engine.listening && engine.host ? engine.host : listenHost?.trim() || '127.0.0.1'
  const port = engine.listening ? engine.port : listenPort ?? engine.port ?? 9090
  const socks = socksPort ?? 8889

  /* Proxy Information popover: outside click + Esc close; resolve the
     external LAN IP on first open when not provided via props. */
  useEffect(() => {
    if (!infoOpen) return
    let alive = true
    if (externalIP) setNetIPs([externalIP])
    else {
      setNetIPs([])
      void api
        .networkInterfaces()
        .then((ips) => {
          if (!alive) return
          const lan = ips.filter((ip) => ip !== '127.0.0.1' && ip !== '::1')
          setNetIPs(lan.length > 0 ? lan : ips.length > 0 ? ips : ['127.0.0.1'])
        })
        .catch(() => alive && setNetIPs(['127.0.0.1']))
    }
    const onDoc = (e: MouseEvent): void => {
      if (centerRef.current && !centerRef.current.contains(e.target as Node)) setInfoOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setInfoOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      alive = false
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [infoOpen, externalIP])

  const copyIP = (): void => {
    void navigator.clipboard.writeText(netIPs[0] ?? '127.0.0.1')
    setInfoOpen(false)
  }

  // Panel toggles: bottom and right are mutually exclusive — opening one
  // force-closes the other (spec §5 right column). Left is independent.
  const clickLeft = (): void => onToggleLeft?.(!leftOpen)
  const clickBottom = (): void => {
    const next = !bottomOpen
    onToggleBottom?.(next)
    if (next && rightOpen) onToggleRight?.(false)
  }
  const clickRight = (): void => {
    const next = !rightOpen
    onToggleRight?.(next)
    if (next && bottomOpen) onToggleBottom?.(false)
  }

  // HTTP mode derived from the listen host (spec `HTTP mode:` row).
  const httpMode = host === '127.0.0.1' || host === 'localhost' || host === '::1'
    ? t('Localhost only')
    : host === '0.0.0.0'
      ? t('All interfaces')
      : 'Manual'

  return (
    <div className="systembar">
      {/* -------- left: record / compose / clear -------- */}
      <div className="systembar-left">
        <button
          className="systembar-btn"
          title={
            recording
              ? t('Proxyman is recording. Click to stop recording.')
              : t('Proxyman is paused. Click to start recording.')
          }
          onClick={onToggleRecording}
        >
          {recording ? <IconPauseFill size={15} /> : <IconPlayFill size={15} />}
        </button>
        <button className="systembar-btn" title={t('Compose new HTTP/HTTPS request (Ctrl+Shift+C)')} onClick={onCompose}>
          <IconSquareAndPencil size={15} />
        </button>
        <button className="systembar-btn" title={t('Clear entire session')} disabled={totalRows === 0} onClick={onClear}>
          <IconTrash size={15} />
        </button>
      </div>

      {/* -------- center: status pill + badges + popover -------- */}
      <div className="systembar-center" ref={centerRef}>
        <button
          className="systembar-pill"
          title={t('Proxy Information')}
          onClick={() => setInfoOpen((v) => !v)}
        >
          <span className={`systembar-led ${led}`}>
            <span className="systembar-led-dot" />
          </span>
          <span className="systembar-pill-text">
            {t('OpenProxyman | Listening on') + ' '}
            <span className="systembar-pill-host">{`${host}:${port}`}</span>
            {h2Enabled ? ` | ${t('HTTP/2')}` : ''}
            {paused ? ` | ${t('Paused')}` : ''}
          </span>
        </button>
        {updatesAvailable ? (
          <button className="systembar-badge-updates" title={t('Check for Update...')} onClick={onCheckUpdates}>
            {t('New Updates')}
          </button>
        ) : null}
        {certInstalled === false ? (
          <button
            className="systembar-badge-cert"
            title={t('Install Certificate on this Windows...')}
            onClick={onCertInstall}
          >
            <IconXMarkCircleFill size={16} />
          </button>
        ) : null}
        {infoOpen && (
          <div className="systembar-popover" role="dialog" aria-label={t('Proxy Information')}>
            <div className="systembar-popover-title">{t('Proxy Information')}</div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('IP:')}</span>
              <code>{netIPs[0] ?? '127.0.0.1'}</code>
            </div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('Loopback:')}</span>
              <code>127.0.0.1</code>
            </div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('Listen on:')}</span>
              <code>{`${host}:${port}`}</code>
            </div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('Proxy Port:')}</span>
              <code>{port}</code>
            </div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('SOCKS Port:')}</span>
              <code>{socks}</code>
            </div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('HTTP mode:')}</span>
              <span>{httpMode}</span>
            </div>
            <div className="systembar-popover-row">
              <span className="systembar-popover-label">{t('Recording')}</span>
              <span className={recording ? 'systembar-popover-on' : 'systembar-popover-off'}>
                {recording ? t('Recording') : t('Paused')}
              </span>
            </div>
            <div className="systembar-popover-actions">
              <button className="systembar-popover-btn" onClick={copyIP}>
                {t('Copy IP address')}
              </button>
              <button
                className="systembar-popover-btn"
                onClick={() => {
                  setInfoOpen(false)
                  onOpenProxySettings()
                }}
              >
                {t('Change proxy port')}
              </button>
              <button
                className="systembar-popover-btn"
                onClick={() => {
                  setInfoOpen(false)
                  onOpenProxySettings()
                }}
              >
                {t('Advanced Settings...')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* -------- right: badges + command palette + panel toggles --------
          (live upstream renders this group in the TITLE BAR; App passes the
           same widgets via TitleBar rightExtras, so render only when wired) */}
      {onCommandPalette || onOpenSettings ? (
        <div className="systembar-right">
        <span className="systembar-os-badge" title="OpenProxyman open-source build">
          OPEN SOURCE
        </span>
        <button className="systembar-btn" title={t('Open Command Palette')} onClick={onCommandPalette}>
          <IconCommandSquare size={16} />
        </button>
        <button
          className={'systembar-btn' + (splitOpen ? ' active' : '')}
          title={splitOpen ? t('Hide Split View') : t('Show Split View')}
          onClick={onToggleSplit}
        >
          <IconSplitView size={17} />
        </button>
        <button
          className={'systembar-btn' + (leftOpen ? ' active' : '')}
          title={t('Toggle Left Sidebar')}
          onClick={clickLeft}
        >
          <IconPanelLeft size={17} />
        </button>
        <button
          className={'systembar-btn' + (bottomOpen ? ' active' : '')}
          title={t('Toggle Bottom Window')}
          onClick={clickBottom}
        >
          <IconPanelBottom size={17} />
        </button>
        <button
          className={'systembar-btn' + (rightOpen ? ' active' : '')}
          title={t('Toggle Right Window')}
          onClick={clickRight}
        >
          <IconPanelRight size={17} />
        </button>
        <button className="systembar-btn" title={t('Settings')} onClick={onOpenSettings}>
          <IconGear size={15} />
        </button>
        </div>
      ) : (
        <div className="systembar-right" />
      )}
    </div>
  )
}
