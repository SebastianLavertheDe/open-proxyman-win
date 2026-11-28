import type { Rules } from '@shared/protocol'
import { useState } from 'react'
import { api } from '../../api'
import { gunzipBase64, gzipBase64 } from '../../utils/rulesConfig'
import type { RulesTarget } from './RulesWindow'
import { EmptyRow, isEditableTarget, RuleHead, updateAt, uuid } from './editor-common'
const LIST_KEYS = ['mapLocal', 'mapRemote', 'blockAllow', 'noCache', 'dnsOverride', 'reverseProxy', 'latency', 'rewrite', 'redirect', 'abort', 'breakpoints'] as const
type ListKey = (typeof LIST_KEYS)[number]

const KEY_TARGET: Record<ListKey, RulesTarget> = {
  mapLocal: 'mapLocal',
  mapRemote: 'mapRemote',
  blockAllow: 'blockList',
  noCache: 'noCaching',
  dnsOverride: 'dnsOverride',
  reverseProxy: 'reverseProxy',
  latency: 'networkConditions',
  rewrite: 'rewrite',
  redirect: 'redirect',
  abort: 'abort',
  breakpoints: 'breakpoint'
}

const KEY_LABEL: Record<ListKey, string> = {
  mapLocal: 'Map Local',
  mapRemote: 'Map Remote',
  blockAllow: 'Block/Allow',
  noCache: 'No Caching',
  dnsOverride: 'DNS Override',
  reverseProxy: 'Reverse Proxy',
  latency: 'Network Conditions',
  rewrite: 'Rewrite',
  redirect: 'Redirect',
  abort: 'Abort',
  breakpoints: 'Breakpoint'
}

const NEW_RULE_FACTORIES: Record<ListKey, () => Record<string, unknown>> = {
  mapLocal: () => ({ id: uuid(), enabled: true, url: '', mapToLocal: '' }),
  mapRemote: () => ({ id: uuid(), enabled: true, url: '', mapToRemote: '' }),
  blockAllow: () => ({ id: uuid(), enabled: true, kind: 'block', url: '', statusCode: 403 }),
  noCache: () => ({ id: uuid(), enabled: true, url: '' }),
  dnsOverride: () => ({ id: uuid(), enabled: true, host: '', pattern: '', isRegex: false }),
  reverseProxy: () => ({ id: uuid(), enabled: true, host: '', pattern: '', targetHost: '', targetPort: 443, isRegex: false }),
  latency: () => ({ id: uuid(), enabled: true, url: '', latencyMs: 1000, requestLatencyMs: 500, responseLatencyMs: 500, bandwidthBps: 0, isRegex: false }),
  rewrite: () => ({ id: uuid(), enabled: true, url: '', isRegex: false, action: 'set', target: 'header' }),
  redirect: () => ({ id: uuid(), enabled: true, url: '', isRegex: false, toUrl: '', statusCode: 307 }),
  abort: () => ({ id: uuid(), enabled: true, url: '', isRegex: false, statusCode: 403, dropConnection: true }),
  breakpoints: () => ({ id: uuid(), enabled: true, url: '', isIncludingPaths: true, requestEnabled: true, responseEnabled: true, method: '', name: 'Untitled', regex: 'useWildcard' })
}

interface AllRuleRow {
  key: ListKey
  index: number
  id: string
  enabled: boolean
  primary: string
}

