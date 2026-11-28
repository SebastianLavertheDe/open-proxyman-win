import { showError, withProgress } from './P2Dialogs'
import type { AppSettings } from '@shared/protocol'
// Certificate window (Proxyman three-tab layout): Root (default vs custom
// CA), Custom Certificates (per-host certs presented during MITM) and Client
// (client TLS identities).
import { useCallback, useEffect, useState } from 'react'
import { ModalWindow } from './ModalWindow'
import { api } from '../api'
import type { CertificateInfo, ClientTLSIdentity, CustomHostCertificate, CustomCertificatesState } from '../../../shared/protocol'
import './CertificateWindow.css'
import { ClientCertificates } from './ClientCertificates'
import { ContextMenu, type CtxMenuEntry } from './ContextMenu'

export interface CertificateWindowProps {
  settings?: AppSettings
  onChangeSettings?(patch: Partial<AppSettings>): void
  onClose(): void
  clientTLS?: ClientTLSIdentity[]
  initialTab?: CertTab
  onChangeClientTLS?(identities: ClientTLSIdentity[]): void
}

type CertAction = 'install' | 'remove' | 'export'
type CertTab = 'root' | 'custom' | 'client'
type ImportMode = 'p12' | 'pemder'

interface ParsedCert {
  subject: string
  issuer?: string
  notBefore: number
  notAfter: number
  fingerprintSha256: string
}

