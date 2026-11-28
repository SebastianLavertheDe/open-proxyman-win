import { t as translate } from '../../utils/i18n'
import type {
  BreakpointRule,
  DNSOverrideRule,
  ExternalProxyConfig,
  LatencyCondition,
  ReverseProxyRule
} from '@shared/protocol'
import { EditorFooter, EmptyRow, RuleHead, RuleRow, updateAt, useRuleTableKeys, uuid, type EditorProps } from './editor-common'
export { BreakpointEditor } from './BreakpointRulesEditor'
export { NetworkConditionsEditor } from './NetworkProfiles'

/* ------------------------------------------------------------------ */
/* DNS Override                                                        */
/* ------------------------------------------------------------------ */

export function DnsOverrideEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.dnsOverride
  const setList = (next: DNSOverrideRule[]): void => patch({ dnsOverride: next })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, host: '', ip: '' }])
  const keys = useRuleTableKeys(list, setList, addRow)

  return (
    <>
      <p className="rw-note">{translate("Resolve the given hosts to a fixed IP address instead of using DNS.")}</p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead cols={[{ label: translate("Host"), flex: 2 }, { label: translate("IP Address"), flex: 2 }]} />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <input
                className="rw-f2 mono"
                type="text"
                value={r.host}
                placeholder={translate("api.example.com")}
                onChange={(e) => setList(updateAt(list, i, { ...r, host: e.target.value }))}
              />
              <input
                className="rw-f2 mono"
                type="text"
                value={r.ip}
                placeholder="127.0.0.1"
                onChange={(e) => setList(updateAt(list, i, { ...r, ip: e.target.value }))}
              />
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Reverse Proxy                                                       */
/* ------------------------------------------------------------------ */

export function ReverseProxyEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.reverseProxy
  const setList = (next: ReverseProxyRule[]): void => patch({ reverseProxy: next })
  const addRow = (): void =>
    setList([...list, { id: uuid(), enabled: true, listenHost: '127.0.0.1', listenPort: 0, targetHost: '', targetPort: 0, tls: false }])
  const keys = useRuleTableKeys(list, setList, addRow)

  return (
    <>
      <p className="rw-note">
        {translate("Expose a local port that forwards traffic to a target host. Target TLS connects upstream over HTTPS; Local TLS serves HTTPS on the listener using the OpenProxyman CA (SNI-based certificates). Path rewrite applies to the request path before forwarding.")}</p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead
          cols={[
            { label: translate("Listen Host"), flex: 2 },
            { label: translate("Port"), width: 70 },
            { label: translate("Target Host"), flex: 2 },
            { label: translate("Port"), width: 70 },
            { label: translate("Target TLS"), width: 80, center: true },
            { label: translate("Local TLS"), width: 80, center: true }
          ]}
        />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <div className="rw-rule-stack"><div className="rw-flex-row"><input aria-label={translate("Reverse proxy name")} placeholder={translate("Name")} value={r.name ?? ''} onChange={(e) => setList(updateAt(list, i, { ...r, name: e.target.value }))} /><label><input type="checkbox" checked={r.preserveHostHeader === true} onChange={(e) => setList(updateAt(list, i, { ...r, preserveHostHeader: e.target.checked }))} />{translate("Preserve Host in Header Fields")}</label><span>{translate("Remote port 443 uses SSL automatically.")}</span></div>
                <div className="rw-flex-row">
                  <input
                    className="rw-f2 mono"
                    type="text"
                    value={r.listenHost}
                    placeholder="127.0.0.1"
                    onChange={(e) => setList(updateAt(list, i, { ...r, listenHost: e.target.value }))}
                  />
                  <input
                    className="rw-w70"
                    type="number"
                    min={1}
                    max={65535}
                    value={r.listenPort || ''}
                    placeholder={translate("port")}
                    onChange={(e) => setList(updateAt(list, i, { ...r, listenPort: Number(e.target.value) || 0 }))}
                  />
                  <input
                    className="rw-f2 mono"
                    type="text"
                    value={r.targetHost}
                    placeholder={translate("internal.example.com")}
                    onChange={(e) => setList(updateAt(list, i, { ...r, targetHost: e.target.value }))}
                  />
                  <input
                    className="rw-w70"
                    type="number"
                    min={1}
                    max={65535}
                    value={r.targetPort || ''}
                    placeholder={translate("port")}
                    onChange={(e) => setList(updateAt(list, i, { ...r, targetPort: Number(e.target.value) || 0 }))}
                  />
                  <label className="rw-w80" title={translate("Use TLS to target")}>
                    <input type="checkbox" checked={r.tls} onChange={(e) => setList(updateAt(list, i, { ...r, tls: e.target.checked }))} />
                  </label>
                  <label className="rw-w80" title={translate("Serve HTTPS on the local listener (OpenProxyman CA)")}>
                    <input
                      type="checkbox"
                      checked={r.listenTls === true}
                      onChange={(e) => setList(updateAt(list, i, { ...r, listenTls: e.target.checked }))}
                    />
                  </label>
                </div>
                <div className="rw-flex-row rw-subrow">
                  <span className="rw-inline-label">{translate("Path rewrite")}</span>
                  <input
                    className="rw-f2 mono"
                    type="text"
                    value={r.pathRewrite?.from ?? ''}
                    placeholder={translate("from (literal or regex)")}
                    onChange={(e) =>
                      setList(
                        updateAt(list, i, {
                          ...r,
                          pathRewrite: e.target.value === '' && !(r.pathRewrite?.to ?? '').length ? undefined : { from: e.target.value, to: r.pathRewrite?.to ?? '', regex: r.pathRewrite?.regex }
                        })
                      )
                    }
                  />
                  <span className="rw-arrow">→</span>
                  <input
                    className="rw-f2 mono"
                    type="text"
                    value={r.pathRewrite?.to ?? ''}
                    placeholder={translate("to")}
                    onChange={(e) =>
                      setList(
                        updateAt(list, i, {
                          ...r,
                          pathRewrite: e.target.value === '' && !(r.pathRewrite?.from ?? '').length ? undefined : { from: r.pathRewrite?.from ?? '', to: e.target.value, regex: r.pathRewrite?.regex }
                        })
                      )
                    }
                  />
                  <label className="rw-inline-label" title={translate("Treat 'from' as a regular expression")}>
                    <input
                      type="checkbox"
                      checked={r.pathRewrite?.regex === true}
                      onChange={(e) =>
                        setList(
                          updateAt(list, i, {
                            ...r,
                            pathRewrite: r.pathRewrite ? { ...r.pathRewrite, regex: e.target.checked } : { from: '', to: '', regex: e.target.checked }
                          })
                        )
                      }
                    />
                    {translate("regex")}</label>
                </div>
              </div>
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* External Proxy                                                      */
/* ------------------------------------------------------------------ */

export function ExternalProxyEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const cfg: ExternalProxyConfig = rules.externalProxy
  const set = (p: Partial<ExternalProxyConfig>): void => patch({ externalProxy: { ...cfg, ...p } })

  const authentication = cfg.authentication ?? !!cfg.username
  return (
    <>
      <label className="rw-option">
        <input type="checkbox" checked={cfg.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        <span>{translate("Enable external proxy")}</span>
      </label>
      <div className="rw-form">
        <label className="rw-flabel">{translate("PAC URL")}</label><input className="mono" value={cfg.pacUrl ?? ''} disabled={!cfg.enabled} placeholder={translate("https://proxy.example.com/proxy.pac (optional)")} onChange={(e) => set({ pacUrl: e.target.value })} />
        <label className="rw-flabel">{translate("Protocol")}</label>
        <select value={cfg.protocol} disabled={!cfg.enabled} onChange={(e) => set({ protocol: e.target.value as ExternalProxyConfig['protocol'] })}>
          <option value="http">{translate("HTTP")}</option>
          <option value="https">{translate("HTTPS")}</option>
          <option value="socks5">{translate("SOCKS5")}</option>
        </select>
        <label className="rw-flabel">{translate("Host")}</label>
        <input
          className="mono"
          type="text"
          value={cfg.host}
          placeholder={translate("proxy.corp.example.com")}
          disabled={!cfg.enabled}
          onChange={(e) => set({ host: e.target.value })}
        />
        <label className="rw-flabel">{translate("Port")}</label>
        <input
          type="number"
          min={1}
          max={65535}
          value={cfg.port || ''}
          placeholder="8080"
          disabled={!cfg.enabled}
          onChange={(e) => set({ port: Number(e.target.value) || 0 })}
        />
        <label className="rw-option" style={{ gridColumn: '1 / -1' }}><input type="checkbox" checked={authentication} disabled={!cfg.enabled} onChange={e => set({ authentication: e.target.checked })} />{translate("External proxy requires password")}</label>
        <label className="rw-flabel">{translate("Username")}</label>
        <input
          type="text"
          value={cfg.username ?? ''}
          autoComplete="off"
          disabled={!cfg.enabled || !authentication}
          onChange={(e) => set({ username: e.target.value === '' ? undefined : e.target.value })}
        />
        <label className="rw-flabel">{translate("Password")}</label>
        <input
          type="password"
          value={cfg.password ?? ''}
          autoComplete="new-password"
          disabled={!cfg.enabled || !authentication}
          onChange={(e) => set({ password: e.target.value === '' ? undefined : e.target.value })}
        />
        <label className="rw-flabel">{translate("Bypass List for External Proxies")}</label>
        <input
          className="mono"
          type="text"
          value={(cfg.bypassList ?? []).join(', ')}
          placeholder={translate("localhost, mydomain.com, *.api.com")}
          disabled={!cfg.enabled}
          onChange={(e) => set({ bypassList: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })}
        />
        <label className="rw-flabel">{translate("Inclusive List for External Proxies")}</label>
        <input
          className="mono"
          type="text"
          value={(cfg.includeList ?? []).join(', ')}
          placeholder={translate("Leave empty if you'd allow all traffic to go to the External Proxies")}
          disabled={!cfg.enabled}
          onChange={(e) => set({ includeList: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })}
        />
        <label className="rw-option" style={{ gridColumn: '1 / -1' }}>
          <input
            type="checkbox"
            checked={cfg.alwaysBypassLocalhost === true}
            disabled={!cfg.enabled}
            onChange={(e) => set({ alwaysBypassLocalhost: e.target.checked })}
          />
          <span>{translate("Always bypass external proxies for localhost")}</span>
        </label>
      </div>
      <p className="rw-note">
        {translate("Wildcards supported (* and ?). Bypassed hosts connect directly; a non-empty inclusive list sends only matching hosts to the external proxy.")}</p>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Rewrite                                                             */
/* ------------------------------------------------------------------ */

