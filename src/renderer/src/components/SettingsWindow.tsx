import { SearchRegular, ChevronLeftRegular, ChevronRightRegular, DismissRegular, SettingsRegular, PaintBrushRegular, ShieldRegular, PlugConnectedRegular, GlobeRegular, OptionsRegular, WindowRegular, CertificateRegular } from '@fluentui/react-icons'
import { PrivacyPolicy } from './PrivacyPolicy'
import { McpPreferences } from './IntegrationPanels'
// Settings window restructured to the Proxyman v26.3.0 layout
// (_re_work/ui_spec/interactions.md §7.3):
//   - shell `.settings-window` + left sidebar (App / Integrations sections,
//     each expanding a tab row) ~220px wide
//   - top search field `Search (Ctrl+F)`; matches are highlighted across ALL
//     section/tab rows with `.settings-search-highlight`; `No Results` empty state
//   - fixed top toolbar `Back (Alt+Left) / Forward (Alt+Right) / Close Settings`
//     driven by a visited-tabs history stack (Alt+Left / Alt+Right)
// Every pre-existing setting keeps working (same fields as before); new items:
// launch-at-startup, autoStartRecording, table font size, certificate status
// card, and entry buttons into Rules / Access Control / Certificate windows.
// Accent color inside the window is the orange `--settings-accent` token.
import { useEffect, useRef, useState } from 'react'
import { ModalWindow } from './ModalWindow'
import { api } from '../api'
import type { AppSettings, CertificateInfo } from '../../../shared/protocol'
import { useT } from '../utils/i18n'
import './SettingsWindow.css'
import { PREFERENCE_DEFAULTS, validPort, validProxyHost } from '../../../shared/preferences'
import type { Rules } from '../../../shared/protocol'
import { ContextMenu } from './ContextMenu'
import { toast } from './Toast'
import { DEFAULT_EDITOR_DEFAULTS } from '../utils/editorPreferences'

export interface SettingsWindowProps {
  settings: AppSettings
  onChange(patch: Partial<AppSettings>): void
  onClose(): void
  /** open the Rules window at a target (e.g. 'clientTLS'); falls back to the `rules-open-target` window event */
  onOpenRules?(target: string): void
  /** open the Certificate window */
  onOpenCert?(): void
  /** open the Access Control window */
  onOpenAccessControl?(): void
  rules?: Rules
  onChangeRules?(patch: Partial<Rules>): void
  onOpenAdvanced?(): void
  onCertificateAction?(action: string): void
}

type SectionId = 'app' | 'integrations' | 'proxyman'

type TabId =
  | 'general'
  | 'advance'
  | 'proxy'
  | 'platform'
  | 'privacy'
  | 'menu'
  | 'appearance'
  | 'tools'
  | 'mcp'

interface SettingsLocation {
  section: SectionId
  tab: TabId
}

type BadgeKind = 'enabled' | 'disabled' | 'new'

/** highlighter: wraps search hits in `.settings-search-highlight` marks */
type Hi = (text: string) => React.ReactNode

interface Ctx {
  settings: AppSettings
  onChange(patch: Partial<AppSettings>): void
  t(key: string): string
  /** Launch at Windows Startup state (lives via api.startupGet/Set, not AppSettings) */
  launchAtStartup: boolean
  setLaunchAtStartup(v: boolean): void
  cert: CertificateInfo | null
  openRules(target: string): void
  openCert(): void
  openAccessControl(): void
  /** navigate within Settings (history-stack push) */
  goTo(loc: SettingsLocation): void
  rules?: Rules
  changeRules(patch: Partial<Rules>): void
  openAdvanced(): void
  certificateAction(action: string): void
}

interface RowSpec {
  /** English source label; translated via t() and searched in both languages */
  label: string
  /** extra search keywords (English) */
  keywords?: string
  badge?: BadgeKind
  help?: string
  /** control block stacks below the label instead of beside it */
  wide?: boolean
  group?: string
  column?: string
  full?: boolean
  restart?: boolean
  restore?(): void
  render(hi: Hi): React.ReactNode
}

interface TabSpec {
  id: TabId
  label: string
  rows(c: Ctx): RowSpec[]
}

interface SectionSpec {
  id: SectionId
  label: string
  tabs: TabSpec[]
}

/* ------------------------------------------------------------------ */
/* small building blocks                                               */
/* ------------------------------------------------------------------ */

/** Radix-style switch; colors come from the §5.2 data-state token rules. */
function Switch({
  checked,
  disabled,
  label,
  onToggle
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onToggle(v: boolean): void
}): React.JSX.Element {
  return <input type="checkbox" className="settings-checkbox" aria-label={label} checked={checked} disabled={disabled} onChange={e => onToggle(e.target.checked)} />
}

function Badge({ kind, t }: { kind: BadgeKind; t: (key: string) => string }): React.JSX.Element {
  const text = kind === 'new' ? 'NEW' : kind === 'enabled' ? t('Enabled') : t('Disabled')
  return <span className={'settings-badge settings-badge-' + kind}>{text}</span>
}

function Row({ spec, hi, t }: { spec: RowSpec; hi: Hi; t: (key: string) => string }): React.JSX.Element {
  const control = spec.render(hi)
  const checkbox = typeof control === 'object' && control !== null && 'type' in control && control.type === Switch
  const Control = checkbox ? 'label' : 'div'
  return <div className={'settings-row-wrap' + (checkbox ? ' settings-check-row' : '') + (spec.full ? ' settings-full-row' : '')}>
    {checkbox && <span className="settings-column-label">{spec.column ? t(spec.column) : ''}</span>}
    <div className="settings-row-main">
    <Control className={'settings-control' + (spec.wide ? ' wide' : '')}>
      {checkbox && <span className="settings-row-control">{control}</span>}
      <span className="settings-row-label">{hi(t(spec.label))}</span>
      {spec.badge && <Badge kind={spec.badge} t={t} />}
      {spec.restart && <span className="settings-badge">{t('Restart required')}</span>}
      {!checkbox && <span className="settings-row-control">{control}</span>}
    </Control>
    {spec.help && <div className="settings-row-help">{hi(t(spec.help))}</div>}
    </div>
  </div>
}

