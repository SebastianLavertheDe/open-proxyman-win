import { t as translate } from '../../utils/i18n'
import { useState } from 'react'
import type { LatencyCondition, Rules } from '@shared/protocol'
import { ModalWindow } from '../ModalWindow'
import { EditorFooter, EmptyRow, RuleHead, RuleRow, updateAt, useRuleTableKeys, uuid, type EditorProps } from './editor-common'
type Profile = NonNullable<Rules['networkProfiles']>[number]
export const NETWORK_PRESETS: Profile[] = [
  ['100% Loss', 0, 0, 0, 100], ['Very Bad Network', 1000, .05, .02, 20], ['2G (EDGE)', 300, .25, .1, 0],
  ['3G', 100, .75, .25, 0], ['4G (LTE)', 50, 4, 3, 0], ['Wi-Fi', 5, 30, 15, 0], ['Wi-Fi 802.11ac', 2, 100, 100, 0],
  ['Slow Network', 200, 1, .5, 0], ['Medium Network', 100, 5, 2, 0]
].map(([name, latency, down, up, loss]) => ({ id: 'preset:' + name, name: String(name), latencyMs: Number(latency), bandwidthBytesPerSec: Number(down) ? Number(down) * 125000 : undefined, requestBandwidthBytesPerSec: Number(up) ? Number(up) * 125000 : undefined, packetLoss: Number(loss) }))

