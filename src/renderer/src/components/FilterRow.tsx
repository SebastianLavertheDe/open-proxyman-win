import { t as translate } from '../utils/i18n'
import { useT } from '../utils/i18n'
import { requestInput } from './P2Dialogs'
import { ContextMenu } from './ContextMenu'
// Filter row (Proxyman "Filter view", text-expression mode): advanced filter box
// with help popover + saved filters. Shown when the bottom bar's Filter toggle
// is active (Ctrl+F focuses the input). Clear/Auto Select/counts live in
// BottomNavBar now.
import { useState, useEffect } from 'react'
import type { AppSettings } from '../api'
import { filterSyntaxError, FILTER_HELP_LINES } from '../utils/filter'
import './StatusBar.css'
import { FILTER_FIELDS, filterMatchesFor, filterExpression, type FilterRule } from '../../../shared/filter-rules'

export function FilterRow({
  filter,
  searchError,
  onFilterChange,
  settings,
  onSettingsChange,
  onClose
}: {
  filter: string
  searchError?: string | null
  onFilterChange(text: string): void
  settings: AppSettings
  onSettingsChange(patch: Partial<AppSettings>): void
  onClose(): void
}): React.JSX.Element {
  const t = useT()
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const [savedOpen, setSavedOpen] = useState(false)
  const [selectedRule, setSelectedRule] = useState<string | null>(null)
  const rules = settings.filterRules ?? []
  const logic = settings.filterLogic ?? 'AND'
  const changeRules = (next: FilterRule[], nextLogic = logic): void => { onSettingsChange({ filterRules: next, filterLogic: nextLogic }); onFilterChange(filterExpression(next, nextLogic)) }
  const addRule = (): void => { const id = crypto.randomUUID(); changeRules([...rules, { id, field: 'host', matching: 'Contains', enabled: true, value: '' }]); setSelectedRule(id) }
  const patchRule = (id: string, patch: Partial<FilterRule>): void => changeRules(rules.map((r) => r.id === id ? { ...r, ...patch } : r))
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (document.querySelector('[role=dialog], [role=alertdialog]')) return
      if (!(e.ctrlKey || e.metaKey)) return
      const index = rules.findIndex((r) => r.id === selectedRule)
      if (e.key.toLowerCase() === 'n') { e.preventDefault(); e.stopImmediatePropagation(); if (e.shiftKey) changeRules(rules.filter((r) => r.id !== selectedRule)); else addRule() }
      if (e.key.toLowerCase() === 'b' && index >= 0) { e.preventDefault(); e.stopImmediatePropagation(); patchRule(selectedRule!, { enabled: !rules[index].enabled }) }
      if (['ArrowUp', 'ArrowDown'].includes(e.key) && index >= 0) { e.preventDefault(); e.stopImmediatePropagation(); const target = index + (e.key === 'ArrowUp' ? -1 : 1); if (target >= 0 && target < rules.length) { const next = [...rules]; [next[index], next[target]] = [next[target], next[index]]; changeRules(next) } }
    
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [rules, selectedRule, logic])
  const syntaxError = filter.trim() ? filterSyntaxError(filter) : null
  const savedFilters = settings.savedFilters ?? []

  const saveCurrentFilter = async (): Promise<void> => {
    if (!filter.trim()) return
    const name = await requestInput({ title: translate("Save Filter"), label: translate("Enter Filter Name"), initial: 'My Filter' })
    if (!name) return
    const next = [...savedFilters.filter((f) => f.name !== name), { id: 'f' + Date.now(), name, expr: filter }]
    onSettingsChange({ savedFilters: next })
  }

  return (
    <div className="filter-row" onKeyDownCapture={e => { if(e.key === 'Escape') {e.preventDefault();e.stopPropagation();onClose()} }}>
      {searchError && <div role="alert" className="filter-help-error">{searchError}</div>}
      <div className="filter-wrap">
        <span className="filter-icon">⚙</span>
        <input
          autoFocus
          className="statusbar-filter-input"
          placeholder={t('Filter (Show: Ctrl+F, Hide: ESC)')}
          value={filter}
          onChange={(e) => { if (rules.length) onSettingsChange({ filterRules: [] }); onFilterChange(e.target.value) }}
          style={syntaxError ? { borderColor: 'var(--hl-red, #e06c60)' } : undefined}
        />
        <button className={'sb-btn' + (helpOpen ? ' active' : '')} title={translate("Filter syntax help")} onClick={() => setHelpOpen(!helpOpen)}>
          ?
        </button>
        <button className="sb-btn" title={translate("Save current filter")} onClick={saveCurrentFilter} disabled={!filter.trim()}>
          ★
        </button>
        <button className={'sb-btn' + (savedOpen ? ' active' : '')} title={translate("Saved filters")} onClick={() => setSavedOpen(!savedOpen)} disabled={savedFilters.length === 0}>
          ▾
        </button>
        <button className="sb-btn" title={translate("Hide filter (Esc)")} onClick={onClose}>
          ✕
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
        { type: 'item', label: translate("Delete"), onClick: () => onSettingsChange({ savedFilters: savedFilters.filter(f => f.id !== menu.id) }) },
        { type: 'item', label: translate("Rename..."), onClick: () => { const selected = savedFilters.find(f => f.id === menu.id); if (selected) void requestInput({ title: translate("Rename Filter"), label: translate("Rename to"), initial: selected.name, confirmLabel: translate("Rename") }).then(name => { if (name) onSettingsChange({ savedFilters: savedFilters.map(f => f.id === selected.id ? { ...f, name } : f) }) }) } }
      ]} />}
      {savedFilters.length > 0 && <div className="saved-filter-buttons">{savedFilters.map(saved => <button className="sb-btn" key={saved.id} onClick={() => { onSettingsChange({ filterRules: [] }); onFilterChange(saved.expr) }} onContextMenu={event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, id: saved.id }) }}>{saved.name}</button>)}</div>}
      <div className="filter-rule-builder">
        <div className="filter-rule-toolbar"><select aria-label={translate("Combine filters")} value={logic} onChange={(e) => changeRules(rules, e.target.value as 'AND' | 'OR')}><option value="AND">{translate("AND all filters")}</option><option value="OR">{translate("OR all filters")}</option></select><button onClick={addRule}>{translate("New (Ctrl N)")}</button><span>{translate("Remove: Ctrl Shift N · On/Off: Ctrl B · Move: Ctrl ↑/↓")}</span></div>
        {rules.map((r) => <div key={r.id} className={'filter-rule-line' + (selectedRule === r.id ? ' selected' : '')} onFocus={() => setSelectedRule(r.id)} onClick={() => setSelectedRule(r.id)}>
          <input aria-label={translate("Enable filter")} type="checkbox" checked={r.enabled} onChange={(e) => patchRule(r.id, { enabled: e.target.checked })} />
          <select aria-label={translate("Filter key")} value={r.field} onChange={(e) => {const field=e.target.value;patchRule(r.id,{field,matching:filterMatchesFor(field).includes(r.matching)?r.matching:'Equal'}) }}>{FILTER_FIELDS.map(([key, label]) => <option key={key} value={key}>{translate(label)}</option>)}</select>
          <select aria-label={translate("Matching")} value={filterMatchesFor(r.field).includes(r.matching) ? r.matching : "Equal"} onChange={(e) => patchRule(r.id, { matching: e.target.value })}>{filterMatchesFor(r.field).map((m) => <option key={m} value={m}>{translate(m)}</option>)}</select>
          <input aria-label={translate("Filter value")} value={r.value} onChange={(e) => patchRule(r.id, { value: e.target.value })} /><button aria-label={translate("Remove filter")} onClick={() => changeRules(rules.filter((item) => item.id !== r.id))}>×</button>
        </div>)}
      </div>
      {helpOpen && (
        <div className="filter-help" role="tooltip">
          {FILTER_HELP_LINES.map((line, i) => (
            <div className="filter-help-line mono" key={i}>
              {line}
            </div>
          ))}
          {syntaxError && <div className="filter-help-error">{translate("Syntax error:")}{syntaxError}</div>}
          <button className="filter-help-close" onClick={() => setHelpOpen(false)}>
            {translate("close")}</button>
        </div>
      )}
      {savedOpen && savedFilters.length > 0 && (
        <div className="saved-filters" role="menu">
          {savedFilters.map((f) => (
            <div className="saved-filter-row" key={f.id}>
              <button
                className="saved-filter-apply"
                onClick={() => {
                  onFilterChange(f.expr)
                  setSavedOpen(false)
                }}
                title={f.expr}
              >
                {f.name}
              </button>
              <button
                className="saved-filter-del"
                title={translate("Delete saved filter")}
                onClick={() => onSettingsChange({ savedFilters: savedFilters.filter((x) => x.id !== f.id) })}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