const SECTION_DESCRIPTIONS: Record<string, string> = {
  'Editor defaults': 'Set typography and editing defaults used across request, response, and table views.',
  'App theme': 'Choose the overall interface appearance for Proxyman.',
  'Analytics': 'Control anonymous telemetry that helps improve the app.',
  'Crash reporting': 'Decide whether unexpected crashes are automatically reported.',
  'Copy and export': 'Choose the command format used when copying requests.',
  'Debugging': 'Adjust defaults used while intercepting and composing requests.',
  'Map Local': 'Set the default folder and playback delay used by Map Local.',
  'System proxy': 'Windows-only behavior for restoring previous proxy settings.',
  'App updates': 'Control whether Proxyman surfaces updates on launch.',
  'Time format': 'Change how timestamps appear throughout the app.',
  'Miscellaneous': 'Small environment and lifecycle behaviors for the desktop app.'
}

function SettingsRows({ rows, hi, t }: { rows: RowSpec[]; hi: Hi; t: (key: string) => string }): React.JSX.Element {
  const groups: { title?: string; rows: RowSpec[] }[] = []
  for (const row of rows) {
    if (row.group || !groups.length) groups.push({ title: row.group, rows: [] })
    groups[groups.length - 1].rows.push(row)
  }
  return <>{groups.map((group, index) => <section className={'settings-form-section' + (group.title ? '' : ' settings-untitled-section')} key={index}>
    {group.title && <header className="settings-section-intro"><h3>{t(group.title)}</h3>{SECTION_DESCRIPTIONS[group.title] && <p>{t(SECTION_DESCRIPTIONS[group.title])}</p>}</header>}
    {group.rows.map((row, i) => <Row key={row.label + i} spec={row} hi={hi} t={t} />)}
  </section>)}</>
}

async function browseKeyLog(set: (p: string) => void): Promise<void> {
  const p = await api.showOpenDialog({
    title: 'Select TLS key log file',
    filters: [{ name: 'Key Log', extensions: ['log', 'txt'] }]
  })
  if (p) set(p)
}

function clampFontSize(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 12
  return Math.min(30, Math.max(10, Math.round(v)))
}

/** Traffic table column registry (ids match TrafficTable ColumnDef ids). */
const ALL_COLUMNS: { id: string; label: string }[] = [
  { id: 'id', label: 'Status dot' },
  { id: 'idx', label: 'ID' },
  { id: 'url', label: 'URL' },
  { id: 'client', label: 'Client' },
  { id: 'method', label: 'Method' },
  { id: 'status', label: 'Status' },
  { id: 'time', label: 'Time' },
  { id: 'date', label: 'Date' },
  { id: 'path', label: 'Path' },
  { id: 'host', label: 'Host' },
  { id: 'timeComplete', label: 'Time Complete' },
  { id: 'duration', label: 'Duration' },
  { id: 'request', label: 'Request size' },
  { id: 'response', label: 'Response size' },
  { id: 'ssl', label: 'SSL' },
  { id: 'edited', label: 'Edited' },
  { id: 'tools', label: 'Tools' },
  { id: 'comment', label: 'Comment' }
]

function ColumnsGrid({ c }: { c: Ctx }): React.JSX.Element {
  const visible =
    c.settings.columns && c.settings.columns.length > 0 ? c.settings.columns : ALL_COLUMNS.map((x) => x.id)
  return (
    <div className="settings-columns">
      {ALL_COLUMNS.map((col) => (
        <label key={col.id} className="settings-column-check">
          <input
            type="checkbox"
            checked={visible.includes(col.id)}
            onChange={(e) => {
              const next = e.target.checked
                ? ALL_COLUMNS.filter((x) => visible.includes(x.id) || x.id === col.id).map((x) => x.id)
                : visible.filter((id) => id !== col.id)
              c.onChange({ columns: next })
            }}
          />
          {c.t(col.label)}
        </label>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* tab registry (§7.3: App tabs + Integrations tabs)                   */
/* ------------------------------------------------------------------ */

function NumberField({ value, min = 0, max = 86400, label, save }: { value: number; min?: number; max?: number; label: string; save(v: number): void }): React.JSX.Element {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const valid = /^\d+$/.test(draft) && Number(draft) >= min && Number(draft) <= max
  return <input aria-label={label} aria-invalid={!valid} title={`${min}–${max}`} className="settings-field mono num" type="number" min={min} max={max}
    value={draft} onChange={(e) => {
      const next = e.target.value
      setDraft(next)
      if (/^\d+$/.test(next) && Number(next) >= min && Number(next) <= max) save(Number(next))
    }} onBlur={() => { if (!valid) setDraft(String(value)) }}
    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
}

type BoolPreference = 'stayOnTop' | 'showQuitAlert' | 'restorePreviousProxy' | 'use24HourTime' | 'displayFullTime' | 'autoCleanupMemory' | 'showResourceUsage' | 'showUpdateNotification' | 'appendToolHeaders' | 'curlIncludeProxy'
function preferenceSwitch(c: Ctx, key: BoolPreference, label: string, help: string, group?: string): RowSpec {
  return { label, help, group, restore: () => c.onChange({ [key]: PREFERENCE_DEFAULTS[key] }),
    render: () => <Switch label={c.t(label)} checked={c.settings[key] ?? PREFERENCE_DEFAULTS[key]} onToggle={(v) => c.onChange({ [key]: v })} /> }
}

function CertificateCard({ c }: { c: Ctx }): React.JSX.Element {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [expiryOpen, setExpiryOpen] = useState(false)
  const [expiryHelp, setExpiryHelp] = useState(false)
  return <div className="settings-certificate-card">
    <CertificateRegular className="settings-cert-icon" /><strong title={c.cert?.subject}>{c.cert?.subject.split("\n")[0].replace(/^CN=/, "") ?? c.t('Not available')}</strong>
    <span className={'settings-cert-status' + (c.cert?.installed && c.cert?.trusted ? ' trusted' : '')}>{c.t(c.cert?.installed && c.cert?.trusted ? 'Installed & Trusted' : 'Not installed / not trusted')}</span>
    <span>{c.t('Not Valid Before:')} {c.cert ? new Date(c.cert.validFrom).toLocaleString() : '—'}</span>
    <span>{c.t('Not Valid After:')} {c.cert ? new Date(c.cert.validTo).toLocaleString() : '—'}</span>
    <div className="settings-inline-actions">
      <button className="settings-btn" onClick={() => c.certificateAction('certGenerate')}>{c.t('Generate new...')}</button>
      <button className="settings-btn" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom }) }}>{c.t('More')}</button>
    </div>
    {expiryOpen && <label className="settings-inline-actions">{c.t('Leaf Certificate Expiry')}<NumberField label={c.t('Leaf Certificate Expiry')} min={1} max={3650} value={c.settings.leafCertificateValidityDays ?? 1095} save={(leafCertificateValidityDays) => c.onChange({ leafCertificateValidityDays })} />{c.t('days')}<button className="settings-btn" onClick={() => setExpiryHelp((v) => !v)}>{c.t('Why?')}</button></label>}
    {expiryOpen && expiryHelp && <p>{c.t('This expiry applies to newly generated certificates for intercepted HTTPS domains.')}</p>}
    {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
      { type: 'item', label: 'Preview', onClick: c.openCert },
      { type: 'item', label: 'Leaf Certificate Expiry', onClick: () => setExpiryOpen(true) },
      { type: 'item', label: 'Private Key...', onClick: () => c.certificateAction('exportPrivateKey') },
      ...(['P12', 'PEM', 'DER'] as const).map((fmt) => ({ type: 'item' as const, label: `Root Certificate as ${fmt}...`, onClick: () => c.certificateAction(`certExport${fmt === 'P12' ? 'P12' : fmt === 'PEM' ? 'Pem' : 'Der'}`) })),
      { type: 'item', label: 'Delete', onClick: () => c.certificateAction('certReset') }
    ]} />}
  </div>
}

