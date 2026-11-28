import { t as translate } from '../../utils/i18n'
import { useEffect, useRef, useState } from 'react'
import type { Rules } from '@shared/protocol'
import { ContextMenu, type CtxMenuEntry } from '../ContextMenu'
import { ModalWindow } from '../ModalWindow'
import { RuleMenuContext, uuid } from './editor-common'
import { exportRulesConfig, importRulesConfig } from '../../utils/rulesConfig'
import type { RulesTarget } from './RulesWindow'

export const RULE_KEYS: Partial<Record<RulesTarget, keyof Rules>> = { sslProxyingList: 'sslProxying', mapLocal: 'mapLocal', mapRemote: 'mapRemote', blockList: 'blockAllow', allowList: 'blockAllow', noCaching: 'noCache', breakpoint: 'breakpoints', networkConditions: 'latency', dnsOverride: 'dnsOverride', reverseProxy: 'reverseProxy', clientTLS: 'clientTLSIdentities', rewrite: 'rewrite', redirect: 'redirect', abort: 'abort' }
const TOOLS: Partial<Record<RulesTarget, keyof NonNullable<Rules['toolToggles']>>> = { mapLocal: 'mapLocal', mapRemote: 'mapRemote', blockList: 'blockList', allowList: 'allowList', noCaching: 'noCaching', breakpoint: 'breakpoint', networkConditions: 'networkConditions', reverseProxy: 'reverseProxy' }
type Row = { id?: string; name?: string; url?: string; host?: string; method?: string; enabled?: boolean; kind?: string }