export function CertificateWindow({ settings, onChangeSettings, onClose, clientTLS = [], initialTab, onChangeClientTLS }: CertificateWindowProps): React.JSX.Element {
  const [info, setInfo] = useState<CertificateInfo | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<CertTab>(initialTab ?? 'root')
  const [custom, setCustom] = useState<CustomCertificatesState | null>(null)
  const [preview, setPreview] = useState<ParsedCert | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: CtxMenuEntry[] } | null>(null)
  const [dialog, setDialog] = useState<{ target: 'root' | 'host'; mode: ImportMode; host: string; port: string; password: string; editing?: CustomHostCertificate } | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setInfo(await api.certInfo())
    } catch {
      setInfo(null)
    }
    try {
      setCustom(await api.certCustomState())
    } catch {
      setCustom(null)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const runAction = async (kind: CertAction): Promise<void> => {
    setBusy(true)
    setMessage('')
    try {
      const res =
        kind === 'install' ? await withProgress('Installing Certificate...', () => api.certInstall()) : kind === 'remove' ? await api.certRemove() : await api.certExport()
      setMessage(`${res.ok ? 'Success' : 'Failed'}: ${res.message}`)
      if (!res.ok && kind === 'install') showError('Could Not Install Certificate', res.message, 'https://docs.proxyman.com/getting-started/install-certificate')
    } catch (err) {
      setMessage(`Failed: ${err instanceof Error ? err.message : String(err)}`)
      if (kind === 'install') showError('Could Not Install Certificate', String(err), 'https://docs.proxyman.com/getting-started/install-certificate')
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  const exportAs = async (fmt: 'pem' | 'p12' | 'der'): Promise<void> => {
    setBusy(true)
    setMessage('')
    try {
      const res = await api.certExportFormat(fmt)
      setMessage(`${res.ok ? 'Exported' : 'Failed'}: ${res.message}`)
    } catch (err) {
      setMessage(`Failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  /** Pick one certificate file via the shared open dialog. */
  const pickFile = async (title: string, extensions: string[]): Promise<string | null> => {
    const res = await api.openData({ title, extensions })
    if (!res || !res.base64) return null
    return res.base64
  }

  const submitImport = async (): Promise<void> => {
    if (!dialog) return
    setBusy(true)
    setMessage('')
    try {
      const certBase64 = await pickFile(dialog.mode === 'p12' ? 'Import P12 Certificate' : 'Certificate Importer', dialog.mode === 'p12' ? ['p12', 'pfx'] : ['pem', 'crt', 'cer', 'der'])
      if (!certBase64) {
        setDialog(null)
        return
      }
      let keyBase64: string | null = null
      if (dialog.mode === 'pemder') {
        keyBase64 = await pickFile('Private Key', ['pem', 'key'])
        if (!keyBase64) {
          setMessage('Failed: A private key file is required')
          return
        }
      }
      if (dialog.target === 'root') {
        const res = await api.certImportRoot({ mode: dialog.mode, certBase64, keyBase64: keyBase64 ?? undefined, password: dialog.password || undefined })
        setMessage(res.ok ? 'Custom Root Certificate imported. It now signs the leaf certificates.' : `Failed: ${res.message}`)
      } else {
        const host = dialog.host.trim()
        const port = parseInt(dialog.port, 10)
        if (!host || !Number.isFinite(port)) {
          setMessage('Failed: Host is required')
          return
        }
        const res = await api.certImportCustom({ host, port, mode: dialog.mode, certBase64, keyBase64: keyBase64 ?? undefined, password: dialog.password || undefined })
        setMessage(res.ok ? `Custom certificate imported for ${host}:${port}` : `Failed: ${res.message}`)
      }
      setDialog(null)
    } catch (err) {
      setMessage(`Failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  const removeRoot = async (): Promise<void> => {
    setBusy(true)
    try {
      await api.certRemoveRoot()
      setMessage('Custom Root Certificate removed; the default Proxyman CA is used again.')
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  const removeCustom = async (id: string): Promise<void> => {
    if (!window.confirm('Delete this certificate? This action cannot be reverted.')) return
    setBusy(true)
    try {
      await api.certRemoveCustom(id)
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  const fmtDate = (ms: number): string => new Date(ms).toLocaleString()

  const infoRows = (cert: { subject: string; issuer?: string; notBefore: number; notAfter: number; fingerprintSha256: string }): React.JSX.Element => (
    <div className="cw-fields">
      <span className="cw-flabel">Subject</span>
      <span className="cw-fvalue">{cert.subject}</span>
      <span className="cw-flabel">Issuer</span>
      <span className="cw-fvalue">{cert.issuer || '—'}</span>
      <span className="cw-flabel">Not Valid Before</span>
      <span className="cw-fvalue">{fmtDate(cert.notBefore)}</span>
      <span className="cw-flabel">Not Valid After</span>
      <span className="cw-fvalue">{fmtDate(cert.notAfter)}</span>
      <span className="cw-flabel">SHA-256</span>
      <span className="cw-fvalue mono">{cert.fingerprintSha256}</span>
    </div>
  )

  return (
    <ModalWindow title="SSL Certificate" width={700} onClose={onClose}>
      <div className="cert-tabs">
        <button className={'cert-tab' + (tab === 'root' ? ' active' : '')} onClick={() => setTab('root')}>
          Root
        </button>
        <button className={'cert-tab' + (tab === 'custom' ? ' active' : '')} onClick={() => setTab('custom')}>
          Custom
        </button>
        <button className={'cert-tab' + (tab === 'client' ? ' active' : '')} onClick={() => setTab('client')}>
          Client
        </button>
      </div>
      <div className="cert-body">
        {tab === 'root' && (
          <>
            <div className="cert-root-choice">
              <label className={'cert-root-opt' + (!custom?.root ? ' selected' : '')}>
                <input type="radio" name="cert-root" checked={!custom?.root} onChange={() => void removeRoot()} />
                <span>Default Proxyman Root Certificate</span>
              </label>
              <label className={'cert-root-opt' + (custom?.root ? ' selected' : '')}>
                <input type="radio" name="cert-root" checked={!!custom?.root} onChange={() => setDialog({ target: 'root', mode: 'pemder', host: '', port: '', password: '' })} />
                <span>Custom Root Certificate</span>
              </label>
            </div>
            <button className="dlg-link" onClick={() => void api.shellOpenExternal('https://docs.proxyman.com/getting-started/install-certificate')}>Help: SSL Certificates</button>
            {settings && onChangeSettings && <label className="rw-option">Leaf Certificate Expiry (days)<input type="number" min={1} max={3650} value={settings.leafCertificateValidityDays ?? 1095} onChange={e => { const value = Number(e.target.value); if (value >= 1 && value <= 3650) onChangeSettings({ leafCertificateValidityDays: value }) }} /><small>Applies to newly issued certificates.</small></label>}
            <p className="cw-note">This certificate is used for generating Proxy Certificates during SSL-Handshake to clients &amp; servers</p>
            {custom?.root ? (
              <>
                {infoRows(custom.root)}
                <div className="cw-actions">
                  <button className="cw-btn" disabled={busy} onClick={() => setDialog({ target: 'root', mode: 'p12', host: '', port: '', password: '' })}>
                    Import P12…
                  </button>
                  <button className="cw-btn" disabled={busy} onClick={() => setDialog({ target: 'root', mode: 'pemder', host: '', port: '', password: '' })}>
                    Import PEM, DER…
                  </button>
                  <button className="cw-btn" disabled={busy} onClick={() => setPreview(custom.root!)}>
                    Preview
                  </button>
                  <button className="cw-btn danger" disabled={busy} onClick={() => void removeRoot()}>
                    Delete
                  </button>
                </div>
              </>
            ) : null}
            {!info ? (
              <div className="cw-loading">Loading certificate info…</div>
            ) : (
              <>
                <div className="cw-status">
                  <span className="cw-status-title">{info.subject}</span>{info.validNameEncoding === false && <span className="cw-badge bad">✕ Invalid name encoding</span>}
                  <span className={`cw-badge ${info.installed ? 'ok' : 'bad'}`}>
                    {info.installed ? 'Installed' : 'Not Installed'}
                  </span>
                  <span className={`cw-badge ${info.trusted ? 'ok' : 'bad'}`}>{info.trusted ? 'Trusted' : 'Untrusted'}</span>
                </div>
                <div className="cw-fields">
                  <span className="cw-flabel">Issuer</span>
                  <span className="cw-fvalue">{info.issuer}</span>
                  <span className="cw-flabel">Serial</span>
                  <span className="cw-fvalue mono">{info.serial}</span>
                  <span className="cw-flabel">Not Valid Before</span>
                  <span className="cw-fvalue">{fmtDate(info.validFrom)}</span>
                  <span className="cw-flabel">Not Valid After</span>
                  <span className="cw-fvalue">{fmtDate(info.validTo)}</span>
                  <span className="cw-flabel">SHA-256</span>
                  <span className="cw-fvalue mono">{info.fingerprintSha256}</span>
                  <span className="cw-flabel">PEM File</span>
                  <span className="cw-fvalue mono">{info.pemPath || '—'}</span>
                </div>
                <div className="cw-actions">
                  <button className="cw-btn" disabled={busy} onClick={() => void runAction('install')}>
                    Install to Windows…
                  </button>
                  <button className="cw-btn danger" disabled={busy} onClick={() => void runAction('remove')}>
                    Remove…
                  </button>
                  <span className="cw-export-label">Export</span>
                  <button className="cw-btn" disabled={busy} onClick={() => void exportAs('pem')}>
                    PEM…
                  </button>
                  <button className="cw-btn" disabled={busy} onClick={() => void exportAs('p12')}>
                    P12…
                  </button>
                  <button className="cw-btn" disabled={busy} onClick={() => void exportAs('der')}>
                    DER…
                  </button>
                </div>
                <div className="cw-message">{message}</div>
              </>
            )}
            <p className="cw-note">
              Chrome, Edge and most Windows apps use the system certificate store, so HTTPS decryption works as soon as the
              certificate is installed. Firefox keeps its own certificate store: use “Export PEM…” and import the file in
              Firefox under Settings → Privacy &amp; Security → Certificates → View Certificates → Authorities.
            </p>
          </>
        )}
        {tab === 'custom' && (
          <>
            <p className="cw-note">Use custom root/intermediate certificates for specialized domains. Support wildcard * and ?; use port 0 to accept all ports.</p>
            <div className="cw-actions">
              <button className="cw-btn" disabled={busy} onClick={() => setDialog({ target: 'host', mode: 'p12', host: '', port: '443', password: '' })}>
                Import P12…
              </button>
              <button className="cw-btn" disabled={busy} onClick={() => setDialog({ target: 'host', mode: 'pemder', host: '', port: '443', password: '' })}>
                Import PEM/DER…
              </button>
            </div>
            {(custom?.hostCerts.length ?? 0) === 0 ? (
              <div className="cw-loading" style={{ padding: '24px 8px' }}>
                No custom certificates. Import a certificate + private key to present it for a specialized domain during
                SSL proxying.
              </div>
            ) : (
              <div className="cert-custom-table">
                <div className="cert-custom-row cert-custom-head">
                  <span>Host</span>
                  <span>Port</span>
                  <span>Not Valid After</span>
                  <span>Actions</span>
                </div>
                {custom!.hostCerts.map((c) => (
                  <div className="cert-custom-row" key={c.id} onContextMenu={e => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, items: [
                    { type: 'item', label: 'Import P12...', onClick: () => setDialog({ target: 'host', mode: 'p12', host: '', port: '443', password: '' }) },
                    { type: 'item', label: 'Import PEM/DER...', onClick: () => setDialog({ target: 'host', mode: 'pemder', host: '', port: '443', password: '' }) },
                    { type: 'item', label: 'Replace Certificate...', onClick: () => setDialog({ target: 'host', mode: 'pemder', host: c.host, port: String(c.port), password: '' }) },
                    { type: 'item', label: 'Preview', onClick: () => setPreview({ subject: c.subject ?? '', issuer: '', notBefore: c.notBefore ?? 0, notAfter: c.notAfter ?? 0, fingerprintSha256: '' }) },
                    { type: 'item', label: 'Delete', onClick: () => { void removeCustom(c.id) } }
                  ] }) }}>
                    <span className="mono" title={c.subject}>{c.host}</span>
                    <span className="mono">{c.port === 0 ? 'All' : c.port}</span>
                    <span>{c.notAfter ? fmtDate(c.notAfter) : '—'}</span>
                    <span className="cert-custom-actions">
                      <button
                        disabled={busy}
                        onClick={() =>
                          setPreview({
                            subject: c.subject ?? '',
                            issuer: '',
                            notBefore: c.notBefore ?? 0,
                            notAfter: c.notAfter ?? 0,
                            fingerprintSha256: ''
                          })
                        }
                      >
                        Preview
                      </button>
                      <button className="danger" disabled={busy} onClick={() => void removeCustom(c.id)}>
                        Delete
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="cw-message">{message}</div>
          </>
        )}
        {tab === 'client' && <ClientCertificates identities={clientTLS} onChange={(identities) => onChangeClientTLS?.(identities)} />}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {dialog && (
        <div className="cert-dialog-overlay" onMouseDown={(e) => e.target === e.currentTarget && setDialog(null)}>
          <div className="cert-dialog" role="dialog" aria-label="Certificate Importer">
            <div className="cert-dialog-title">
              {dialog.target === 'root' ? 'Custom Root Certificate' : dialog.mode === 'p12' ? 'Import P12 Certificate' : 'Certificate Importer'}
            </div>
            {dialog.target === 'host' && (
              <>
                <label className="cert-dialog-field">
                  <span>Host:</span>
                  <input autoFocus value={dialog.host} placeholder="api.example.com" onChange={(e) => setDialog({ ...dialog, host: e.target.value })} />
                </label>
                <label className="cert-dialog-field">
                  <span>Port:</span>
                  <input value={dialog.port} placeholder="443" onChange={(e) => setDialog({ ...dialog, port: e.target.value })} />
                </label>
                <div className="cert-dialog-help">Use 0 to accept all ports · Support wildcard * and ?</div>
              </>
            )}
            {dialog.mode === 'p12' && (
              <label className="cert-dialog-field">
                <span>Passphrase:</span>
                <input type="password" value={dialog.password} onChange={(e) => setDialog({ ...dialog, password: e.target.value })} />
              </label>
            )}
            <div className="cert-dialog-help">
              {dialog.mode === 'p12' ? 'The P12 file must contain the certificate and its private key.' : 'Accept .pem and .der certificate format; a PEM private key file is required.'}
            </div>
            <div className="cert-dialog-actions">
              <button onClick={() => setDialog(null)}>Cancel</button>
              <button className="primary" disabled={busy} onClick={() => void submitImport()}>
                {busy ? 'Importing…' : 'Import'}
              </button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div className="cert-dialog-overlay" onMouseDown={(e) => e.target === e.currentTarget && setPreview(null)}>
          <div className="cert-dialog" role="dialog" aria-label="Certificate Preview">
            <div className="cert-dialog-title">Certificate Preview</div>
            {infoRows(preview)}
            <div className="cert-dialog-actions">
              <button onClick={() => setPreview(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </ModalWindow>
  )
}
