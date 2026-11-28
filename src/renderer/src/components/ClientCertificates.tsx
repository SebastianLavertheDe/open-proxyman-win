import { t as translate } from '../utils/i18n'
import { useState } from 'react'
import type { ClientTLSIdentity } from '@shared/protocol'
import { api } from '../api'
import { ContextMenu, type CtxMenuEntry } from './ContextMenu'
import { ModalWindow } from './ModalWindow'
type Draft = { id?: string; host: string; port: number; mode: 'p12' | 'pemder'; certPath: string; keyPath: string; passphrase: string; enabled: boolean }
export function ClientCertificates({ identities, onChange }: { identities: ClientTLSIdentity[]; onChange(identities: ClientTLSIdentity[]): void }): React.JSX.Element {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.clientIdentityPreview>> | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: CtxMenuEntry[] } | null>(null)
  const [remove, setRemove] = useState<string | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const add = (mode: Draft['mode']): void => { setError(''); setDraft({ host: '', port: 0, mode, certPath: '', keyPath: '', passphrase: '', enabled: true }) }
  const edit = (identity: ClientTLSIdentity): void => { setError(''); setDraft({ ...identity, port: identity.port ?? 0, mode: 'pemder', passphrase: identity.passphrase ?? '', enabled: identity.enabled !== false }) }
  const showPreview = (identity: ClientTLSIdentity): void => { void api.clientIdentityPreview(identity.certPath).then(setPreview).catch((error) => setError(String(error))) }
  const imports: CtxMenuEntry[] = [{ type: 'item', label: translate("Import P12..."), onClick: () => add('p12') }, { type: 'item', label: translate("Import PEM/DER..."), onClick: () => add('pemder') }]
  return <div className="cert-client"><p>{translate("Configure client certificates used when establishing SSL connections to servers requiring mutual TLS.")}</p>
    <div className="rw-options"><button className="rw-btn" onClick={() => add('p12')}>{translate("Import P12...")}</button><button className="rw-btn" onClick={() => add('pemder')}>{translate("Import PEM/DER...")}</button></div>
    {!identities.length && <p>{translate("No client certificates configured.")}</p>}
    {identities.map((identity) => <div className="rw-row" key={identity.id} onDoubleClick={() => edit(identity)} onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, items: [
      { type: 'item', label: translate("Delete"), onClick: () => setRemove(identity.id) }, { type: 'item', label: translate("Edit..."), onClick: () => edit(identity) }, ...imports, { type: 'item', label: translate("Preview..."), onClick: () => showPreview(identity) }
    ] }) }}><input aria-label={translate("Enable client certificate")} type="checkbox" checked={identity.enabled !== false} onChange={(e) => onChange(identities.map((old) => old.id === identity.id ? { ...old, enabled: e.target.checked } : old))} /><span className="rw-f2">{identity.host}:{identity.port || '*'}</span><span className="rw-f3 mono" title={identity.certPath}>{identity.certPath}</span><button className="rw-btn" onClick={() => edit(identity)}>{translate("Edit...")}</button><button className="rw-btn" onClick={() => showPreview(identity)}>{translate("Preview...")}</button><button className="rw-btn" onClick={() => setRemove(identity.id)}>{translate("Delete")}</button></div>)}
    {error && <p role="alert">{error}</p>}
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    {preview && <ModalWindow title={translate("Client Certificate Preview")} width={620} onClose={() => setPreview(null)}><dl>{Object.entries(preview).map(([key, value]) => <div key={key}><dt>{key}</dt><dd style={{ overflowWrap: 'anywhere' }}>{value}</dd></div>)}</dl></ModalWindow>}
    {remove && <ModalWindow title={translate("Delete client certificate?")} width={420} onClose={() => setRemove(null)}><p>{translate("This removes the client identity from the proxy configuration.")}</p><button className="rw-btn" onClick={() => setRemove(null)}>{translate("Cancel")}</button><button className="rw-btn" onClick={() => { onChange(identities.filter((old) => old.id !== remove)); setRemove(null) }}>{translate("Delete")}</button></ModalWindow>}
    {draft && <ModalWindow title={draft.mode === 'p12' ? translate("Import P12 Client Certificate") : translate("Certificate Importer")} width={600} onClose={() => setDraft(null)}>
      <label className="rw-option">{translate("Host:")}<input autoFocus aria-label={translate("Client certificate host")} value={draft.host} placeholder={translate("*.example.com")} onChange={(e) => setDraft({ ...draft, host: e.target.value })} /></label><p>{translate("Support wildcard * and ?. Use 0 to accept all ports.")}</p>
      <label className="rw-option">{translate("Port:")}<input type="number" min={0} max={65535} value={draft.port} onChange={(e) => setDraft({ ...draft, port: Number(e.target.value) })} /></label>
      {(['certPath', ...(draft.mode === 'pemder' ? ['keyPath'] as const : [])] as const).map((field) => <label className="rw-option" key={field}>{field === 'certPath' ? draft.mode === 'p12' ? translate("P12 File:") : translate("PEM / DER File:") : translate("Private Key:")}<input value={draft[field]} onChange={(e) => setDraft({ ...draft, [field]: e.target.value })} /><button className="rw-btn" onClick={() => void api.showOpenDialog({ title: field === 'certPath' ? 'Select certificate' : 'Select private key', filters: [{ name: 'Certificate', extensions: field === 'keyPath' ? ['pem', 'key', 'der'] : draft.mode === 'p12' ? ['p12', 'pfx'] : ['pem', 'der', 'crt', 'cer'] }] }).then((file) => { if (file) setDraft({ ...draft, [field]: file }) })}>{translate("Browse...")}</button></label>)}
      <label className="rw-option">{translate("Passphrase:")}<input type="password" autoComplete="new-password" value={draft.passphrase} onChange={(e) => setDraft({ ...draft, passphrase: e.target.value })} /></label>
      <button className="rw-btn" disabled={busy || !draft.host.trim() || !draft.certPath || draft.mode === 'pemder' && !draft.keyPath || draft.port < 0 || draft.port > 65535} onClick={() => { setBusy(true); setError(''); void api.clientIdentityImport(draft).then((identity) => { onChange([...identities.filter((old) => old.id !== identity.id), { ...identity, enabled: draft.enabled }]); setDraft(null) }).catch((error) => setError(String(error))).finally(() => setBusy(false)) }}>{draft.id ? translate("Update") : translate("Import")}</button>
    </ModalWindow>}
  </div>
}
