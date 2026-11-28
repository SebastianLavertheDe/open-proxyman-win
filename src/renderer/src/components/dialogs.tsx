import { AndroidSetup } from './AndroidSetup'
import { AdvancedProxyOptions } from './AdvancedProxyOptions'
import type { AppSettings } from '@shared/protocol'
/* =====================================================================
   dialogs.tsx — the CB.* dialog suite (spec interactions.md §7.2/§7.4,
   gap_interactions G39/G58). Every dialog is a props-driven
   `ModalDialog` shell; all copy follows the upstream Proxyman v26.3.0
   strings (ui_spec/out/en_flat.txt, windows.* namespace). Components
   never read global stores — state comes in via props and leaves via
   callbacks; api usage is limited to i18n / clipboard / external links.

   Contents
   --------
   DialogButton                    shared button (primary/secondary/destructive)
   SocksProxySettingsDialog        CB.SOCKS_PROXY_SETTINGS        w 600
   BypassProxySettingsDialog       CB.BYPASS_PROXY_SETTINGS       w 650
   AdvanceProxySettingsDialog      CB.ADVANCE_PROXY_SETTINGS      w 620
   CommentFlowDialog               CB.COMMENT_FLOW                w 600
   PinnedDomainDialog              CB.PINNED_DOMAIN               w 500
   SetDeviceNicknameDialog         CB.SET_DEVICE_NICK_NAME        w 480
   ResetCertificateConfirmDialog   CB.RESET_CERTIFICATE           w 480
   AlertBeforeQuittingDialog       CB.ALERT_BEFORE_QUITTING       w 520
   ChangelogDialog                 CB.CHANGELOG                   w 800
   ManualSetupDialog               CB.MANUAL_SETUP                w 700
   CertificateGuideDialog          CB.CERTIFICATE_FOR_*           w 800
   ExportPrivateKeyPasswordDialog  (certificate private-key export) w 480
   ===================================================================== */
import { useEffect, useState } from 'react'
import { ModalDialog } from './ModalWindow'
import { toast } from './Toast'
import { useT } from '../utils/i18n'
import { api } from '../api'
import './dialogs.css'

/* =====================================================================
   Shared atoms
   ===================================================================== */

export type DialogButtonVariant = 'primary' | 'secondary' | 'destructive'