function generalRows(c: Ctx): RowSpec[] {
  return [
    { label: 'Content Layout:', help: 'Vertical stacks Request above Response; Horizontal places them side by side.', render: () => <div className="settings-layout-options">{(['vertical', 'horizontal'] as const).map(value => <label key={value}><input type="radio" name="settings-content-layout" value={value} checked={(c.settings.contentLayout ?? 'horizontal') === value} onChange={() => c.onChange({contentLayout:value})} />{c.t(value === 'vertical' ? 'Vertical' : 'Horizontal')}</label>)}</div> },
    { label: 'Truncation Style:', render: () => <select aria-label={c.t('Truncation Style:')} className="settings-field" value={c.settings.truncationStyle ?? 'tail'} onChange={(e) => c.onChange({ truncationStyle: e.target.value as AppSettings['truncationStyle'] })}><option value="head">{c.t('Head')}</option><option value="tail">{c.t('Tail')}</option></select> },
    { label: 'Port Number:', group: 'Proxy', restart: true, render: () => <NumberField label={c.t('Port Number:')} value={c.settings.listenPort} min={1} max={65535} save={(listenPort) => c.onChange({ listenPort })} /> },
    { label: 'Auto Override System Proxy Settings at Launch', help: 'Override the system HTTP/HTTPS proxy settings when Proxyman launches.', render: () => <Switch label={c.t('Auto Override System Proxy Settings at Launch')} checked={c.settings.autoOverrideSystemProxy} onToggle={(v) => c.onChange({ autoOverrideSystemProxy: v })} /> },
    { label: 'Auto Start Recording Traffic at Launch', help: 'Record HTTP/HTTPS traffic and display on the main table view.', render: () => <Switch label={c.t('Auto Start Recording Traffic at Launch')} checked={c.settings.autoStartRecording === true} onToggle={(v) => c.onChange({ autoStartRecording: v })} /> },
    { label: 'Use HTTP/2', help: 'Proxyman prefers HTTP/2 and falls back to HTTP/1.1. Changing this closes all alive connections.', render: () => <Switch label={c.t('Use HTTP/2')} checked={c.rules?.h2Enabled === true} onToggle={(v) => c.changeRules({ h2Enabled: v, h2UpstreamEnabled: v })} /> },
    { label: '', keywords: 'Advanced Proxy Setting', render: () => <button className="settings-btn" onClick={c.openAdvanced}>{c.t('Advanced Proxy Setting…')}</button> },
    { label: '', group: 'Certificate', full: true, render: () => <CertificateCard c={c} /> },
    { label: 'Launch at Windows Startup', group: 'Session defaults', render: () => <Switch label={c.t('Launch at Windows Startup')} checked={c.launchAtStartup} onToggle={c.setLaunchAtStartup} /> },
    { label: 'Auto-select the latest request', render: () => <Switch label={c.t('Auto-select the latest request')} checked={c.settings.autoSelectLatest} onToggle={(v) => c.onChange({ autoSelectLatest: v })} /> },
    { label: 'Keep comments when clearing the session', render: () => <Switch label={c.t('Keep comments when clearing the session')} checked={c.settings.keepCommentsOnClear} onToggle={(v) => c.onChange({ keepCommentsOnClear: v })} /> },
    { label: 'Show CONNECT tunnels in the traffic list', render: () => <Switch label={c.t('Show CONNECT tunnels in the traffic list')} checked={c.settings.showConnectTunnels} onToggle={(v) => c.onChange({ showConnectTunnels: v })} /> }
  ]
}

