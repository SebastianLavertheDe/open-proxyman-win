import { t as translate } from '../utils/i18n'
import { utf8ToBase64 } from '../utils/bodyText'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from '../api'
import { trafficStore, useTrafficState } from '../store/traffic'
import type { PendingBreakpoint } from '@shared/protocol'
import { ContextMenu, type CtxMenuEntry } from './ContextMenu'
import { ModalWindow } from './ModalWindow'
import { b64ToUtf8 } from '../utils/bodyText'
import { toast } from './Toast'
import './BreakpointsWindow.css'
type Action = 'execute' | 'original' | 'drop' | 'refuse'
function queryName(pending: PendingBreakpoint): string {
  try { const name = new URL(pending.url).searchParams.get('operationName'); if (name) return name } catch { /* not a URL */ }
  try { return JSON.parse(b64ToUtf8(pending.body ?? '')).operationName ?? '' } catch { return '' }
}
export function BreakpointsWindow({ onClose, inline = false }: { onClose(): void; inline?: boolean }): React.JSX.Element {
  const state = useTrafficState(), rows = state.breakpoints
  const [ids, setIds] = useState<string[]>([])
  const [focusNew, setFocusNew] = useState(() => localStorage.getItem('opx-breakpoint-focus') === 'true')
  const [draft, setDraft] = useState({ url: '', method: '', headers: '', body: '', status: '200' })
  const [menu, setMenu] = useState<{ x: number; y: number; items: CtxMenuEntry[] } | null>(null)
  const previous = useRef(new Set<string>())
  const selected = rows.find((r) => r.id === ids[ids.length - 1]), chosen = rows.filter((r) => ids.includes(r.id))
  useEffect(() => {
    const added = rows.filter((r) => !previous.current.has(r.id)); previous.current = new Set(rows.map((r) => r.id))
    setIds((current) => { const alive = current.filter((id) => rows.some((r) => r.id === id)); return focusNew && added.length ? [added[added.length - 1].id] : alive.length ? alive : rows[0] ? [rows[0].id] : [] })
    if (focusNew && added.length) window.focus()
  }, [rows, focusNew])
  useEffect(() => { if (selected) setDraft({ url: selected.url, method: selected.method, headers: selected.headers.map((h) => `${h.name}: ${h.value}`).join('\n'), body: b64ToUtf8(selected.body ?? ''), status: String(selected.status ?? 200) }) }, [selected?.id])
  const valid = selected?.direction === 'response' ? /^\d{3}$/.test(draft.status) && +draft.status >= 100 && +draft.status <= 599 : /^https?:\/\/[^\s]+$/.test(draft.url)
  const resolve = async (targets: PendingBreakpoint[], action: Action, statusCode?: number): Promise<void> => {
    if (action === 'execute' && !valid) return
    let completed=0
    try {
      const editedHeaders=action === 'execute' ? draft.headers.split(/\r?\n/).filter(Boolean).map(line=>{const at=line.indexOf(':');const name=line.slice(0,at).trim(),value=line.slice(at+1).trim();if(at<1 || !/^[!#$%&'*+.^_`|~\w-]+$/.test(name) || /[\r\n\0]/.test(value))throw Error('Invalid header');return {name,value}}) : undefined
      for (const p of targets) {
      const edit = action === 'execute' && selected?.id === p.id
      const headers = edit ? editedHeaders : undefined
      await api.engineBreakpointResolve({ pendingId: p.id, action: action === 'original' ? 'execute' : action, headers,
        body: edit ? draft.body === b64ToUtf8(p.body ?? '') ? p.body : utf8ToBase64(draft.body) : undefined,
        url: edit && p.direction === 'request' ? draft.url : undefined, method: edit && p.direction === 'request' ? draft.method : undefined,
        status: edit && p.direction === 'response' ? Number(draft.status) : undefined, statusCode })
      trafficStore.removeBreakpoint(p.id); completed++
    } } catch (error) { toast.show({ title: translate("Breakpoint failed"), description: translate('Resolved {done} of {total} breakpoints.', {done:completed,total:targets.length})+' '+String(error), variant: 'destructive' }) }
  }
  const actions = (targets = chosen): CtxMenuEntry[] => [
    ...([['Execute', 'execute', false], ['Execute All', 'execute', true], ['Continue', 'original', false], ['Continue All', 'original', true], ['Abort', 'drop', false], ['Abort All', 'drop', true]] as const).map(([label, action, all]) => ({ type: 'item' as const, label, disabled: !(all ? rows : targets).length || action === 'execute' && !valid, onClick: () => { void resolve(all ? rows : targets, action) } })),
    { type: 'sub', label: translate("Abort by"), items: ([['Drop Connection', 'drop', undefined, false], ['Drop All Connections', 'drop', undefined, true], ['Return 429', 'refuse', 429, false], ['Return 429 for All', 'refuse', 429, true], ['Return 503', 'refuse', 503, false], ['Return 503 for All', 'refuse', 503, true]] as const).map(([label, action, status, all]) => ({ type: 'item', label, disabled: !(all ? rows : targets).length, onClick: () => { void resolve(all ? rows : targets, action, status) } })) },
    { type: 'item', label: translate("Add Rule"), disabled: !targets[0], onClick: () => { if (targets[0]) window.dispatchEvent(new CustomEvent('breakpoint-add-rule', { detail: targets[0] })) } },
    { type: 'sub', label: translate("Advance"), items: [{ type: 'checkbox', label: translate("Focus on this Window for new Breakpoints"), checked: focusNew, onClick: () => { setFocusNew(!focusNew); localStorage.setItem('opx-breakpoint-focus', String(!focusNew)) } }] }
  ]
  const showMenu = (event: React.MouseEvent, targets = chosen): void => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, items: actions(targets) }) }

  return <BreakpointFrame inline={inline} onClose={onClose}><div className="bpwin-content" onKeyDownCapture={(e) => {
    if (!(e.ctrlKey || e.metaKey)) return
    const action = e.key === 'Enter' ? 'execute' : e.key === '.' ? 'original' : e.key === '\\' ? 'drop' : null
    if (action) { e.preventDefault(); e.stopPropagation(); void resolve(chosen, action) }
  }}>
    <div className="rw-options">{(['execute', 'original', 'drop'] as const).map((action) => <button className="rw-btn" key={action} disabled={!rows.length} onClick={() => { void resolve(rows, action) }}>{action === 'execute' ? translate("Execute All") : action === 'original' ? translate("Continue All") : translate("Abort All")}</button>)}<button className="rw-btn" onClick={showMenu}>{translate("More")}</button></div>
    <div className="bpwin-split"><div className="bpwin-list"><div className="bpwin-cols"><span>{translate("Method / Direction")}</span><span>{translate("URL / Query Name")}</span><span>{translate("Time / Duration / Size")}</span></div>
      {!rows.length && <div className="bpwin-empty">{translate("No active breakpoints.")}</div>}
      {rows.map((p) => { const row = state.byId.get(p.transactionId); return <div key={p.id} className={'bpwin-row' + (ids.includes(p.id) ? ' selected' : '')} onClick={(e) => {
        if (e.ctrlKey || e.metaKey) setIds((current) => current.includes(p.id) ? current.filter((id) => id !== p.id) : [...current, p.id])
        else if (e.shiftKey && ids.length) { const a = rows.findIndex((r) => r.id === ids[0]), b = rows.indexOf(p); setIds(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.id)) } else setIds([p.id])
      }} onContextMenu={(e) => { if (!ids.includes(p.id)) setIds([p.id]); showMenu(e, ids.includes(p.id) ? chosen : [p]) }}>
        <span>{p.method} · {translate(p.direction)}</span><span className="bpwin-url" title={p.url}>{p.url}{queryName(p) && <small> · {queryName(p)}</small>}</span><span>{new Date(p.createdAt).toLocaleTimeString()} · {row?.duration ?? 0} {translate("ms ·")}{row?.request.bodySize ?? 0}/{row?.response?.bodySize ?? 0} {translate("B")}</span>
      </div> })}
    </div><aside className="bpwin-inspector"><strong>{chosen.length ? translate('{count} Selected Breakpoints', {count:chosen.length}) : translate("No Selected Breakpoint")}</strong>
      {selected && <>{(['method', 'url', 'headers', 'body', ...(selected.direction === 'response' ? ['status'] as const : [])] as const).map((field) => <label key={field}>{translate(field)}<textarea aria-label={`Breakpoint ${field}`} value={draft[field]} disabled={chosen.length !== 1 || (field === 'method' || field === 'url') && selected.direction !== 'request'} onChange={(e) => setDraft({ ...draft, [field]: e.target.value })} /></label>)}{!valid && <p role="alert">{selected.direction === 'response' ? translate("Invalid response status") : translate("Invalid URL")}</p>}</>}
    </aside></div>
    <div className="rw-options">{(['execute', 'original', 'drop'] as const).map((action) => <button key={action} className="rw-btn" disabled={!chosen.length || action === 'execute' && !valid} onClick={() => { void resolve(chosen, action) }}>{action === 'execute' ? translate("Apply & Execute") : action === 'original' ? translate("Continue Original") : translate("Abort")}</button>)}<button className="rw-btn" onClick={showMenu}>{translate("Execute / Continue / Abort by ▾")}</button></div>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
  </div></BreakpointFrame>
}

function BreakpointFrame({inline,onClose,children}: {inline:boolean;onClose():void;children:ReactNode}):React.JSX.Element {return inline ? <section style={{height:'100%',overflow:'auto'}} aria-label={translate("Breakpoints")}>{children}</section> : <ModalWindow title={translate("Breakpoints")} width={1180} onClose={onClose}>{children}</ModalWindow>}
