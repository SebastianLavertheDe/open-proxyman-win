import { t as translate } from '../../utils/i18n'
import type { BreakpointRule } from '@shared/protocol'
import { EditorFooter, EmptyRow, RuleHead, RuleRow, updateAt, useRuleTableKeys, uuid, type EditorProps } from './editor-common'
export function BreakpointEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.breakpoints
  const set = (breakpoints: BreakpointRule[]): void => patch({ breakpoints })
  const add = (): void => set([...list, { id: uuid(), name: '', enabled: true, url: '', scope: 'both' }])
  const keys = useRuleTableKeys(list, set, add)
  return <><div className="rw-table" onKeyDown={keys.onKeyDown}><RuleHead cols={[{ label: translate("Name"), flex: 1 }, { label: translate("Matching Rule"), flex: 3 }, { label: translate("Method"), width: 80 }, { label: translate("Request"), width: 70 }, { label: translate("Response"), width: 70 }]} /><div className="rw-rows">{!list.length && <EmptyRow />}{list.map((r, i) => {
    const save = (patch: Partial<BreakpointRule>): void => set(updateAt(list, i, { ...r, ...patch }))
    const request = r.scope === 'both' || r.scope === 'request', response = r.scope === 'both' || r.scope === 'response'
    let invalid = false
    if (r.isRegex) { try { new RegExp(r.url) } catch { invalid = true } }
    return <RuleRow rule={r} key={r.id} enabled={r.enabled} onToggle={() => save({ enabled: !r.enabled })} onDelete={() => set(list.filter((_, n) => n !== i))} selected={keys.sel === i} onSelect={() => keys.select(i)}><div className="rw-rule-stack">
      <div className="rw-flex-row"><input aria-label={translate("Breakpoint name")} placeholder={translate("Name")} value={r.name ?? ''} onChange={(e) => save({ name: e.target.value })} /><input aria-label={translate("Breakpoint matching rule")} placeholder={translate("Matching Rule")} value={r.url} aria-invalid={invalid} onChange={(e) => save({ url: e.target.value })} /><input aria-label={translate("Breakpoint method")} placeholder={translate("Method (any)")} value={r.method ?? ''} onChange={(e) => save({ method: e.target.value.toUpperCase() || undefined })} /><label><input type="checkbox" checked={request} onChange={(e) => save({ scope: e.target.checked ? response ? 'both' : 'request' : response ? 'response' : 'none' })} />{translate("Request")}</label><label><input type="checkbox" checked={response} onChange={(e) => save({ scope: e.target.checked ? request ? 'both' : 'response' : request ? 'request' : 'none' })} />{translate("Response")}</label></div>
      <div className="rw-flex-row"><select aria-label={translate("Matching syntax")} value={r.isRegex ? "regex" : "wildcard"} onChange={(e) => save({ isRegex: e.target.value === 'regex' })}><option value="wildcard">{translate("Use Wildcard")}</option><option value="regex">{translate("Use Regex")}</option></select>{invalid && <span role="alert">{translate("Invalid Regex")}</span>}</div>
      <details><summary>{translate("Advanced Settings")}</summary><label>{translate("GraphQL Query Name")}<input value={r.graphqlQueryName ?? ''} placeholder={translate("e.g. GetUser")} onChange={(e) => save({ graphqlQueryName: e.target.value || undefined })} /></label><label><input type="checkbox" checked={r.fullMatchingRegex !== false} onChange={(e) => save({ fullMatchingRegex: e.target.checked })} />{translate("Full-Matching Regex")}</label><label><input type="checkbox" checked={r.includeSubpaths === true} onChange={(e) => save({ includeSubpaths: e.target.checked })} />{translate("Include all subpaths of this URL")}</label><label>{translate("Delay Response (ms)")}<input type="number" min={0} max={600000} value={r.delayResponseMs ?? 0} onChange={(e) => save({ delayResponseMs: Math.min(600000, Math.max(0, Number(e.target.value) || 0)) })} /></label></details>
    </div></RuleRow>
  })}</div></div><EditorFooter onAdd={add} /></>
}