function advancedRows(c: Ctx): RowSpec[] {
  const pref = (key: BoolPreference, label: string, help: string, group?: string, column?: string): RowSpec => ({ ...preferenceSwitch(c, key, label, help, group), column })
  return [
    pref('restorePreviousProxy', 'Restore to previous HTTP/HTTPS Proxy when Proxyman is closed', 'Useful if you are switching between Proxyman and another proxy server.', 'System proxy', 'Restore'),
    pref('showUpdateNotification', 'Show Update Notification at Launch', '', 'App updates', 'Notifications'),
    pref('use24HourTime', 'Use 24-Hour Time', 'Switch between 12-hour and 24-hour format.', 'Time format', 'Clock'),
    pref('displayFullTime', 'Display Full Time Format', 'Include date, time, and timezone in the time label.'),
    pref('showQuitAlert', 'Show Alert when quitting the app', '', 'Miscellaneous', 'Behavior'),
    pref('showResourceUsage', 'Show Resource Usage in Bottom Bar', 'Include memory usage, upload and download speed.'),
    pref('stayOnTop', 'Stay on top', 'Keep all Proxyman windows floating above other apps.'),
    { label: 'Only listen on localhost', restart: true, help: 'Listen on 127.0.0.1 and ::1. Remote devices may not be able to connect.', render: () => <Switch label={c.t('Only listen on localhost')} checked={c.settings.listenHost === '127.0.0.1' || c.settings.listenHost === '::1'} onToggle={(v) => c.onChange({ listenHost: v ? '127.0.0.1' : '0.0.0.0', lanProxyEnabled: !v })} /> },
    pref('autoCleanupMemory', 'Auto Clean Up Resources if Memory Usage is High', 'Evict the oldest 50% of completed live requests and responses when RAM usage exceeds the current memory limit.'),
    { label: 'Access Control', group: 'Network access', render: () => <button className="settings-btn" onClick={c.openAccessControl}>{c.t('Open…')}</button> },
    { label: 'Allowed IPs', help: 'Comma-separated IPs or CIDR ranges allowed to use the proxy.', render: () => <input aria-label={c.t('Allowed IPs')} className="settings-field mono" value={c.settings.lanAllowedIps.join(', ')} onChange={(e) => c.onChange({ lanAllowedIps: e.target.value.split(',').map((v) => v.trim()).filter(Boolean) })} /> },
    { label: 'Body display size limit', help: 'MB — limits the body preview size, independently of captured bytes stored on disk.', render: () => <NumberField label={c.t('Body display size limit')} value={Math.round(c.settings.bodySizeLimit / 1048576)} min={1} max={1024} save={(v) => c.onChange({ bodySizeLimit: v * 1048576 })} /> },
    { label: 'Store captured bodies on disk', group: 'Capture storage', help: 'Keep full captured bodies outside the UI preview budget. Retention limits still apply.', render: () => <Switch label={c.t('Store captured bodies on disk')} checked={c.settings.captureStorageEnabled !== false} onToggle={captureStorageEnabled => c.onChange({ captureStorageEnabled })} /> },
    { label: 'Capture disk budget (MiB)', help: 'When full, forwarding continues and incomplete body exports report an error. Clear unneeded traffic to free space.', render: () => <NumberField label={c.t('Capture disk budget (MiB)')} value={c.settings.captureDiskLimitMiB ?? 4096} min={64} max={1048576} save={captureDiskLimitMiB => c.onChange({ captureDiskLimitMiB })} /> },
    { label: 'Maximum captured requests', render: () => <NumberField label={c.t('Maximum captured requests')} value={c.settings.captureMaxTransactions ?? 100000} min={100} max={1000000} save={captureMaxTransactions => c.onChange({ captureMaxTransactions })} /> },
    { label: 'In-memory body preview (KiB)', render: () => <NumberField label={c.t('In-memory body preview (KiB)')} value={c.settings.capturePreviewKiB ?? 256} min={16} max={65536} save={capturePreviewKiB => c.onChange({ capturePreviewKiB })} /> },
    { label: '', full: true, render: () => <button className="settings-btn" onClick={() => c.onChange(Object.fromEntries(['stayOnTop', 'showQuitAlert', 'restorePreviousProxy', 'use24HourTime', 'displayFullTime', 'autoCleanupMemory', 'showResourceUsage', 'showUpdateNotification'].map(key => [key, PREFERENCE_DEFAULTS[key as BoolPreference]])))}>{c.t('Restore Default')}</button> }
  ]
}

function OutboundProxyForm({ c }: { c: Ctx }): React.JSX.Element {
  const saved = c.settings.outboundProxy ?? PREFERENCE_DEFAULTS.outboundProxy
  const [draft, setDraft] = useState<AppSettings['outboundProxy'] & {}>({ ...saved })
  useEffect(() => setDraft({ ...saved }), [saved])
  const hostValid = validProxyHost(draft.host)
  const portValid = validPort(draft.port)
  const field = (key: 'username' | 'password', label: string) => <label className="settings-proxy-credential">{c.t(label)}<input aria-label={c.t(label)} type={key === 'password' ? 'password' : 'text'} autoComplete={key === 'password' ? 'new-password' : 'off'} className="settings-field" value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })} /></label>
  return <div className="settings-outbound-proxy">
    <header className="settings-section-intro"><h3>{c.t('Outbound proxy')}</h3><p>{c.t('Configure how Proxyman itself connects for updates, licensing, and related services.')}</p></header>
    <label className="settings-proxy-enable settings-card"><input type="checkbox" role="switch" aria-label={c.t('Enable Proxy')} checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} /><span>{c.t('Enable Proxy')}<small>{c.t('Turn on a dedicated outbound proxy for Proxyman-only traffic.')}</small></span></label>
    <fieldset className="settings-card settings-proxy-details" disabled={!draft.enabled}>
      <div className="settings-proxy-line"><span>{c.t('Protocols')}</span><div className="settings-proxy-protocols">{(['http', 'https'] as const).map(protocol => <label key={protocol}><input type="radio" name="outbound-protocol" aria-label={c.t(protocol === 'http' ? 'HTTP Proxy' : 'HTTPS Proxy')} checked={draft.protocol === protocol} onChange={() => setDraft({ ...draft, protocol })} />{c.t(protocol === 'http' ? 'HTTP Proxy' : 'HTTPS Proxy')}</label>)}</div></div>
      <div className="settings-proxy-line"><span>{c.t('Host / Port')}</span><div className="settings-proxy-address"><input aria-label={c.t('Host')} className="settings-field" value={draft.host} placeholder="127.0.0.1" onChange={e => setDraft({ ...draft, host: e.target.value })} /><span>:</span><input aria-label={c.t('Port')} type="number" className="settings-field num" min={1} max={65535} value={draft.port || ''} placeholder="8080" onChange={e => setDraft({ ...draft, port: Number(e.target.value) })} /></div></div>
      {draft.enabled && (!hostValid || !portValid) && <span role="alert" className="settings-error">{c.t(!hostValid ? 'Invalid Host' : 'Invalid Port')}</span>}
      <div className="settings-proxy-line"><span>{c.t('Authentication')}</span><label><input type="checkbox" checked={draft.authentication} onChange={e => setDraft({ ...draft, authentication: e.target.checked })} />{c.t('Proxy Server requires password')}</label></div>
      <fieldset className="settings-proxy-credentials" disabled={!draft.authentication}>{field('username', 'Username')}{field('password', 'Password')}</fieldset>
    </fieldset>
    <div className="settings-proxy-save"><button className="settings-btn" disabled={draft.enabled && (!hostValid || !portValid)} onClick={() => c.onChange({ outboundProxy: { ...draft, host: draft.host.trim() } })}>{c.t('Save')}</button></div>
    <div className="settings-card settings-proxy-note"><p><em>{c.t("Note: This proxy setting only affects Proxyman's own connections, such as app updates.")}</em></p><p>{c.t('To route all captured network traffic through your corporate proxy, use the External Proxy feature instead.')}</p><button className="settings-btn" onClick={() => c.openRules('externalProxy')}>{c.t('Open External Proxy Settings')}</button></div>
  </div>
}