export function NetworkConditionsEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.latency
  const setList = (latency: LatencyCondition[]): void => patch({ latency })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, latencyMs: 0, applySystemWide: true }])
  const keys = useRuleTableKeys(list, setList, addRow)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [deleting, setDeleting] = useState(false)
  const profiles = [...NETWORK_PRESETS, ...(rules.networkProfiles ?? [])]
  const selectProfile = (index: number, id: string): void => {
    if (!id) { setList(updateAt(list, index, { ...list[index], profileId: undefined })); return }
    if (id === 'custom') { setProfile({ id: uuid(), name: 'Untitled', latencyMs: 0 }); return }
    const selected = profiles.find((p) => p.id === id)
    if (selected) setList(updateAt(list, index, { ...list[index], ...selected, id: list[index].id, profileId: selected.id }))
  }
  return <>
    <p className="rw-note">{translate("Apply network conditions to all traffic being proxied through Proxyman, or to a single Host:Port.")}</p>
    <div className="rw-table" onKeyDown={keys.onKeyDown}>
      <RuleHead cols={[{ label: translate("Name"), flex: 1 }, { label: translate("Network Profile"), flex: 2 }, { label: translate("Host"), flex: 2 }, { label: translate("Delay (ms)"), width: 90 }, { label: translate("Download (Mbps)"), width: 110 }, { label: translate("Upload (Mbps)"), width: 110 }, { label: translate("Packets Dropped (%)"), width: 100 }]} />
      <div className="rw-rows">{!list.length && <EmptyRow />}{list.map((r, i) => <RuleRow rule={r} key={r.id} enabled={r.enabled} onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))} onDelete={() => setList(list.filter((_, n) => n !== i))} selected={keys.sel === i} onSelect={() => keys.select(i)}>
        <div className="rw-rule-stack">
          <div className="rw-flex-row"><input aria-label={translate("Condition name")} value={r.name ?? ''} placeholder={translate("Name")} onChange={(e) => setList(updateAt(list, i, { ...r, name: e.target.value }))} /><span>{r.enabled ? translate("Active") : translate("Inactive")}</span>
            <select aria-label={translate("Network Profile")} value={r.profileId ?? ''} onChange={(e) => selectProfile(i, e.target.value)}><option value="">{translate("Custom values")}</option>{profiles.map((p) => <option key={p.id} value={p.id}>{p.id.startsWith('preset:') ? translate(p.name) : p.name}</option>)}<option value="custom">{translate("Custom Profile...")}</option></select>
            <label><input type="checkbox" checked={r.applySystemWide ?? !r.host} onChange={(e) => setList(updateAt(list, i, { ...r, applySystemWide: e.target.checked, host: e.target.checked ? undefined : r.host ?? '' }))} />{translate("Apply System-wide")}</label>
            <input aria-label={translate("Condition host")} disabled={r.applySystemWide ?? !r.host} value={r.host ?? ''} placeholder={translate("Host:Port")} aria-invalid={!!r.host && /[*/?\s]/.test(r.host)} onChange={(e) => setList(updateAt(list, i, { ...r, host: e.target.value, hostIsRegex: false }))} />
          </div>
          <div className="rw-flex-row">{([['latencyMs', 'Delay (ms)', 1], ['bandwidthBytesPerSec', 'Download (Mbps)', 125000], ['requestBandwidthBytesPerSec', 'Upload (Mbps)', 125000], ['packetLoss', 'Packet Loss (%)', 1]] as const).map(([field, label, factor]) => <label key={field}>{translate(label)}<input type="number" aria-label={translate(label)} min={0} max={field === 'packetLoss' ? 100 : undefined} step="any" value={(r[field] ?? 0) / factor} onChange={(e) => setList(updateAt(list, i, { ...r, profileId: undefined, [field]: Math.max(0, Math.min(field === 'packetLoss' ? 100 : Number.MAX_SAFE_INTEGER, Number(e.target.value) || 0)) * factor }))} /></label>)}</div>
          <details><summary>{translate("Advanced Settings")}</summary><div className="rw-flex-row">{([['jitterMs', 'Delay jitter (ms)'], ['bandwidthJitterPercent', 'Bandwidth jitter (%)'], ['disconnectAfterMs', 'Disconnect after (ms)'], ['chunkPauseMs', 'Pause between chunks (ms)']] as const).map(([field, label]) => <label key={field}>{translate(label)}<input type="number" min={0} max={field === 'bandwidthJitterPercent' ? 90 : undefined} value={r[field] ?? 0} onChange={e => setList(updateAt(list, i, { ...r, [field]: Math.max(0, Math.min(field === 'bandwidthJitterPercent' ? 90 : Number.MAX_SAFE_INTEGER, Number(e.target.value) || 0)) }))} /></label>)}</div></details>
        </div>
      </RuleRow>)}</div>
    </div>
    <EditorFooter onAdd={addRow} extra={<><button className="rw-btn" onClick={() => setProfile({ id: uuid(), name: 'Untitled', latencyMs: 0 })}>{translate("Custom Profile...")}</button>{(rules.networkProfiles ?? []).map((p) => <button className="rw-btn" key={p.id} onClick={() => setProfile({ ...p })}>{p.name}</button>)}</>} />
    {profile && <ModalWindow title={translate("Custom Profile")} width={540} onClose={() => { setProfile(null); setDeleting(false) }}>
      <label>{translate("Custom Name")}<input aria-label={translate("Custom Name")} value={profile.name} placeholder={translate("Office VPN")} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></label>
      <p>{translate("Profile Source: Custom · Network Settings")}</p>
      {([['latencyMs', 'Delay (ms)', 1], ['bandwidthBytesPerSec', 'Download (Mbps)', 125000], ['requestBandwidthBytesPerSec', 'Upload (Mbps)', 125000], ['packetLoss', 'Packet Loss (%)', 1]] as const).map(([field, label, factor]) => <label className="rw-option" key={field}>{translate(label)}<input type="number" min={0} max={field === 'packetLoss' ? 100 : undefined} step="any" value={(profile[field] ?? 0) / factor} onChange={(e) => setProfile({ ...profile, [field]: Math.max(0, Math.min(field === 'packetLoss' ? 100 : Number.MAX_SAFE_INTEGER, Number(e.target.value) || 0)) * factor })} /></label>)}
      <button className="rw-btn" disabled={!profile.name.trim()} onClick={() => { patch({ networkProfiles: [...(rules.networkProfiles ?? []).filter((p) => p.id !== profile.id), profile], latency: list.map((r) => r.profileId === profile.id ? { ...r, ...profile, id: r.id } : r) }); setProfile(null) }}>{translate("Save")}</button>
      {(rules.networkProfiles ?? []).some((p) => p.id === profile.id) && <button className="rw-btn" onClick={() => setDeleting(true)}>{translate("Delete Custom Profile...")}</button>}
      {deleting && <div role="alertdialog"><p>{translate("This custom profile will be deleted.")}</p><button className="rw-btn" onClick={() => setDeleting(false)}>{translate("Cancel")}</button><button className="rw-btn" onClick={() => { patch({ networkProfiles: rules.networkProfiles?.filter((p) => p.id !== profile.id), latency: list.map((r) => r.profileId === profile.id ? { ...r, profileId: undefined } : r) }); setProfile(null); setDeleting(false) }}>{translate("Delete")}</button></div>}
    </ModalWindow>}
  </>
}