export function RulesShell({ target, title, rules, onPatch, children }: { target: RulesTarget; title: string; rules: Rules; onPatch(patch: Partial<Rules>): void; children(patch: (p: Partial<Rules>) => void): React.ReactNode }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const [mode, setMode] = useState('all')
  const [menu, setMenu] = useState<{ x: number; y: number; items: CtxMenuEntry[] } | null>(null)
  const confirmDelete = useRef(false)
  const [confirmation, setConfirmation] = useState<Partial<Rules> | null>(null)
  const key = RULE_KEYS[target]
  const all = key && Array.isArray(rules[key]) ? rules[key] as Row[] : []
  const list = all.filter((r) => target !== 'blockList' && target !== 'allowList' || r.kind === (target === 'blockList' ? 'block' : 'allow'))
  const setList = (next: Row[]): void => {
    if (!key) return
    const unchanged = all.filter((row) => !list.includes(row))
    patch({ [key]: [...unchanged, ...next] })
  }
  const patch = (next: Partial<Rules>): void => {
    const deletes = Object.keys(next).some((field) => Array.isArray(rules[field as keyof Rules]) && Array.isArray(next[field as keyof Rules]) && (next[field as keyof Rules] as unknown[]).length < (rules[field as keyof Rules] as unknown[]).length)
    if (deletes && confirmDelete.current) { confirmDelete.current=false;setConfirmation(next) } else onPatch(next)
  }
  const importSettings = (): void => { void importRulesConfig(target).then((p) => { if (p) patch(p) }) }
  const fileItems: CtxMenuEntry[] = [
    { type: 'sub', label: translate("Import Settings"), items: [{ type: 'item', label: translate("From Proxyman..."), onClick: importSettings }] },
    { type: 'item', label: translate("Export Settings..."), onClick: () => { void exportRulesConfig(target, rules) } }
  ]
  useEffect(() => {
    const rows = root.current?.querySelectorAll<HTMLElement>('.rw-row[data-rule-search]')
    rows?.forEach(el => { const hay = mode === 'name' ? el.dataset.ruleName : mode === 'method' ? el.dataset.ruleMethod : mode === 'matching' ? el.dataset.ruleMatching : el.dataset.ruleSearch; el.hidden = !!query && !(hay ?? '').toLowerCase().includes(query.toLowerCase()) })
  }, [query, mode, rules, target])
  const rowMenu = (event: React.MouseEvent, row: { rule?: object; enabled: boolean; onToggle(): void; onDelete(): void }): void => {
    const element = event.currentTarget as HTMLElement
    const index = list.findIndex(item => item === row.rule)
    const item = list[index]
    const reorder = (position: number): void => { if (!item) return; const next = [...list]; next.splice(index, 1); next.splice(position, 0, item); setList(next) }
    setMenu({ x: event.clientX, y: event.clientY, items: [
      { type: 'item', label: target === 'sslProxyingList' ? 'Add Domain...' : 'New', onClick: () => root.current?.querySelector<HTMLButtonElement>('.rw-footer button')?.click() },
      { type: 'item', label: translate("Duplicate"), disabled: !item, onClick: () => setList([...list.slice(0, index + 1), { ...item, id: uuid(), name: item?.name ? item.name + ' copy' : undefined }, ...list.slice(index + 1)]) },
      { type: 'item', label: translate("Edit"), onClick: () => element.querySelector<HTMLInputElement>('input[type=text],input[type=number],textarea')?.focus() },
      { type: 'item', label: translate("Delete"), onClick: () => { confirmDelete.current=true; row.onDelete() } },
      { type: 'item', label: row.enabled ? 'Disable Rule' : 'Enable Rule', onClick: row.onToggle },
      { type: 'sub', label: translate("Reorder Rule"), items: [
        { type: 'item', label: translate("Move Up"), disabled: !item || index <= 0, onClick: () => reorder(index - 1) },
        { type: 'item', label: translate("Move Down"), disabled: !item || index >= list.length - 1, onClick: () => reorder(index + 1) },
        { type: 'item', label: translate("Move to Top"), disabled: !item || index <= 0, onClick: () => reorder(0) },
        { type: 'item', label: translate("Move to Bottom"), disabled: !item || index >= list.length - 1, onClick: () => reorder(list.length - 1) }
      ] }, { type: 'separator' }, ...fileItems
    ] })
  }
  const tool = TOOLS[target]
  const toolCheckbox = tool && <label><input type="checkbox" checked={rules.toolToggles?.[tool] !== false} onChange={(e) => onPatch({ toolToggles: { ...rules.toolToggles, [tool]: e.target.checked } })} /> {translate('Enable {tool} Tool', {tool:translate(title)})}</label>
  return <div ref={root} className={'rules-shell' + (target === 'mapLocal' ? ' rules-maplocal' : '')} onKeyDownCapture={(e) => {
    if (key && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); e.stopPropagation(); setFilterOpen(true); requestAnimationFrame(()=>root.current?.querySelector<HTMLInputElement>('.rules-filter')?.focus()) }
    if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery('') }
  }}>
    {target === 'mapLocal' && <div className="maplocal-enable">{toolCheckbox}</div>}
    {key && <div className="rw-options rules-shell-toolbar">
      {target !== 'mapLocal' && toolCheckbox}
      <select hidden={target === 'mapLocal' && !filterOpen} aria-label={translate("Filter rules by")} value={mode} onChange={(e) => setMode(e.target.value)}><option value="all">{translate("All fields")}</option><option value="name">{translate("Name")}</option><option value="matching">{translate("Matching Rule")}</option><option value="method">{translate("Method")}</option></select>
      <input hidden={target === 'mapLocal' && !filterOpen} className="rules-filter" aria-label={translate("Filter rules")} placeholder={translate("Filter (Show: Ctrl F, Hide: ESC)")} value={query} onChange={(e) => setQuery(e.target.value)} />
      {target === 'mapLocal' && <button className="rw-btn" onClick={()=>setFilterOpen(value=>!value)}>{translate("Filter")}</button>}
      <button className="rw-btn" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom, items: fileItems }) }}>{translate("More")}</button>
    </div>}
    {key && <div className="rw-footnote">{translate("New: Ctrl N · Edit: Enter · Duplicate: Ctrl D · Delete: Backspace · Toggle: Space")}</div>}
    <RuleMenuContext.Provider value={rowMenu}>{children(patch)}</RuleMenuContext.Provider>
    <p className="rw-note">{translate("Each request is checked against the rules from top to bottom, stopping when a match is found.")}</p>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    {confirmation && <ModalWindow title={translate("Delete selected rules?")} width={440} onClose={() => setConfirmation(null)}><p>{translate("This action could not be reverted.")}</p><button className="rw-btn" onClick={() => setConfirmation(null)}>{translate("Cancel")}</button><button className="rw-btn" onClick={() => { onPatch(confirmation); setConfirmation(null) }}>{translate("Delete")}</button></ModalWindow>}
  </div>
}