function toolsRows(c: Ctx): RowSpec[] {
  return [
    { label: 'Copy command', group: 'Copy and export', render: () => <select aria-label={c.t('Copy command')} className="settings-field" value={c.settings.curlShell ?? 'bash'} onChange={(e) => c.onChange({ curlShell: e.target.value as AppSettings['curlShell'] })}><option value="bash">{c.t('Bash Shell')}</option><option value="powershell">{c.t('Power Shell')}</option></select> },
    preferenceSwitch(c, 'curlIncludeProxy', 'Add --proxy flag into cURL command', ''),
    { ...preferenceSwitch(c, 'appendToolHeaders', 'Append Proxyman Headers to matched flows', 'Applied for Map Local, Map Remote, and Scripting.', 'Debugging'), column: 'Headers' },
    { label: 'Request timeout', help: 'Set a Second that a Compose Request will timeout. Enter 0 to disable timeouts.', render: () => <><NumberField label={c.t('Request timeout')} value={c.settings.requestTimeoutSeconds ?? 30} save={(requestTimeoutSeconds) => c.onChange({ requestTimeoutSeconds })} /> {c.t('seconds')}</> },
    { label: 'Default path', group: 'Map Local', render: () => <div className="settings-stacked-control"><input aria-label={c.t('Default path')} className="settings-field" placeholder={c.t('Not set')} value={c.settings.mapLocalDirectory ?? ''} onChange={(e) => c.onChange({ mapLocalDirectory: e.target.value })} /><p className="settings-control-help">{c.t('Default directory to create temporary Map Local files.')}</p><button className="settings-btn" onClick={() => void api.showOpenDialog({ title: 'Select directory', properties: ['openDirectory'] }).then((p) => { if (p) c.onChange({ mapLocalDirectory: p }) }).catch((err) => toast.show({ title: 'Select directory', description: String(err), variant: 'destructive' }))}>{c.t('Select directory')}</button></div> },
    { label: 'Response delay', help: 'Simulate the delay before sending the Map Local Response.', render: () => <><NumberField label={c.t('Response delay')} value={c.settings.mapLocalDelayMs ?? 0} max={3600000} save={(mapLocalDelayMs) => c.onChange({ mapLocalDelayMs })} /> ms</> },
  ]
}

function editorDefaultRows(c: Ctx): RowSpec[] {
  const prefs = { ...DEFAULT_EDITOR_DEFAULTS, ...c.settings.editorDefaults }
  const save = (patch: Partial<typeof prefs>): void => c.onChange({ editorDefaults: { ...prefs, ...patch } })
  return [
    { label: 'Font size', group: 'Editor defaults', render: () => <NumberField label="Editor font size" value={prefs.fontSize} min={8} max={40} save={(fontSize) => save({ fontSize })} /> },
    { label: 'Tab width', render: () => <select aria-label={c.t('Tab width')} className="settings-field" value={prefs.tabSize} onChange={(e) => save({ tabSize: Number(e.target.value) })}><option value={2}>2 {c.t('Spaces')}</option><option value={4}>4 {c.t('Spaces')}</option></select> },
    { label: 'Use monospaced font', column: 'Font family', help: 'Apply to all tabs in the Request and Response panel and the main table.', render: () => <Switch label={c.t('Use monospaced font')} checked={prefs.useMonospacedFont} onToggle={useMonospacedFont => save({ useMonospacedFont })} /> },
    ...([['wordWrap', 'Word Wrap'], ['renderWhitespace', 'Show Invisibles'], ['minimap', 'Show Minimap'], ['scrollBeyondLastLine', 'Scroll Beyond The Last Line']] as const).map(([key, label], index): RowSpec => ({ label, column: index === 0 ? 'Body tab' : undefined, help: index === 3 ? 'Apply these defaults to request and response body editors.' : undefined, render: () => <Switch label={c.t(label)} checked={prefs[key]} onToggle={(value) => save({ [key]: value })} /> })),
  ]
}

function ThemeChoices({ c }: { c: Ctx }): React.JSX.Element {
  return <div className="settings-theme-choices">{(['light', 'dark'] as const).map(theme => <button type="button" key={theme} aria-label={c.t(theme === 'light' ? 'Light' : 'Dark')} aria-pressed={c.settings.theme === theme} className={'settings-theme-choice ' + theme} onClick={() => c.onChange({ theme })}><pre>HTTP/1.1 <span>OK 200</span>{'\n'}Vary: <b>Origin</b>{'\n'}Connection: close</pre><span>{c.t(theme === 'light' ? 'Light' : 'Dark')}</span></button>)}</div>
}

