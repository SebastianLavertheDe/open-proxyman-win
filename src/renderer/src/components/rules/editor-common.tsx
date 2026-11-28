import { t as translate } from '../../utils/i18n'
import type { Rules, RequestRuleMatch } from '@shared/protocol'
import { createContext, useContext, useState } from 'react'
export const RuleMenuContext = createContext<((event: React.MouseEvent, row: { rule?: object; onToggle(): void; onDelete(): void; enabled: boolean }) => void) | null>(null)
export const uuid = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export function RuleMatchingFields({ rule, onChange }: { rule: RequestRuleMatch & { isRegex?: boolean }; onChange(patch: Partial<RequestRuleMatch>): void }): React.JSX.Element {
  return <fieldset className="rw-matching-fields"><legend>{translate('Matching options')}</legend>
    <label>{translate('HTTP Method')}<select value={rule.method ?? '*'} onChange={e => onChange({ method: e.target.value === '*' ? undefined : e.target.value })}>{['*','GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','CONNECT'].map(method => <option key={method} value={method}>{method === '*' ? translate('Any') : method}</option>)}</select></label>
    <label>{translate('GraphQL Query Name')}<input aria-label="GraphQL Query Name" value={rule.graphqlQueryName ?? ''} placeholder="operationName" onChange={e => onChange({ graphqlQueryName: e.target.value || undefined })}/></label>
    <label><input type="checkbox" checked={rule.includeSubpaths === true} onChange={e => onChange({ includeSubpaths: e.target.checked })}/>{translate('Include subpaths')}</label>
    {rule.isRegex && <label><input type="checkbox" checked={rule.fullMatchingRegex !== false} onChange={e => onChange({ fullMatchingRegex: e.target.checked })}/>{translate('Match entire URL')}</label>}
  </fieldset>
}

export function updateAt<T>(arr: T[], i: number, item: T): T[] {
  return arr.map((v, idx) => (idx === i ? item : v))
}

/* ------------------------------------------------------------------ */
/* Shared table pieces                                                 */
/* ------------------------------------------------------------------ */

export interface Col {
  label: string
  flex?: number
  width?: number
  center?: boolean
}

export function RuleHead({ cols }: { cols: Col[] }): React.JSX.Element {
  return (
    <div className="rw-thead">
      <div className="rw-hcell rw-check" />
      {cols.map((c, i) => (
        <div key={i} className={`rw-hcell${c.center ? ' rw-center' : ''}`} style={{ flex: c.flex, width: c.width }}>
          {translate(c.label)}
        </div>
      ))}
      <div className="rw-hcell rw-delcol" />
    </div>
  )
}

export function RuleRow(props: {
  rule?: object
  searchText?: string
  enabled: boolean
  onToggle(): void
  onDelete(): void
  /** G47 keyboard selection (Ctrl+D clone / Backspace delete) */
  selected?: boolean
  onSelect?(): void
  children: React.ReactNode
}): React.JSX.Element {
  const menu = useContext(RuleMenuContext)
  return (
    <div
      className="rw-row"
      data-rule-id={(props.rule as {id?: string})?.id}
      data-rule-search={props.searchText ?? Object.values(props.rule ?? {}).filter(value => typeof value === 'string').join(' ')}
      data-rule-name={(props.rule as {name?:string})?.name}
      data-rule-matching={(props.rule as {url?:string;host?:string})?.url ?? (props.rule as {host?:string})?.host ?? props.searchText}
      data-rule-method={(props.rule as {method?:string})?.method}
      onContextMenu={(e) => { if (menu) { e.preventDefault(); props.onSelect?.(); menu(e, props) } }}
      style={props.selected ? { background: 'var(--ns-selected-bg)' } : undefined}
      onClick={props.onSelect}
    >
      <label className="rw-check" title={translate("Enabled")}>
        <input type="checkbox" checked={props.enabled} onChange={props.onToggle} />
      </label>
      {props.children}
      <button className="rw-del" title={translate("Delete rule")} onClick={props.onDelete}>
        ✕
      </button>
    </div>
  )
}

export function EmptyRow(): React.JSX.Element {
  return <div className="rw-empty">{translate("Click \"+\" or \"Ctrl N\" to add new entry")}</div>
}

export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return typeof el?.closest === 'function' ? el.closest('input, textarea, select') !== null : false
}

/** G47 (spec §2.3): rule-table keyboard — Ctrl+N add row (same handler as the
 *  footer "+ Add Rule"), Ctrl+D clone the selected row, Backspace delete the
 *  selected row (ignored while editing a field), Enter edit the last row
 *  (focus its first input). */
export function useRuleTableKeys<T>(list: T[], setList: (next: T[]) => void, addRow: () => void): {
  sel: number | null
  select(i: number): void
  onKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void
} {
  const [selected, setSelected] = useState<number | null>(null)
  const sel = selected !== null && selected >= list.length ? (list.length > 0 ? list.length - 1 : null) : selected
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const mod = e.ctrlKey || e.metaKey
    const editable = isEditableTarget(e.target)
    if (e.key === 'Enter' && !mod && !editable) {
      const rows = e.currentTarget.querySelectorAll<HTMLElement>('.rw-row')
      const input = rows[rows.length - 1]?.querySelector<HTMLElement>(
        'input[type="text"], input[type="number"], input[type="password"], select'
      )
      if (input) {
        e.preventDefault()
        input.focus()
        if (input instanceof HTMLInputElement) input.select()
      }
      return
    }
    if (e.key === 'Backspace' && !mod && !editable && sel !== null) {
      e.preventDefault()
      setList(list.filter((_, idx) => idx !== sel))
      return
    }
    if (e.key === ' ' && !editable && sel !== null) {
      e.preventDefault()
      const row = list[sel] as T & { enabled?: boolean }
      setList(list.map((item, i) => i === sel ? { ...item, enabled: !row.enabled } : item))
      return
    }
    if (!mod) return
    const key = e.key.toLowerCase()
    if (key === 'n') {
      e.preventDefault()
      addRow()
    } else if (key === 'd' && sel !== null) {
      e.preventDefault()
      const clone = { ...(list[sel] as unknown as Record<string, unknown>), id: uuid() } as unknown as T
      setList([...list.slice(0, sel + 1), clone, ...list.slice(sel + 1)])
      setSelected(sel + 1)
    }
  }
  return { sel, select: (i: number): void => setSelected(i), onKeyDown }
}

export function EditorFooter({ onAdd, extra }: { onAdd(): void; extra?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="rw-footer">
      <button className="rw-btn" onClick={onAdd}>
        {translate("+ Add Rule")}</button>
      {extra}
      <span className="rw-spacer" />
      <span className="rw-footnote">{translate("Changes apply immediately.")}</span>
    </div>
  )
}

export interface EditorProps {
  rules: Rules
  patch(patch: Partial<Rules>): void
}

/* ------------------------------------------------------------------ */
/* SSL Proxying                                                        */
/* ------------------------------------------------------------------ */

export function splitHosts(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

