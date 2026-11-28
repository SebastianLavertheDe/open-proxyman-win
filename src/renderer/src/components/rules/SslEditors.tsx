import { t as translate } from '../../utils/i18n'
import { requestInput } from '../P2Dialogs'
import type {
  SSLProxyRule
} from '@shared/protocol'
import { useEffect, useState, useRef } from 'react'
import { api } from '../../api'
import { trafficStore } from '../../store/traffic'
import { ModalWindow } from '../ModalWindow'
import { BypassProxySettingsDialog } from '../dialogs'
import { EditorFooter, EmptyRow, RuleHead, RuleRow, updateAt, useRuleTableKeys, type EditorProps } from './editor-common'
export function SslProxyingEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.sslProxying
  useEffect(() => { if(list.some(rule => !rule.id)) patch({sslProxying:list.map(rule => rule.id?rule:{...rule,id:crypto.randomUUID()})}) }, [list])
  const setList = (next: SSLProxyRule[]): void => patch({ sslProxying: next })
  const [seg, setSeg] = useState<'include' | 'exclude'>('include')
  const [bypassOpen, setBypassOpen] = useState(false)
  const [appsOpen, setAppsOpen] = useState(false)
  const [appFilter, setAppFilter] = useState('')
  const [apps, setApps] = useState<string[]>([])
  const [selection, setSelection] = useState<string[]>([])
  useEffect(() => { void api.clientsList().then((clients) => setApps([...new Set([...clients.map((c) => c.processName), ...trafficStore.state.rows.map((r) => r.client?.processName).filter((name): name is string => !!name)])])).catch(() => undefined) }, [])
  const addRow = (): void => { void requestInput({ title: translate("Add SSL Domain"), label: translate("Host"), message: 'Only Host: without Port, Path and Query. Supports * and ? wildcards.', validate: value => !value || /[\s/:#]/.test(value) ? 'Enter only a hostname without a port, path or query.' : null, confirmLabel: translate("Add") }).then(host => { if (host && !/[\s/:#]/.test(host)) setList([...list, { host, enabled: true }]) }) }
  const keys = useRuleTableKeys(list, setList, addRow)

  return (
    <>
      <div className="rw-options">
        <label className="rw-option">
          <input
            type="checkbox"
            checked={rules.sslProxyingEnabled !== false}
            onChange={(e) => patch({ sslProxyingEnabled: e.target.checked ? undefined : false })}
          />
          <span>
            <strong>{translate("Enable SSL Proxying")}</strong> {translate("— decrypt HTTPS traffic of the included hosts")}</span>
        </label>
        <p className="rw-note">
          {translate("Hosts in")}<strong>{translate("Include")}</strong> {translate("are decrypted for inspection. Hosts in")}<strong>{translate("Exclude")}</strong> {translate("are never decrypted. Wildcards like *.example.com are supported; an optional port narrows the match.")}</p>
        <div className="ssl-seg">
          <button className={'ssl-seg-btn' + (seg === 'include' ? ' active' : '')} onClick={() => setSeg('include')}>
            {translate("Include")}</button>
          <button className={'ssl-seg-btn' + (seg === 'exclude' ? ' active' : '')} onClick={() => setSeg('exclude')}>
            {translate("Exclude")}</button>
        </div>
      </div>
      {seg === 'include' ? (
        <>
          <div className="rw-options">
            <label className="rw-option">
              <input
                type="checkbox"
                checked={rules.sslProxyingWildcard}
                onChange={(e) => patch({ sslProxyingWildcard: e.target.checked })}
              />
              <span>
                {translate("Intercept all hosts (wildcard")}<span className="mono">*</span>)
              </span>
            </label>
            <label className="rw-option" title={translate("Offer HTTP/2 to intercepted TLS clients and prefer h2 upstreams")}>
              <input
                type="checkbox"
                checked={rules.h2Enabled === true}
                onChange={(e) => patch({ h2Enabled: e.target.checked })}
              />
              <span>{translate("HTTP/2 interception (ALPN h2)")}</span>
            </label>
            <label className="rw-option" title={translate("Upgrade https upstreams to HTTP/2 even when the client speaks HTTP/1.1")}>
              <input
                type="checkbox"
                checked={rules.h2UpstreamEnabled === true}
                onChange={(e) => patch({ h2UpstreamEnabled: e.target.checked })}
              />
              <span>{translate("Upgrade upstreams to HTTP/2 when possible")}</span>
            </label>
          </div>
          <div className="rw-table" onKeyDown={keys.onKeyDown}>
            <RuleHead cols={[{ label: translate("Host"), flex: 3 }, { label: translate("Port"), width: 80 }, { label: translate("Source"), width: 90 }]} />
            <div className="rw-rows">
              {list.length === 0 && <EmptyRow />}
              {list.map((r, i) => (
                <RuleRow rule={r}
                  key={r.id ?? i}
                  enabled={r.enabled}
                  onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
                  onDelete={() => setList(list.filter((_, idx) => idx !== i))}
                  selected={keys.sel === i}
                  onSelect={() => keys.select(i)}
                >
                  <input
                    className="rw-f3 mono"
                    type="text"
                    value={r.host}
                    placeholder={translate("*.example.com")}
                    aria-invalid={/[\s/:#]/.test(r.host)}
                    onChange={(e) => { if(!/[\s/:#]/.test(e.target.value)) setList(updateAt(list, i, { ...r, host: e.target.value })) }}
                  />
                  <input
                    className="rw-w80"
                    type="number"
                    min={0}
                    max={65535}
                    value={r.port ?? ''}
                    placeholder={translate("any")}
                    onChange={(e) =>
                      setList(updateAt(list, i, { ...r, port: e.target.value === '' ? undefined : Number(e.target.value) || 0 }))
                    }
                  />
                  <button className="rw-btn" onClick={() => { void requestInput({ title: translate("Edit SSL Domain"), label: translate("Host"), initial: r.host, message: 'Only Host: without Port, Path and Query', validate: value => !value || /[\s/:#]/.test(value) ? 'Enter a host only.' : null }).then(host => { if (host) setList(updateAt(list, i, { ...r, host })) }) }}>{translate("Edit...")}</button>
                  {r.client && <span className="rw-badge" title={`Added via ${r.client}`}>{r.client}</span>}
                </RuleRow>
              ))}
            </div>
          </div>
          <EditorFooter
            onAdd={addRow}
            extra={
              <button
                className="rw-btn"
                title={translate("Remove the last rule")}
                onClick={() => list.length > 0 && setList(list.slice(0, -1))}
              >
                −
              </button>
            }
          />
        </>
      ) : (
        <ExcludeListEditor
          disabledHosts={rules.sslBypassDisabledHosts ?? []}
          onDisabled={(sslBypassDisabledHosts) => patch({ sslBypassDisabledHosts })}
          onRemove={host => patch({sslBypassHosts:(rules.sslBypassHosts ?? []).filter(value=>value!==host),sslBypassDisabledHosts:(rules.sslBypassDisabledHosts ?? []).filter(value=>value!==host)})}
          hosts={rules.sslBypassHosts ?? []}
          onPatch={(hosts) => patch({ sslBypassHosts: hosts })}
        />
      )}
      <div className="rw-testbar">
        <button className="rw-btn" onClick={() => setBypassOpen(true)}>
          {translate("Bypass Proxy Setting...")}</button>
      </div>
      <h3>{translate("Apps")} — {translate(seg === 'include' ? 'Include' : 'Exclude')}</h3>
      {seg === 'exclude' && <><div className="rw-note">{translate('Excluded apps are never decrypted, including when all hosts are enabled.')}</div>{(rules.sslBypassApps ?? []).map(name => <div className="rw-flex-row" key={name}><label><input type="checkbox" checked={!rules.sslBypassDisabledApps?.includes(name)} onChange={e => patch({sslBypassDisabledApps:e.target.checked?(rules.sslBypassDisabledApps??[]).filter(x=>x!==name):[...(rules.sslBypassDisabledApps??[]),name]})}/>{name}</label><button className="rw-btn" onClick={()=>patch({sslBypassApps:rules.sslBypassApps?.filter(x=>x!==name)})}>{translate('Remove')}</button></div>)}<button className="rw-btn" onClick={()=>void requestInput({title:translate('Exclude App'),label:translate('Process name'),message:translate('Enter a process name such as chrome.exe.')}).then(name=>{if(name?.trim())patch({sslBypassApps:[...new Set([...(rules.sslBypassApps??[]),name.trim()])]})})}>{translate('Exclude App')}</button></>}
      {seg === 'include' && <>{(rules.sslProxyingApps ?? []).map((name) => <div className="rw-flex-row" key={name}><span>{name}</span><button className="rw-btn" onClick={() => patch({ sslProxyingApps: rules.sslProxyingApps?.filter((app) => app !== name) })}>{translate("Remove")}</button></div>)}
      {!rules.sslProxyingApps?.length && <p className="rw-note">{translate("Make a request through Proxyman to list an app here.")}</p>}
      <button className="rw-btn" onClick={() => { setSelection([]); setAppsOpen(true) }}>{translate("Add App...")}</button></>}
      {bypassOpen && <BypassProxySettingsDialog hosts={rules.bypassHosts} onSave={(hosts) => { patch({ bypassHosts: hosts }); setBypassOpen(false) }} onClose={() => setBypassOpen(false)} />}
      {appsOpen && <ModalWindow title={translate("Add App")} width={520} onClose={() => setAppsOpen(false)}><input aria-label={translate("Filter apps")} placeholder={translate("Filter apps")} value={appFilter} onChange={(e) => setAppFilter(e.target.value)} /><div role="listbox" aria-label={translate("Apps")} aria-multiselectable="true">
        {apps.filter((name) => name.toLowerCase().includes(appFilter.toLowerCase())).map((name) => <label className="rw-option" key={name}><input type="checkbox" checked={selection.includes(name)} onChange={(e) => setSelection((prev) => e.target.checked ? [...prev, name] : prev.filter((n) => n !== name))} />{name}</label>)}
      </div><button className="rw-btn" disabled={!selection.length} onClick={() => { const hosts = trafficStore.state.rows.filter((r) => selection.includes(r.client?.processName ?? '')).map((r) => ({ host: r.request.host, enabled: true, client: r.client?.processName })); patch({ sslProxyingApps: [...new Set([...(rules.sslProxyingApps ?? []), ...selection])], sslProxying: [...list, ...hosts.filter((r) => !list.some((old) => old.host === r.host))] }); setAppsOpen(false) }}>{translate("Add")}</button></ModalWindow>}
    </>
  )
}

/** Proxyman SSL window "Exclude" segment: wildcard hosts that are never decrypted. */
function ExcludeListEditor({ hosts, onPatch, disabledHosts, onDisabled, onRemove }: { hosts: string[]; onPatch(hosts: string[]): void; disabledHosts: string[]; onDisabled(hosts: string[]): void; onRemove(host: string): void }): React.JSX.Element {
  const identities=useRef<string[]>([]); while(identities.current.length<hosts.length)identities.current.push(crypto.randomUUID())
  const defaults = ['dns.google', 'one.one.one.one', 'beacons.gvt2.com', 'beacons2.gvt2.com', 'ocsp.digicert.com']
  const add = (): void => { void requestInput({ title: translate("Add SSL Exclusion"), label: translate("Host"), message: 'Only Host: without Port, Path and Query. Wildcards * and ? are supported.' }).then(host => { if (host && !/[\s/:?#]/.test(host.replace(/\?/g, '')) && !hosts.includes(host)) onPatch([...hosts, host]) }) }
  return <div className="rw-table"><RuleHead cols={[{ label: translate("Host"), flex: 3 }]} /><div className="rw-rows">{!hosts.length && <EmptyRow />}{hosts.map((host, index) => <RuleRow searchText={host} key={identities.current[index]} enabled={!disabledHosts.includes(host)} onToggle={() => onDisabled(disabledHosts.includes(host) ? disabledHosts.filter(h => h !== host) : [...disabledHosts, host])} onDelete={() => { identities.current.splice(index,1); onRemove(host) }}><input className="rw-f3 mono" aria-label={translate("Excluded host")} value={host} onChange={e => { const next = e.target.value; if(/[\s/:#]/.test(next)) return; onPatch(hosts.map((h, i) => i === index ? next : h)); if (disabledHosts.includes(host)) onDisabled(disabledHosts.map(h => h === host ? next : h)) }} /></RuleRow>)}</div><EditorFooter onAdd={add} extra={<button className="rw-btn" onClick={() => { onPatch(defaults); onDisabled([]) }}>{translate("Reset to Default")}</button>} /><p>{translate("Enabled hosts are excluded from SSL interception. Supports * and ? wildcards.")}</p></div>
}