const BASE_SECTIONS: SectionSpec[] = [
  {
    id: 'app',
    label: 'App',
    tabs: [
      {
        id: 'general',
        label: 'General',
        rows: generalRows
      },
      {
        id: 'advance',
        label: 'Advanced',
        rows: advancedRows
      },
      {
        id: 'proxy',
        label: 'Proxy',
        rows: (c) => [{ label: '', keywords: 'Outbound proxy Enable Proxy Host Port Authentication', full: true, render: () => <OutboundProxyForm c={c} /> }]
      },
      {
        id: 'platform',
        label: 'Platform',
        rows: (c) => {
          const certOk = c.cert !== null && c.cert.installed && c.cert.trusted
          return [
            {
              label: 'Proxyman CA Certificate',
              keywords: 'certificate ca trust install windows root ssl https',
              badge: certOk ? 'enabled' : 'disabled',
              help:
                c.cert === null
                  ? 'Checking certificate state…'
                  : certOk
                    ? `Installed and trusted — ${c.cert.subject}`
                    : 'Not installed / not trusted — open the Certificate window to install it.',
              render: () => (
                <button type="button" className="settings-btn" onClick={() => c.openCert()}>
                  Open Certificate Window
                </button>
              )
            },
            {
              label: 'Client TLS Certificates',
              keywords: 'client tls certificates mutual identity per-host',
              render: () => (
                <button type="button" className="settings-btn" onClick={() => c.openRules('clientTLS')}>
                  Open…
                </button>
              )
            }
          ]
        }
      },
      {
        id: 'privacy',
        label: 'Privacy',
        rows: (c) => [
          {
            label: 'Write TLS master secrets to a key log file',
            keywords: 'tls key log sslkeylogfile wireshark decrypt privacy secrets',
            badge: c.settings.tlsKeyLogEnabled ? 'enabled' : 'disabled',
            render: () => (
              <Switch
                label="Write TLS master secrets to a key log file"
                checked={c.settings.tlsKeyLogEnabled}
                onToggle={(v) => c.onChange({ tlsKeyLogEnabled: v })}
              />
            )
          },
          {
            label: 'Key Log File',
            keywords: 'key log file path browse',
            help: 'SSLKEYLOGFILE format; point Wireshark at it to decrypt captured TLS.',
            render: () => (
              <>
                <input
                  className="settings-field mono"
                  type="text"
                  value={c.settings.tlsKeyLogPath ?? ''}
                  placeholder="D:\keys\sslkeys.log"
                  disabled={!c.settings.tlsKeyLogEnabled}
                  onChange={(e) => c.onChange({ tlsKeyLogPath: e.target.value === '' ? undefined : e.target.value })}
                />
                <button
                  type="button"
                  className="settings-btn"
                  disabled={!c.settings.tlsKeyLogEnabled}
                  onClick={() => void browseKeyLog((p) => c.onChange({ tlsKeyLogPath: p }))}
                >
                  Browse…
                </button>
              </>
            )
          }
        ]
      },
      {
        id: 'menu',
        label: 'Menu',
        rows: (c) => [
          {
            label: 'Menu Bar',
            keywords: 'menu bar proxyman file view tools diff scripting certificate setup help menubar',
            wide: true,
            help: 'Proxyman · File · View · Tools · Diff · Scripting · Certificate · Setup · Help — menus open on hover; every item mirrors its keyboard shortcut.',
            render: () => <span className="settings-menu-note">The Windows menu bar is rendered by the app itself, not a native menu.</span>
          },
          {
            label: 'Language',
            keywords: 'language english chinese locale i18n translate simplified',
            help: 'The language changes immediately and is used for every window.',
            render: () => (
              <select
                className="settings-field"
                value={c.settings.language ?? 'en'}
                onChange={(e) => c.onChange({ language: e.target.value as AppSettings['language'] })}
              >
                <option value="en">English</option>
                <option value="zh">Simplified Chinese</option>
              </select>
            )
          },
          {
            label: 'Theme',
            keywords: 'theme light dark system appearance skin',
            help: 'Light, Dark, or follow the system appearance.',
            render: () => (
              <select
                className="settings-field"
                value={c.settings.theme}
                onChange={(e) => c.onChange({ theme: e.target.value as AppSettings['theme'] })}
              >
                <option value="light">Light</option>
                <option value="dark">Dark</option>
                <option value="system">System</option>
              </select>
            )
          }
        ]
      },
      {
        id: 'appearance',
        label: 'Appearance',
        rows: (c) => [
          {
            label: 'UI Font',
            keywords: 'font ui typeface family text',
            render: () => (
              <input
                className="settings-field mono"
                type="text"
                value={c.settings.fonts?.ui ?? 'Segoe UI'}
                onChange={(e) => c.onChange({ fonts: { ui: e.target.value, mono: c.settings.fonts?.mono ?? 'Consolas' } })}
              />
            )
          },
          {
            label: 'Monospace Font',
            keywords: 'font mono monospace family code',
            render: () => (
              <input
                className="settings-field mono"
                type="text"
                value={c.settings.fonts?.mono ?? 'Consolas'}
                onChange={(e) => c.onChange({ fonts: { ui: c.settings.fonts?.ui ?? 'Segoe UI', mono: e.target.value } })}
              />
            )
          },
          {
            label: 'Table font size',
            keywords: 'table font size row height list traffic px',
            badge: 'new',
            help: 'Row height follows the font size (+20px), like Proxyman.',
            render: () => (
              <>
                <input
                  className="settings-field num"
                  type="number"
                  min={10}
                  max={30}
                  value={c.settings.tableFontSize ?? 12}
                  onChange={(e) => c.onChange({ tableFontSize: clampFontSize(Number(e.target.value)) })}
                />
                <input
                  className="settings-range"
                  type="range"
                  min={10}
                  max={30}
                  step={1}
                  value={c.settings.tableFontSize ?? 12}
                  aria-label="Table font size"
                  onChange={(e) => c.onChange({ tableFontSize: clampFontSize(Number(e.target.value)) })}
                />
                <span className="settings-unit">px</span>
              </>
            )
          },
          {
            label: 'Visible columns',
            keywords: 'columns visible table header show hide traffic',
            wide: true,
            render: () => <ColumnsGrid c={c} />
          }
        ]
      }
    ]
  },
  {
    id: 'integrations',
    label: 'Integrations',
    tabs: [
      {
        id: 'tools',
        label: 'Tools',
        rows: toolsRows
      }
    ]
  }
]