export function DialogButton({
  variant = 'secondary',
  busy,
  className,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: DialogButtonVariant
  /** Shows a spinner and disables the button (upstream destructive + spinner). */
  busy?: boolean
}): React.JSX.Element {
  return (
    <button type="button" className={`dlg-btn ${variant}${className ? ' ' + className : ''}`} disabled={busy || rest.disabled} {...rest}>
      {busy ? <span className="dlg-spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  )
}

/** External link rendered as an inline link; opens in the system browser. */
function ExternalLink({ url, children }: { url: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <button type="button" className="dlg-link" title={url} onClick={() => void api.shellOpenExternal(url)}>
      {children} ↗
    </button>
  )
}

/** Dark code block with a "Copy" corner button (upstream manualSetup.copyToClipboard). */
function CodeBlock({ code }: { code: string }): React.JSX.Element {
  const copy = (): void => {
    void navigator.clipboard
      .writeText(code)
      .then(() => toast.show({ title: 'Copied to Clipboard' }))
      .catch(() => toast.show({ title: 'Could not copy to Clipboard', variant: 'destructive' }))
  }
  return (
    <div className="dlg-code">
      <button type="button" className="dlg-code-copy" title="Copy to Clipboard" onClick={copy}>
        Copy
      </button>
      {code}
    </div>
  )
}

/** Numbered step row for guides. */
function Step({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <li className="dlg-step">
      <span className="dlg-step-badge" aria-hidden="true" />
      <div className="dlg-step-body">{children}</div>
    </li>
  )
}

/** Reset internal draft state whenever the dialog (re)opens. */
function useDraftReset(open: boolean, reset: () => void): void {
  useEffect(() => {
    if (open) reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
}

const DEFAULT_CHANGELOG_URL = 'https://proxyman.io/changelog'
const DOCS_BASE = 'https://docs.proxyman.com'

/* =====================================================================
   1. SOCKS Proxy Settings — CB.SOCKS_PROXY_SETTINGS (w 600)
   windows.socksProxyDialog.* — replaces the old window.alert toggle.
   ===================================================================== */

export interface SocksProxySettingsDialogProps {
  open?: boolean
  enabled: boolean
  port: number
  autoSelect?: boolean
  onSave(enabled: boolean, port: number, autoSelect: boolean): void
  onClose(): void
}

export function SocksProxySettingsDialog({ open = true, enabled, port, autoSelect = false, onSave, onClose }: SocksProxySettingsDialogProps): React.JSX.Element {
  const t = useT()
  const [auto, setAuto] = useState(autoSelect)
  const [on, setOn] = useState(enabled)
  const [portDraft, setPortDraft] = useState(String(port))
  useDraftReset(open, () => {
    setOn(enabled)
    setPortDraft(String(port))
  })

  const portValid = /^\d{1,5}$/.test(portDraft) && Number(portDraft) >= 1 && Number(portDraft) <= 65535

  return (
    <ModalDialog title={t('SOCKS Proxy')} size="sm" open={open} onClose={onClose}>
      <div className="dlg-section">
        <label className="dlg-switch-row">
          <span className="dlg-switch">
            <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
            <span className="dlg-switch-track" />
          </span>
          <span className="dlg-label">{t('Enable SOCKS Proxy')}</span>
        </label>
        <div className="dlg-help">{t('Compatible with SOCKS 5')}</div>
      </div>

      <div className="dlg-section">
        <span className="dlg-label">{t('SOCKS Proxy Port:')}</span>
        <input
          className="dlg-input"
          style={{ maxWidth: 180 }}
          value={portDraft}
          inputMode="numeric"
          disabled={!on}
          onChange={(e) => setPortDraft(e.target.value.replace(/[^\d]/g, ''))}
        />
        {!portValid && on ? (
          <div className="dlg-error">{t('This port is occupied! Please select different port.')}</div>
        ) : (
          <div className="dlg-help">{t("Proxyman will choose an available port if it's occupied.")}</div>
        )}
      </div>

      <div className="dlg-section">
        <div className="dlg-help">
          {t('Listens on the same host as the HTTP proxy and forwards CONNECT tunnels, so tools that only speak SOCKS 5 still appear in the traffic list.')}
        </div>
      </div>

      <label className="dlg-checkbox-row"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />Auto select available port</label>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
        <DialogButton
          variant="primary"
          disabled={on && !portValid}
          onClick={() => { void (auto ? api.availablePort(Number(portDraft)) : Promise.resolve(Number(portDraft))).then(chosen => { onSave(on, chosen, auto); onClose() }) }}
        >
          {t('Done')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   2. Bypass Proxy Settings — CB.BYPASS_PROXY_SETTINGS (w 650)
   windows.bypassProxySettings.* — inherits rules.bypassHosts semantics;
   the host list is passed in via props and saved through onSave.
   ===================================================================== */

export interface BypassProxySettingsDialogProps {
  open?: boolean
  /** Current bypass list (rules.bypassHosts); one pattern per entry. */
  hosts: string[]
  /** Receives the edited list, one wildcard pattern per entry. */
  onSave(hosts: string[]): void
  onClose(): void
}

export function BypassProxySettingsDialog({ open = true, hosts, onSave, onClose }: BypassProxySettingsDialogProps): React.JSX.Element {
  const t = useT()
  const [draft, setDraft] = useState(hosts.join('\n'))
  useDraftReset(open, () => setDraft(hosts.join('\n')))

  const parsed = draft
    .split(/[,\n]/)
    .map((h) => h.trim())
    .filter((h) => h.length > 0)

  return (
    <ModalDialog title={t('Bypass Proxy Settings')} size="lg" open={open} onClose={onClose}>
      <div className="dlg-section">
        <span className="dlg-label">{t('Bypass Proxy Settings for these List & Domain:')}</span>
        <textarea
          className="dlg-textarea"
          value={draft}
          spellCheck={false}
          placeholder={'localhost\nmydomain.com\n*.api.com'}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="dlg-help">{t('Support Wildcard (* and ?).')}</div>
        <div className="dlg-help">
          {t('Bypassed hosts skip the Proxyman proxy when overriding the system proxy.')}
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={() => setDraft('dns.google, one.one.one.one, beacons.gvt2.com, beacons2.gvt2.com, ocsp.digicert.com')}>{t('Reset to Default')}</DialogButton>
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
        <DialogButton variant="primary" onClick={() => onSave(parsed)}>
          {t('Done')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   3. Advance Proxy Settings — CB.ADVANCE_PROXY_SETTINGS (w 620)
   windows.advanceProxySettings.* — ports / HTTP-2 are props-driven;
   other advanced tools are reachable via entry-point callbacks.
   ===================================================================== */

export interface AdvanceProxySettingsPatch {
  httpPort?: number
  socksPort?: number
  useHttp2?: boolean
}

export interface AdvanceProxySettingsDialogProps {
  settings?: AppSettings
  onChangeSettings?(patch: Partial<AppSettings>): void
  open?: boolean
  httpPort: number
  socksPort?: number
  useHttp2: boolean
  onPatch(patch: AdvanceProxySettingsPatch): void
  /** Entry hint: opens the SOCKS Proxy Settings dialog. */
  onOpenSocksSettings?(): void
  /** Entry hint: opens the External Proxy Settings dialog. */
  onOpenExternalProxySettings?(): void
  onClose(): void
}

export function AdvanceProxySettingsDialog({
  settings, onChangeSettings,
  open = true,
  httpPort,
  socksPort,
  useHttp2,
  onPatch,
  onOpenSocksSettings,
  onOpenExternalProxySettings,
  onClose
}: AdvanceProxySettingsDialogProps): React.JSX.Element {
  const t = useT()
  const [httpDraft, setHttpDraft] = useState(String(httpPort))
  const [socksDraft, setSocksDraft] = useState(socksPort != null ? String(socksPort) : '')
  const [h2, setH2] = useState(useHttp2)
  useDraftReset(open, () => {
    setHttpDraft(String(httpPort))
    setSocksDraft(socksPort != null ? String(socksPort) : '')
    setH2(useHttp2)
  })

  const validPort = (v: string): boolean => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535
  const httpValid = validPort(httpDraft)
  const socksValid = socksDraft === '' || validPort(socksDraft)

  return (
    <ModalDialog title={t('Advance Proxy Settings')} size="md" open={open} onClose={onClose}>
      {settings && onChangeSettings && <AdvancedProxyOptions settings={settings} onChange={onChangeSettings} />}
      <div className="dlg-section">
        <span className="dlg-label">{t('Port Number:')}</span>
        <div className="dlg-rows">
          <span className="dlg-help">{t('Proxy port')}</span>
          <input
            className="dlg-input"
            style={{ maxWidth: 180 }}
            inputMode="numeric"
            aria-label="HTTP proxy port"
            value={httpDraft}
            onChange={(e) => setHttpDraft(e.target.value.replace(/[^\d]/g, ''))}
          />
          <span className="dlg-help">{t('SOCKS Proxy Server')}</span>
          <input
            className="dlg-input"
            style={{ maxWidth: 180 }}
            inputMode="numeric"
            placeholder={t('Auto select available port')}
            aria-label="SOCKS proxy port"
            value={socksDraft}
            onChange={(e) => setSocksDraft(e.target.value.replace(/[^\d]/g, ''))}
          />
        </div>
        {!httpValid ? <div className="dlg-error">{t('The port number must be between 1 and 65535.')}</div> : null}
        {!socksValid ? <div className="dlg-error">{t('The port number must be between 1 and 65535.')}</div> : null}
      </div>

      <div className="dlg-section">
        <label className="dlg-checkbox-row">
          <input type="checkbox" checked={h2} onChange={(e) => setH2(e.target.checked)} />
          <span>{t('Use HTTP/2')}</span>
        </label>
        <div className="dlg-help">{t('Proxyman prefers HTTP/2 and falls back to HTTP/1.1. Changing this closes all alive connections.')}</div>
      </div>

      <div className="dlg-section">
        <span className="dlg-label">{t('Advanced:')}</span>
        <div className="dlg-help">{t('Other advanced proxy tools are available from their own dialogs.')}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
          {onOpenSocksSettings ? (
            <button type="button" className="dlg-link" onClick={onOpenSocksSettings}>
              {t('SOCKS Proxy Settings...')} ↗
            </button>
          ) : null}
          {onOpenExternalProxySettings ? (
            <button type="button" className="dlg-link" onClick={onOpenExternalProxySettings}>
              {t('External Proxy Settings...')} ↗
            </button>
          ) : null}
          {!onOpenSocksSettings && !onOpenExternalProxySettings ? (
            <div className="dlg-help">
              {t('SOCKS Proxy Settings...')} / {t('External Proxy Settings...')}
            </div>
          ) : null}
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
        <DialogButton
          variant="primary"
          disabled={!httpValid || !socksValid}
          onClick={() =>
            onPatch({
              httpPort: Number(httpDraft),
              socksPort: socksDraft === '' ? undefined : Number(socksDraft),
              useHttp2: h2
            })
          }
        >
          {t('Done')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   4. Comment Flow — CB.COMMENT_FLOW (w 600)
   windows.commentFlow.* — replaces the old window.prompt flow.
   ===================================================================== */

export interface CommentFlowDialogProps {
  open?: boolean
  /** Existing comment of the selected request (empty = none). */
  initialComment?: string
  /** What the comment is attached to, e.g. `GET api.com` or `2 selected Requests`. */
  target?: string
  onSave(text: string): void
  /** Present only when the request already has a comment. */
  onDeleteComment?(): void
  onClose(): void
}

export function CommentFlowDialog({
  open = true,
  initialComment = '',
  target,
  onSave,
  onDeleteComment,
  onClose
}: CommentFlowDialogProps): React.JSX.Element {
  const t = useT()
  const [draft, setDraft] = useState(initialComment)
  useDraftReset(open, () => setDraft(initialComment))

  return (
    <ModalDialog title={t('Add Comment...')} width={600} open={open} onClose={onClose}>
      <div className="dlg-section">
        {target ? (
          <div className="dlg-help">
            {t('Add Comment')} → {target}
          </div>
        ) : null}
        <textarea
          className="dlg-textarea"
          autoFocus
          value={draft}
          placeholder={t('Click to Add Comment...')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              onSave(draft)
            }
          }}
        />
        <div className="dlg-help">{t('Add (Ctrl ⏎)')} · {t('Cancel (ESC)')}</div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 16 }}>
        {onDeleteComment && initialComment ? (
          <DialogButton variant="destructive" onClick={() => onDeleteComment()}>
            {t('Delete Comment')}
          </DialogButton>
        ) : null}
        <span className="dlg-footer-space" />
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
        <DialogButton variant="primary" onClick={() => onSave(draft)}>
          {t('Save')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   5. Pinned Domains — CB.PINNED_DOMAIN (w 500)
   windows.pinnedDomain.* — list ownership stays with the caller
   (upstream keeps it in localStorage).
   ===================================================================== */

export interface PinnedDomainDialogProps {
  open?: boolean
  /** Currently pinned domains (wildcards allowed). */
  domains: string[]
  /** Add a domain; return an error string to keep the dialog open and show it. */
  onAdd(domain: string): void | string
  onRemove(domain: string): void
  onClose(): void
}

export function PinnedDomainDialog({ open = true, domains, onAdd, onRemove, onClose }: PinnedDomainDialogProps): React.JSX.Element {
  const t = useT()
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  useDraftReset(open, () => {
    setDraft('')
    setError(null)
  })

  const add = (): void => {
    const domain = draft.trim()
    if (!domain) return
    if (domains.some((d) => d.toLowerCase() === domain.toLowerCase())) {
      setError(t('The domain is already pinned.'))
      return
    }
    const result = onAdd(domain)
    if (typeof result === 'string') {
      setError(result)
      return
    }
    setDraft('')
    setError(null)
    onClose()
  }

  return (
    <ModalDialog title={t('Pinned Domains')} width={500} open={open} onClose={onClose}>
      <div className="dlg-section">
        <span className="dlg-label">{t('Add Domain')}</span>
        <div className="dlg-add-row">
          <input
            className="dlg-input"
            autoFocus
            value={draft}
            placeholder="api.mydomain.com"
            onChange={(e) => {
              setDraft(e.target.value)
              setError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                add()
              }
            }}
          />
          <DialogButton onClick={add}>{t('Add')}</DialogButton>
        </div>
        {error ? <div className="dlg-error">{error}</div> : <div className="dlg-help">{t('Only Host: without Port, Path and Query')}</div>}
        <div className="dlg-help">{t('Support wildcard: * and ?')}</div>
      </div>

      <div className="dlg-section">
        <div className="dlg-list">
          {domains.length === 0 ? (
            <div className="dlg-list-empty">{t('No pinned domains yet')}</div>
          ) : (
            domains.map((d) => (
              <div key={d} className="dlg-list-row">
                <span>{d}</span>
                <button type="button" className="dlg-list-remove" title={t('Remove')} onClick={() => onRemove(d)}>
                  ✕
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   6. Set Device Nickname — CB.SET_DEVICE_NICK_NAME (w 480)
   windows.setDeviceNickName.*
   ===================================================================== */

export interface SetDeviceNicknameDialogProps {
  open?: boolean
  initialNickname?: string
  /** All nicknames already in use (for the duplicate check). */
  usedNicknames?: string[]
  onSave(nickname: string): void
  onClose(): void
}

export function SetDeviceNicknameDialog({
  open = true,
  initialNickname = '',
  usedNicknames = [],
  onSave,
  onClose
}: SetDeviceNicknameDialogProps): React.JSX.Element {
  const t = useT()
  const [draft, setDraft] = useState(initialNickname)
  useDraftReset(open, () => setDraft(initialNickname))

  const trimmed = draft.trim()
  const duplicated =
    usedNicknames.some((n) => n.toLowerCase() === trimmed.toLowerCase()) &&
    trimmed.toLowerCase() !== initialNickname.trim().toLowerCase()

  return (
    <ModalDialog title={t('Set Device Nickname')} width={480} open={open} onClose={onClose}>
      <div className="dlg-section">
        <span className="dlg-label">{t('Device Nickname')}</span>
        <input
          className="dlg-input"
          autoFocus
          value={draft}
          placeholder="iPhone of Alice"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && trimmed && !duplicated) {
              e.preventDefault()
              onSave(trimmed)
            }
          }}
        />
        {duplicated ? (
          <div className="dlg-error">{t('The Nickname is already in use.')}</div>
        ) : (
          <div className="dlg-help">{t('Give the device a readable name to find it in the tree sidebar.')}</div>
        )}
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
        <DialogButton variant="primary" disabled={!trimmed || duplicated} onClick={() => onSave(trimmed)}>
          {t('Save')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   7. Reset Certificate confirm — CB.RESET_CERTIFICATE (w 480)
   windows.resetCertificate.* — the destructive confirm that used to be
   missing (certRemove fired without asking).
   ===================================================================== */

export interface ResetCertificateConfirmDialogProps {
  open?: boolean
  /** Shows the spinner on the Yes button while the reset runs. */
  busy?: boolean
  onConfirm(): void
  onClose(): void
}

export function ResetCertificateConfirmDialog({
  open = true,
  busy,
  onConfirm,
  onClose
}: ResetCertificateConfirmDialogProps): React.JSX.Element {
  const t = useT()
  return (
    <ModalDialog title={t('Reset all Proxyman Certificate')} width={480} open={open} onClose={busy ? () => undefined : onClose}>
      <div className="dlg-section">
        <div style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--text)' }}>
          {t('Are you sure to reset all Proxyman Certificates? Clients must trust the new certificate to keep HTTPS working.')}
        </div>
        <div className="dlg-help">{t('This action could not be reverted')}</div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onClose} disabled={busy}>
          {t('Cancel')}
        </DialogButton>
        <DialogButton variant="destructive" busy={busy} onClick={onConfirm}>
          {t(busy ? 'Please wait...' : 'Reset')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   8. Alert Before Quitting — CB.ALERT_BEFORE_QUITTING (w 520)
   windows.alertBeforeQuitting.* — shown when quitting while the Windows
   system proxy is overridden.
   ===================================================================== */

export interface AlertBeforeQuittingDialogProps {
  open?: boolean
  /** Controlled checkbox; omit both to hide the row. */
  dontAskAgain?: boolean
  onDontAskAgainChange?(next: boolean): void
  onQuit(): void
  onCancel(): void
}

export function AlertBeforeQuittingDialog({
  open = true,
  dontAskAgain,
  onDontAskAgainChange,
  onQuit,
  onCancel
}: AlertBeforeQuittingDialogProps): React.JSX.Element {
  const t = useT()
  return (
    <ModalDialog title={t('Quit Proxyman?')} width={520} open={open} onClose={onCancel}>
      <div className="dlg-section">
        <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text)' }}>
          {t('Your recording Request/Response data will be lost.')}
        </div>
        {dontAskAgain !== undefined && onDontAskAgainChange ? (
          <label className="dlg-checkbox-row">
            <input type="checkbox" checked={dontAskAgain} onChange={(e) => onDontAskAgainChange(e.target.checked)} />
            <span>{t("Don't ask again")}</span>
          </label>
        ) : null}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onCancel}>{t('Cancel')}</DialogButton>
        <DialogButton variant="primary" onClick={onQuit}>
          {t('Quit')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   9. Changelogs — CB.CHANGELOG (w 800)
   windows.appChangelog.* — fetches `url` (markdown) and renders it as
   plain text; falls back to the version card with an online link.
   ===================================================================== */

export interface ChangelogDialogProps {
  open?: boolean
  /** App version, e.g. `26.3.0`. */
  version: string
  /** URL of a markdown changelog file to render. */
  url?: string
  /** Fallback/online target for `Open Changelogs Online`. */
  onlineUrl?: string
  onClose(): void
}

export function ChangelogDialog({ open = true, version, url, onlineUrl, onClose }: ChangelogDialogProps): React.JSX.Element {
  const t = useT()
  const [state, setState] = useState<{ status: 'loading' | 'loaded' | 'failed'; text: string }>({ status: 'loading', text: '' })

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setState({ status: url ? 'loading' : 'failed', text: '' })
    if (url) {
      fetch(url)
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
        .then((text) => {
          if (!cancelled) setState({ status: 'loaded', text })
        })
        .catch(() => {
          if (!cancelled) setState({ status: 'failed', text: '' })
        })
    }
    return () => {
      cancelled = true
    }
  }, [open, url])

  return (
    <ModalDialog title={t('Changelogs')} size="xxl" open={open} onClose={onClose}>
      {state.status === 'loading' ? (
        <div className="dlg-help">{t('Please wait...')}</div>
      ) : state.status === 'loaded' ? (
        <div className="dlg-section">
          <div className="dlg-help">
            {t('Version')} {version}
          </div>
          <pre className="dlg-pre">{state.text}</pre>
        </div>
      ) : (
        <div className="dlg-section">
          <div className="dlg-empty-card">
            <span className="dlg-version">
              {t('Version')} {version}
            </span>
            <span>{t('Could not load the changelog.')}</span>
            <DialogButton onClick={() => void api.shellOpenExternal(onlineUrl ?? DEFAULT_CHANGELOG_URL)}>
              {t('Open Changelogs Online')}
            </DialogButton>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        {state.status === 'loaded' ? (
          <DialogButton
            onClick={() => {
              void navigator.clipboard
                .writeText(state.text)
                .then(() => toast.show({ title: 'Copied to Clipboard' }))
                .catch(() => toast.show({ title: 'Could not copy to Clipboard', variant: 'destructive' }))
            }}
          >
            {t('Copy')}
          </DialogButton>
        ) : null}
        <DialogButton variant="primary" onClick={onClose}>
          {t('Close')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   10. Manual Setup — CB.MANUAL_SETUP (w 700)
   windows.manualSetup.* — NodeJS / Python / Ruby / HTTP Clients snippets
   pointing NODE_EXTRA_CA_CERTS / verify= / SSL_CERT_FILE / --cacert at
   the exported Proxyman CA PEM.
   ===================================================================== */

export interface ManualSetupDialogProps {
  open?: boolean
  /** Where the HTTP proxy listens (shown in the header hint). */
  proxyHost?: string
  proxyPort?: number
  /** Export the Proxyman CA as PEM (upstream Certificate → Export PEM). */
  onExportPem?(): void
  onClose(): void
}

export function ManualSetupDialog({ open = true, proxyHost = '127.0.0.1', proxyPort = 9090, onExportPem, onClose }: ManualSetupDialogProps): React.JSX.Element {
  const t = useT()
  const pem = '/path/to/ProxymanCA.pem'

  return (
    <ModalDialog title={t('Manual Setup')} size="xl" open={open} onClose={onClose}>
      <div className="dlg-section">
        <div className="dlg-help">{t('Automatic capture traffic from NodeJS, Python, Ruby, Golang, Terminal, etc')}</div>
        <div className="dlg-help">
          {t('Config with the following info:')} <b>
            HTTP {proxyHost}:{proxyPort}
          </b>{' '}
          — {t('Safe. Work on your current session, not affect your OS')}
        </div>
        <div>
          {t('Step 0 —')}{' '}
          {onExportPem ? (
            <button type="button" className="dlg-link" onClick={onExportPem}>
              {t('Export PEM...')}
            </button>
          ) : (
            <span className="dlg-help">{t('Export the Proxyman CA certificate as PEM first (Certificate → Export PEM).')}</span>
          )}
        </div>
      </div>

      <div className="dlg-section">
        <span className="dlg-label">NodeJS</span>
        <div className="dlg-help">{t('Copy & Paste the following command line to your Terminal app')}</div>
        <CodeBlock code={`export NODE_EXTRA_CA_CERTS=${pem}`} />
      </div>

      <div className="dlg-section">
        <span className="dlg-label">Python</span>
        <CodeBlock code={`import certifi\nimport requests\n\nproxies = {"http": "http://${proxyHost}:${proxyPort}", "https": "http://${proxyHost}:${proxyPort}"}\nr = requests.get("https://example.com", proxies=proxies, verify=certifi.where().replace("certifi", "ProxymanCA.pem"))`} />
        <div className="dlg-help">{t('Or point the verify= parameter at the exported PEM:')} <code>requests.get(url, verify='{pem}')</code></div>
      </div>

      <div className="dlg-section">
        <span className="dlg-label">Ruby</span>
        <CodeBlock code={`export SSL_CERT_FILE=${pem}`} />
      </div>

      <div className="dlg-section">
        <span className="dlg-label">{t('HTTP Clients')}</span>
        <CodeBlock code={`curl --cacert ${pem} --proxy http://${proxyHost}:${proxyPort} https://example.com`} />
        <div className="dlg-help">cURL · httpie · wget — <code>--cacert {pem}</code></div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', marginTop: 16 }}>
        <ExternalLink url={`${DOCS_BASE}/how-to-debug-https/manual-setup.html`}>{t('Setup Guide — docs.proxyman.com')}</ExternalLink>
        <span className="dlg-footer-space" />
        <DialogButton variant="primary" onClick={onClose}>
          {t('Done')} ✓
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   11. Certificate Guide — CB.CERTIFICATE_FOR_* (w 800)
   windows.installCertificateIosDevice.* — 4 tabs: iOS physical devices,
   Android physical devices, Android Emulators, Developments.
   ===================================================================== */

export type CertificateGuideTab = 'ios' | 'android' | 'androidEmulator' | 'dev'

export interface CertificateGuideDialogProps {
  open?: boolean
  /** Active tab (controlled). */
  tab: CertificateGuideTab
  onTabChange?(tab: CertificateGuideTab): void
  /** Machine LAN address + proxy port shown in the steps. */
  host?: string
  port?: number
  onExportPem?(): void
  onClose(): void
}

const GUIDE_TABS: { id: CertificateGuideTab; label: string }[] = [
  { id: 'ios', label: 'iOS Physical Devices' },
  { id: 'android', label: 'Android Physical Devices' },
  { id: 'androidEmulator', label: 'Android Emulators' },
  { id: 'dev', label: 'Developments' }
]

const DEV_LINKS: { label: string; url: string }[] = [
  { label: 'HTTP Clients (cURL, httpie, wget)', url: `${DOCS_BASE}/how-to-debug-https/manual-setup.html` },
  { label: 'Docker', url: `${DOCS_BASE}/how-to-debug-https/docker.html` },
  { label: 'React Native', url: `${DOCS_BASE}/how-to-debug-https/react-native.html` },
  { label: 'Flutter', url: `${DOCS_BASE}/how-to-debug-https/flutter.html` },
  { label: 'Python', url: `${DOCS_BASE}/how-to-debug-https/manual-setup.html` },
  { label: 'Ruby', url: `${DOCS_BASE}/how-to-debug-https/manual-setup.html` },
  { label: 'VPN (iOS/Android simulators over VPN)', url: `${DOCS_BASE}/how-to-debug-https/simulator-vpn.html` }
]

export function CertificateGuideDialog({
  open = true,
  tab,
  onTabChange,
  host = '192.168.1.10',
  port = 9090,
  onExportPem,
  onClose
}: CertificateGuideDialogProps): React.JSX.Element {
  const t = useT()
  const server = `${host}:${port}`

  return (
    <ModalDialog title={t('Install Certificate on Remote Devices')} size="xxl" open={open} onClose={onClose}>
      <div className="dlg-tabs" role="tablist">
        {GUIDE_TABS.map((tabDef) => (
          <button
            key={tabDef.id}
            type="button"
            role="tab"
            aria-selected={tab === tabDef.id}
            className={`dlg-tab${tab === tabDef.id ? ' active' : ''}`}
            onClick={() => onTabChange?.(tabDef.id)}
          >
            {tabDef.label}
          </button>
        ))}
      </div>

      <div className="dlg-help" style={{ marginBottom: 12 }}>
        {t('Make sure to turn OFF all VPNs from your Machine and')} {t('Config with the following info:')} <b>{server}</b>
        {onExportPem ? (
          <>
            {' · '}
            <button type="button" className="dlg-link" onClick={onExportPem}>
              {t('Export PEM...')}
            </button>
          </>
        ) : null}
      </div>

      {tab === 'ios' && (
        <ol className="dlg-steps">
          <Step>
            <b>{t('Config WiFi Proxy on')} </b>
            {t('Open Setting app')} → <b>Wi-Fi</b> → {t('Select current WiFi')} → <b>{t('Configure Proxy > Manual')}</b> →{' '}
            {t('Server:')} <b>{host}</b>, {t('Port:')} <b>{port}</b>
          </Step>
          <Step>
            <b>{t('Install Root Certificate')} </b>
            {t('Open Incognito Browser Tab →')} <b>man.proxyman.io</b> — {t('Safari will request your permission to install the "Proxyman CA" certificate.')}{' '}
            {t('Let install the "Proxyman CA" certificate and Select VPN and App Section')}
          </Step>
          <Step>
            <b>{t('Trust Proxyman CA Certificate')} </b>
            {t('Open Setting app')} → <b>General</b> → <b>About</b> → <b>{t('Certificate Trust Settings')}</b> → {t('Switch ON')}{' '}
            <b>Proxyman CA</b>. {t('Make sure you turn OFF the certificate when you are not using Proxyman to debug.')}
          </Step>
        </ol>
      )}

      {tab === 'android' && (
        <ol className="dlg-steps">
          <Step>
            <b>{t('Config WiFi Proxy on')} </b>
            Settings → <b>Network &amp; Internet</b> → <b>Wi-Fi</b> → <b>long-press</b> the current network → <b>Modify</b> → <b>Advanced</b> →{' '}
            <b>Proxy → Manual</b> → {t('Server:')} <b>{host}</b>, {t('Port:')} <b>{port}</b>
          </Step>
          <Step>
            <b>{t('Install Root Certificate')} </b>
            Open the browser and visit <b>man.proxyman.io</b> to download the Proxyman CA certificate (If you could not download the certificate, please read
            the Troubleshooting Page).
          </Step>
          <Step>
            <b>Install the CA certificate </b>
            Settings → <b>Security</b> → <b>More security settings</b> → <b>Encryption &amp; credentials</b> → <b>Install a certificate → CA certificate</b>{' '}
            → pick the downloaded <b>Proxyman CA</b> file. (Android 7+ apps must opt into user certificates via <code>networkSecurityConfig</code>.)
          </Step>
        </ol>
      )}

      {tab === 'androidEmulator' && <AndroidSetup port={port} />}
      {tab === 'androidEmulator' && (
        <ol className="dlg-steps">
          <Step>
            <b>{t('Configure Proxy')} </b>
            In the running emulator, open <b>Extended Controls</b> (⋯ in the emulator toolbar) → <b>Settings</b> → <b>Proxy</b> → select <b>Manual</b> →{' '}
            {t('Server:')} <b>{host}</b>, {t('Port:')} <b>{port}</b> → <b>Apply</b>.
          </Step>
          <Step>
            <b>{t('Install Root Certificate')} </b>
            With the proxy active, open the browser in the emulator and download the certificate from <b>man.proxyman.io</b>, then install it as a CA
            certificate from Settings → Security.
          </Step>
          <Step>
            <b>Relaunch your app from Android Studio to apply the changes and start debugging.</b>
          </Step>
        </ol>
      )}

      {tab === 'dev' && (
        <div className="dlg-section">
          <div className="dlg-help" style={{ marginBottom: 8 }}>
            {t('Automatic capture traffic from NodeJS, Python, Ruby, Golang, Terminal, etc')}
          </div>
          <div className="dlg-link-list">
            {DEV_LINKS.map((l) => (
              <ExternalLink key={l.label} url={l.url}>
                {l.label}
              </ExternalLink>
            ))}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
        <DialogButton variant="primary" onClick={onClose}>
          {t('Done')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}

/* =====================================================================
   12. Export Private Key password — certificate .p12 export helper (w 480)
   ===================================================================== */

export interface ExportPrivateKeyPasswordDialogProps {
  open?: boolean
  /** Label above the input (e.g. the host being exported). */
  targetLabel?: string
  /** Called with the password; dialog stays open if it returns an error string. */
  onExport(password: string): void | string
  onClose(): void
}

export function ExportPrivateKeyPasswordDialog({
  open = true,
  targetLabel,
  onExport,
  onClose
}: ExportPrivateKeyPasswordDialogProps): React.JSX.Element {
  const t = useT()
  const [password, setPassword] = useState('')
  useDraftReset(open, () => setPassword(''))

  const submit = (): void => {
    const result = onExport(password)
    if (typeof result === 'string') return
    onClose()
  }

  return (
    <ModalDialog title={t('Export Private Key')} width={480} open={open} onClose={onClose}>
      <div className="dlg-section">
        {targetLabel ? (
          <div className="dlg-help">
            {t('Target:')} <b>{targetLabel}</b>
          </div>
        ) : null}
        <span className="dlg-label">{t('Password')}</span>
        <input
          className="dlg-input"
          autoFocus
          type="password"
          value={password}
          placeholder={t('Password to protect the exported file')}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && password) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="dlg-help">{t('Use this password when importing the .p12 file on the client.')}</div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <DialogButton onClick={onClose}>{t('Cancel')}</DialogButton>
        <DialogButton variant="primary" disabled={!password} onClick={submit}>
          {t('Export')}
        </DialogButton>
      </div>
    </ModalDialog>
  )
}