export function AllRulesView({ rules, patch }: { rules: Rules; patch: (p: Partial<Rules>) => void }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [selectedRow, setSelectedRow] = useState<string | null>(null)

  const getList = (key: ListKey): { id: string; enabled: boolean }[] => rules[key] as unknown as { id: string; enabled: boolean }[]
  const setList = (key: ListKey, arr: unknown[]): void => patch({ [key]: arr } as unknown as Partial<Rules>)

  const rows: AllRuleRow[] = []
  for (const key of LIST_KEYS) {
    getList(key).forEach((r, i) => {
      const anyR = r as { url?: string; host?: string; pattern?: string }
      rows.push({ key, index: i, id: r.id, enabled: r.enabled, primary: anyR.url ?? anyR.host ?? anyR.pattern ?? '' })
    })
  }
  const visible = filter ? rows.filter((r) => r.primary.toLowerCase().includes(filter.toLowerCase()) || KEY_LABEL[r.key].toLowerCase().includes(filter.toLowerCase())) : rows

  const mutate = (key: ListKey, next: unknown[]): void => setList(key, next)
  const toggle = (r: AllRuleRow): void => {
    const list = getList(r.key) as Record<string, unknown>[]
    mutate(r.key, updateAt(list, r.index, { ...list[r.index], enabled: !list[r.index].enabled }))
  }
  const duplicate = (r: AllRuleRow): void => {
    const list = getList(r.key) as Record<string, unknown>[]
    const clone = { ...list[r.index], id: uuid() }
    const next = [...list.slice(0, r.index + 1), clone, ...list.slice(r.index + 1)]
    mutate(r.key, next)
  }
  const remove = (r: AllRuleRow): void => {
    const list = getList(r.key) as Record<string, unknown>[]
    mutate(r.key, list.filter((_, idx) => idx !== r.index))
  }
  const swap = (r: AllRuleRow, dir: -1 | 1): void => {
    const list = getList(r.key) as Record<string, unknown>[]
    const j = r.index + dir
    if (j < 0 || j >= list.length) return
    const next = [...list]
    ;[next[r.index], next[j]] = [next[j], next[r.index]]
    mutate(r.key, next)
  }
  const addRule = (key: ListKey): void => {
    const list = getList(key) as Record<string, unknown>[]
    mutate(key, [...list, NEW_RULE_FACTORIES[key]()])
  }
  // G47: unified-table keyboard — Ctrl+D duplicate, Backspace delete,
  // Enter open the tool window for the selected row, Ctrl+N focus "New Rule".
  const tableKeys = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const mod = e.ctrlKey || e.metaKey
    const editable = isEditableTarget(e.target)
    const sel = selectedRow ? visible.find((v) => `${v.key}-${v.id}` === selectedRow) : undefined
    if (e.key === 'Enter' && !mod && !editable) {
      if (sel) window.dispatchEvent(new CustomEvent('rules-open-target', { detail: KEY_TARGET[sel.key] }))
      return
    }
    if (e.key === 'Backspace' && !mod && !editable && sel) {
      e.preventDefault()
      remove(sel)
      setSelectedRow(null)
      return
    }
    if (!mod) return
    const key = e.key.toLowerCase()
    if (key === 'd' && sel) {
      e.preventDefault()
      duplicate(sel)
    } else if (key === 'n') {
      e.preventDefault()
      e.currentTarget.parentElement?.querySelector<HTMLSelectElement>('.rw-newrule')?.focus()
    }
  }

  return (
    <>
      <div className="rw-toolbar">
        <select
          className="rw-newrule"
          defaultValue=""
          onChange={(e) => {
            if (e.target.value) {
              addRule(e.target.value as ListKey)
              e.target.value = ''
            }
          }}
        >
          <option value="" disabled>
            New Rule...
          </option>
          {LIST_KEYS.map((k) => (
            <option key={k} value={k}>
              {KEY_LABEL[k]}
            </option>
          ))}
        </select>
        <input className="rw-filter" placeholder="Filter (Show: Ctrl F, Hide: ESC)" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <span className="rw-spacer" />
        <button className="rw-btn" title="Export all rule sets" onClick={() => void exportAllRules(rules)}>
          Export Settings...
        </button>
        <button className="rw-btn" title="Import rule sets" onClick={() => void importAllRules(patch)}>
          Import Settings
        </button>
      </div>
      <div className="rw-table" onKeyDown={tableKeys}>
        <RuleHead
          cols={[
            { label: 'Tool', width: 130 },
            { label: 'On', width: 46, center: true },
            { label: 'Rule', flex: 3 },
            { label: 'Actions', width: 210 }
          ]}
        />
        <div className="rw-rows">
          {visible.length === 0 && <EmptyRow />}
          {visible.map((r) => (
            <div
              className="rw-row"
              key={`${r.key}-${r.id}`}
              style={selectedRow === `${r.key}-${r.id}` ? { background: 'var(--ns-selected-bg)' } : undefined}
              onClick={() => setSelectedRow(`${r.key}-${r.id}`)}
            >
              <span className="rw-tool-label">{KEY_LABEL[r.key]}</span>
              <span className="rw-center">
                <input type="checkbox" checked={r.enabled} onChange={() => toggle(r)} title="Enable Rule" />
              </span>
              <span className="rw-rule-primary mono" title={r.primary}>
                {r.primary || <span className="rw-dim">(empty pattern)</span>}
              </span>
              <span className="rw-row-actions">
                <button
                  className="rw-mini"
                  title="Edit in its tool window"
                  onClick={() => window.dispatchEvent(new CustomEvent('rules-open-target', { detail: KEY_TARGET[r.key] }))}
                >
                  Edit
                </button>
                <button className="rw-mini" title="Duplicate" onClick={() => duplicate(r)}>
                  Duplicate
                </button>
                <button className="rw-mini" title="Move up" onClick={() => swap(r, -1)}>
                  ↑
                </button>
                <button className="rw-mini" title="Move down" onClick={() => swap(r, 1)}>
                  ↓
                </button>
                <button className="rw-mini danger" title="Delete" onClick={() => remove(r)}>
                  Delete
                </button>
              </span>
            </div>
          ))}
        </div>
      </div>
      <div className="rw-footer">
        <span className="rw-footnote">Rules are applied top to bottom — the first matching rule wins within each tool.</span>
      </div>
    </>
  )
}

/** Export every rule list as one gzip .config payload. */
async function exportAllRules(rules: Rules): Promise<void> {
  try {
    const payload = LIST_KEYS.reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = rules[k]
      return acc
    }, {})
    const gz = await gzipBase64(JSON.stringify(payload))
    const r = await api.saveData({ defaultName: 'openproxyman_rules.config', base64: gz })
    if (r.ok) window.alert('Exported rules config.')
  } catch (err) {
    window.alert(`Export failed: ${(err as Error).message}`)
  }
}

/** Import rule sets written by exportAllRules (gzip .config or plain JSON). */
async function importAllRules(patch: (p: Partial<Rules>) => void): Promise<void> {
  const picked = await api.openData({ title: 'Import Settings', extensions: ['config', 'json'] })
  if (!picked.ok || !picked.base64) return
  try {
    let json: string
    try {
      json = await gunzipBase64(picked.base64)
    } catch {
      // plain (uncompressed) JSON file fallback
      json = new TextDecoder().decode(Uint8Array.from(atob(picked.base64), (c) => c.charCodeAt(0)))
    }
    const parsed = JSON.parse(json) as Record<string, unknown>
    const next: Record<string, unknown> = {}
    for (const k of LIST_KEYS) {
      if (Array.isArray(parsed[k])) next[k] = parsed[k]
    }
    if (Object.keys(next).length === 0) {
      window.alert("Could not Import Rules!\n\nOpenProxyman doesn't support this format!")
      return
    }
    patch(next as unknown as Partial<Rules>)
  } catch {
    window.alert("Could not Import Rules!\n\nOpenProxyman doesn't support this format!")
  }
}