function buildSettingsSections(): typeof BASE_SECTIONS {
  const sections = BASE_SECTIONS.map(section => ({...section,tabs:section.tabs.map(tab => ({...tab}))}))
// Keep appearance controls in their owning page while retaining the existing controls.
const appTabs = sections[0].tabs
const menuPage = appTabs.find((tab) => tab.id === 'menu')!
const appearancePage = appTabs.find((tab) => tab.id === 'appearance')!
const menuRows = menuPage.rows, appearanceRows = appearancePage.rows
menuPage.rows = (c) => menuRows(c).filter((r) => !['Language', 'Theme'].includes(r.label))
appearancePage.rows = (c) => [
  ...menuRows(c).filter(r => r.label === 'Language').map(row => ({ ...row, help: undefined })),
  ...editorDefaultRows(c),
  { label: '', group: 'App theme', full: true, render: () => <ThemeChoices c={c} /> },
  { label: 'Follow system appearance', render: () => <Switch label={c.t('Follow system appearance')} checked={c.settings.theme === 'system'} onToggle={v => c.onChange({ theme: v ? 'system' : 'light' })} /> },
  { label: '', full: true, render: () => <button className="settings-btn" onClick={() => c.onChange({ theme: 'light', editorDefaults: { ...DEFAULT_EDITOR_DEFAULTS } })}>{c.t('Restore Default')}</button> },
  ...appearanceRows(c).map((row, i) => ({ ...row, group: i === 0 ? 'Fonts and table' : undefined })),
  { label: 'Editor font family', render: () => <input aria-label="Editor font family" className="settings-field" value={c.settings.editorDefaults?.fontFamily ?? DEFAULT_EDITOR_DEFAULTS.fontFamily} onChange={e => c.onChange({ editorDefaults: { ...DEFAULT_EDITOR_DEFAULTS, ...c.settings.editorDefaults, fontFamily: e.target.value } })} /> },
  { label: 'Initial editor tab', render: () => <select aria-label={c.t('Initial editor tab')} className="settings-field" value={c.settings.editorDefaults?.bodyTab ?? 'body'} onChange={e => c.onChange({ editorDefaults: { ...DEFAULT_EDITOR_DEFAULTS, ...c.settings.editorDefaults, bodyTab: e.target.value as 'body' | 'raw' } })}><option value="body">Body</option><option value="raw">Raw</option></select> }
]

// P2 pages keep their settings in the same persistent model as their owning tools.
menuPage.rows = c => [
  { label: 'Copy as cURL', group: 'Copy command', render: () => <select className="settings-field" value={c.settings.curlShell ?? 'bash'} onChange={e => c.onChange({ curlShell: e.target.value as 'bash' | 'powershell' })}><option value="bash">Bash Shell</option><option value="powershell">PowerShell</option></select> },
  { label: 'Truncation Style', render: () => <select className="settings-field" value={c.settings.truncationStyle ?? 'tail'} onChange={e => c.onChange({ truncationStyle: e.target.value as 'head' | 'tail' })}><option value="head">Head</option><option value="tail">Tail</option></select> },
  { label: 'Certificate More', group: 'Certificate', wide: true, help: 'Preview, export, or delete the root certificate. Export supports Private Key, P12, PEM and DER.', render: () => <><button className="settings-btn" onClick={c.openCert}>Preview...</button>{(['certExportP12', 'certExportPem', 'certExportDer', 'exportPrivateKey', 'certRemove'] as const).map((action, i) => <button className="settings-btn" key={action} onClick={() => c.certificateAction(action)}>{['Root Certificate as P12...', 'Root Certificate as PEM...', 'Root Certificate as DER...', 'Private Key...', 'Delete'][i]}</button>)}</> }
]
appTabs.find(tab => tab.id === 'privacy')!.rows = c => [
  { label: 'Share Analytics', group: 'Analytics', help: 'Send anonymous application usage statistics only to the reporting endpoint you configure. Captured traffic is never included.', render: () => <Switch label="Share Analytics" checked={c.settings.analyticsEnabled === true} onToggle={value => c.onChange({ analyticsEnabled: value })} /> },
  { label: 'Share Crash Reports', group: 'Crash reporting', restart: true, help: 'Opt in to app error-type reports. Captured traffic and error messages are excluded.', render: () => <Switch label="Share Crash Reports" checked={c.settings.crashReportsEnabled === true} onToggle={value => c.onChange({ crashReportsEnabled: value })} /> },
  { label: 'Reporting Endpoint', group: 'Reporting', help: 'Optional self-hosted endpoint. No analytics or crash data is sent while this is empty.', render: () => <input className="settings-field" value={c.settings.telemetryEndpoint ?? ''} placeholder="https://your-server.example.com/reports" onChange={e => c.onChange({ telemetryEndpoint: e.target.value })} /> },
  { label: '', keywords: 'Privacy Policy', full: true, render: () => <PrivacyPolicy /> }
]
const advancedPage = appTabs.find(tab => tab.id === 'advance')!, oldAdvancedRows = advancedPage.rows
advancedPage.rows = c => [...oldAdvancedRows(c), { label: 'ADB Executable', help: 'Android Platform Tools adb executable; leave empty to use adb from PATH.', render: () => <input className="settings-field" value={c.settings.adbPath ?? ''} onChange={e => c.onChange({ adbPath: e.target.value })} /> }, { label: 'Update Manifest URL', help: 'Optional update server. JSON fields: version, url, notes.', render: () => <input className="settings-field" value={c.settings.updateManifestUrl ?? ''} onChange={e => c.onChange({ updateManifestUrl: e.target.value })} /> }]

  sections[1].tabs.push({ id: 'mcp', label: 'MCP', rows: c => [{ label: '', keywords: 'MCP AI Codex Claude background headless redaction configuration', full: true, render: () => <McpPreferences onChange={c.onChange} /> }] })
  const app = sections[0], integrations = sections[1]
  const find = (id: TabId): TabSpec => [...app.tabs, ...integrations.tabs].find(tab => tab.id === id)!
  return [
    {id: 'app', label: 'App', tabs: ['general', 'appearance', 'privacy'].map(id => find(id as TabId))},
    {id: 'integrations', label: 'Integrations', tabs: ['mcp', 'tools'].map(id => find(id as TabId))},
    {id: 'proxyman', label: 'OpenProxyman', tabs: ['proxy', 'advance', 'platform', 'menu'].map(id => find(id as TabId))}
  ] as SectionSpec[]
}
const SECTIONS = buildSettingsSections()

function rowMatches(r: RowSpec, q: string, t: (key: string) => string): boolean {
  const hay = `${t(r.label)} ${r.label} ${r.keywords ?? ''} ${r.help ?? ''} ${t(r.help ?? '')} ${r.group ?? ''} ${r.column ?? ''}`.toLowerCase()
  return hay.includes(q)
}

/* ------------------------------------------------------------------ */
/* main component                                                      */
/* ------------------------------------------------------------------ */

