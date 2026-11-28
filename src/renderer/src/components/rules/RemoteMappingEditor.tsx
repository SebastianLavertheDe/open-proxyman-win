import { t as translate } from '../../utils/i18n'
import type { MapRemoteRule } from '@shared/protocol'
import { EditorFooter, EmptyRow, RuleMatchingFields, RuleHead, RuleRow, updateAt, useRuleTableKeys, uuid, type EditorProps } from './editor-common'
function targetFields(rule: MapRemoteRule): NonNullable<MapRemoteRule['target']> {
  if (rule.target) return rule.target
  try { const u = new URL(rule.targetUrl); return { protocol: u.protocol === 'https:' ? 'https' : 'http', host: u.hostname, port: u.port ? Number(u.port) : undefined, path: u.pathname === '/' ? undefined : u.pathname, query: u.search ? u.search.slice(1) : undefined } } catch { return {} }
}
export function MapRemoteEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.mapRemote
  const setList = (next: MapRemoteRule[]): void => patch({ mapRemote: next })
  const add = (): void => setList([...list, { id: uuid(), enabled: true, url: '', targetUrl: '', target: {} }])
  const keys = useRuleTableKeys(list, setList, add)
  return <><p className="rw-note">{translate("Leave textfields blank to keep it unchanged from the original request. Paste a full URL into Host to fill its parts.")}</p>
    <div className="rw-table" onKeyDown={keys.onKeyDown}><RuleHead cols={[{ label: translate("Name"), flex: 1 }, { label: translate("Matching Rule"), flex: 2 }, { label: translate("To"), flex: 3 }]} /><div className="rw-rows">{!list.length && <EmptyRow />}
      {list.map((r, i) => {
        const target = targetFields(r)
        const save = (p: Partial<MapRemoteRule>): void => setList(updateAt(list, i, { ...r, ...p }))
        const setTarget = (field: keyof NonNullable<MapRemoteRule['target']>, value: string): void => {
          if (field === 'host' && /^https?:\/\//i.test(value)) {
            try { const u = new URL(value); save({ targetUrl: '', target: { protocol: u.protocol === 'https:' ? 'https' : 'http', host: u.hostname, port: u.port ? Number(u.port) : undefined, path: u.pathname, query: u.search.slice(1) || undefined } }); return } catch { /* retain draft */ }
          }
          save({ targetUrl: '', target: { ...target, [field]: value === '' ? undefined : field === 'port' ? Number(value) : value } })
        }
        return <RuleRow rule={r} key={r.id} enabled={r.enabled} onToggle={() => save({ enabled: !r.enabled })} onDelete={() => setList(list.filter((_, index) => index !== i))} selected={keys.sel === i} onSelect={() => keys.select(i)}>
          <div className="rw-rule-stack"><div className="rw-flex-row"><input aria-label={translate("Map Remote name")} value={r.name ?? ''} placeholder={translate("Name")} onChange={(e) => save({ name: e.target.value })} /><input aria-label={translate("Map Remote matching rule")} value={r.url} placeholder={translate("https://api.example.com/*")} onChange={(e) => save({ url: e.target.value })} /><label><input type="checkbox" checked={r.isRegex === true} onChange={(e) => save({ isRegex: e.target.checked })} />{translate("Use Regex")}</label></div>
            <div className="rw-flex-row"><label>{translate("Protocol:")}<select aria-label={translate("Target protocol")} value={target.protocol ?? ''} onChange={(e) => setTarget('protocol', e.target.value)}><option value="">{translate("Unchanged")}</option><option value="http">{translate("HTTP")}</option><option value="https">{translate("HTTPS")}</option></select></label>{(['host', 'port', 'path', 'query'] as const).map((field) => <label key={field}>{translate(field[0].toUpperCase() + field.slice(1))}:<input aria-label={`Target ${field}`} type={field === 'port' ? "number" : "text"} min={field === 'port' ? 1 : undefined} max={field === 'port' ? 65535 : undefined} value={target[field] ?? ''} placeholder={translate("Unchanged")} onChange={(e) => setTarget(field, e.target.value)} /></label>)}</div>
            <details><summary>{translate("Advanced Settings")}</summary><label><input type="checkbox" checked={r.preserveHostHeader === true} onChange={(e) => save({ preserveHostHeader: e.target.checked })} />{translate("Preserve Host Header")}</label><p>{translate("The Host header of requests is kept unchanged when this option is enabled.")}</p></details>
          </div>
        </RuleRow>
      })}
    </div></div><EditorFooter onAdd={add} />{keys.sel !== null && list[keys.sel] && <RuleMatchingFields rule={list[keys.sel]} onChange={p => setList(updateAt(list,keys.sel!,{...list[keys.sel!],...p}))}/>}</>
}