export function SettingsWindow({
  settings,
  onChange,
  onClose,
  onOpenRules,
  onOpenCert,
  onOpenAccessControl,
  rules, onChangeRules, onOpenAdvanced, onCertificateAction
}: SettingsWindowProps): React.JSX.Element {
  const t = useT()
  const [query, setQuery] = useState('')
  const [history, setHistory] = useState<SettingsLocation[]>([{ section: 'app', tab: 'general' }])
  const [cursor, setCursor] = useState(0)
  const [launchAtStartup, setLaunchAtStartupState] = useState(false)
  const [cert, setCert] = useState<CertificateInfo | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  // startup + certificate state (async, best-effort)
  useEffect(() => {
    let alive = true
    api
      .startupGet()
      .then((on) => {
        if (alive) setLaunchAtStartupState(on)
      })
      .catch(() => {})
    api
      .certInfo()
      .then((info) => {
        if (alive) setCert(info)
      })
      .catch(() => {
        if (alive) setCert(null)
      })
    return () => {
      alive = false
    }
  }, [])

  const loc = history[cursor]

  const navigate = (next: SettingsLocation): void => {
    if (next.section === loc.section && next.tab === loc.tab) return
    setHistory((h) => [...h.slice(0, cursor + 1), next])
    setCursor(cursor + 1)
    setQuery('')
  }
  const back = (): void => {
    if (cursor > 0) setCursor(cursor - 1)
  }
  const forward = (): void => {
    if (cursor < history.length - 1) setCursor(cursor + 1)
  }

  // Ctrl+F focuses the search field; Alt+Left/Right walk the history stack
  // (re-registered every render so the handlers always see fresh state)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'f') {
        searchRef.current?.focus()
        searchRef.current?.select()
      } else if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        back()
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault()
        forward()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const openRules = (target: string): void => {
    if (onOpenRules) onOpenRules(target)
    else window.dispatchEvent(new CustomEvent('rules-open-target', { detail: target }))
  }

  const ctx: Ctx = {
    settings,
    onChange,
    t,
    launchAtStartup,
    setLaunchAtStartup: (v) => {
      setLaunchAtStartupState(v)
      void api.startupSet(v).catch(() => {})
    },
    cert,
    openRules,
    openCert: () => onOpenCert?.(),
    openAccessControl: () => onOpenAccessControl?.(),
    goTo: navigate,
    rules,
    changeRules: (patch) => onChangeRules?.(patch),
    openAdvanced: () => onOpenAdvanced?.(),
    certificateAction: (action) => onCertificateAction?.(action)
  }

  const q = query.trim().toLowerCase()
  const searching = q.length > 0

  // search spans every section/tab; group matches under "Section › Tab"
  const searchGroups: { section: SectionSpec; tab: TabSpec; rows: RowSpec[] }[] = []
  if (searching) {
    for (const s of SECTIONS) {
      for (const tab of s.tabs) {
        const rows = tab.rows(ctx).filter((r) => rowMatches(r, q, t))
        if (rows.length > 0) searchGroups.push({ section: s, tab, rows })
      }
    }
  }

  const hi: Hi = (text) => {
    const raw = query.trim()
    if (!raw) return text
    const lower = text.toLowerCase()
    const needle = raw.toLowerCase()
    const out: React.ReactNode[] = []
    let from = 0
    for (;;) {
      const at = lower.indexOf(needle, from)
      if (at < 0) {
        out.push(text.slice(from))
        break
      }
      if (at > from) out.push(text.slice(from, at))
      out.push(
        <mark key={at} className="settings-search-highlight">
          {text.slice(at, at + raw.length)}
        </mark>
      )
      from = at + raw.length
    }
    return out
  }

  const activeSection = SECTIONS.find((s) => s.id === loc.section) ?? SECTIONS[0]
  const activeTab = activeSection.tabs.find((x) => x.id === loc.tab) ?? activeSection.tabs[0]

  return (
    <ModalWindow hideHeader title="Settings" width={970} onClose={onClose}>
      <div className="settings-window">
        {/* ------------- sidebar: search + sections/tabs + nav row ------------- */}
        <div className="settings-sidebar-panel">
          <div className="settings-search-field"><SearchRegular aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              placeholder="Search (Ctrl+F)"
              value={query}
              spellCheck={false}
              aria-label="Search settings"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <nav className="settings-nav">
            {SECTIONS.map(section => <div key={section.id} className="settings-section">
              <div className="settings-section-heading">{t(section.label)}</div>
              <div className="settings-tabs">{section.tabs.map(tab => {
                const Icon = ({general:SettingsRegular, appearance:PaintBrushRegular, privacy:ShieldRegular, tools:PlugConnectedRegular, mcp:PlugConnectedRegular, proxy:GlobeRegular, advance:OptionsRegular, platform:CertificateRegular, menu:WindowRegular})[tab.id]
                const active = !searching && tab.id === loc.tab && section.id === loc.section
                return <button type="button" key={tab.id} className={'settings-tab' + (active ? ' settings-selected-tab' : '')} aria-current={active ? 'page' : undefined} onClick={() => navigate({section:section.id,tab:tab.id})}><span className={'settings-nav-icon settings-icon-' + tab.id}><Icon /></span><span className="settings-tab-label">{t(tab.label)}</span>{tab.id === 'proxy' && <span className="settings-proxy-dot" title={t('Proxy configuration')} style={{background:settings.outboundProxy?.enabled ? undefined : 'var(--text-tertiary)'}} />}</button>
              })}</div>
            </div>)}
          </nav>

        </div>

        {/* ------------- content canvas: active tab or search results ------------- */}
        <div className="settings-content-canvas settings-accent">
          <div className="settings-page-toolbar"><button type="button" aria-label="Back" title="Back (Alt+Left)" disabled={cursor === 0} onClick={back}><ChevronLeftRegular /></button><button type="button" aria-label="Forward" title="Forward (Alt+Right)" disabled={cursor >= history.length - 1} onClick={forward}><ChevronRightRegular /></button><strong>{searching ? t('Search Settings') : t(activeTab.label)}</strong><button type="button" className="settings-close" aria-label="Close Settings" onClick={onClose}><DismissRegular /></button></div>
          <div className="settings-page-scroll" key={searching ? "search" : activeTab.id}>
          {searching ? (
            searchGroups.length === 0 ? (
              <div className="settings-no-results">{t('No Results')}</div>
            ) : (
              <div className={"settings-content-panel settings-page-" + loc.tab + (loc.tab === "general" && !searching ? " settings-general" : "")}>
                {searchGroups.map((g) => (
                  <div key={`${g.section.id}/${g.tab.id}`} className="settings-search-group">
                    <div className="settings-search-group-title">
                      {t(g.section.label)} › {t(g.tab.label)}
                    </div>
                    <SettingsRows rows={g.rows} hi={hi} t={t} />
                  </div>
                ))}
              </div>
            )
          ) : (
            <div className={"settings-content-panel settings-page-" + loc.tab + (loc.tab === "general" && !searching ? " settings-general" : "")}>

              <SettingsRows rows={activeTab.rows(ctx)} hi={hi} t={t} />
            </div>
          )}
          </div>
        </div>
      </div>
    </ModalWindow>
  )
}
