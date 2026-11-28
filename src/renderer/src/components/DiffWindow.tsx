import { base64ToText } from '../utils/bodyText'
// Diff window: compare two captured bodies (Proxyman "Open Diff View").
// Diff Pool: rows added from the traffic table ("Add to Diff Pool",
// Ctrl+Y) can be assigned to the A/B sides. Supports Request|Response
// side selection, Side By Side | Unified layout and Sort JSON Key.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { trafficStore, useTrafficState } from '../store/traffic'
import { getDetailForSave } from '../utils/trafficDetail'
import { diffLines, sideBySide, type DiffLine } from '../utils/diff'
import { ModalWindow } from './ModalWindow'
import type { TrafficRow } from '@shared/protocol'
import './DiffWindow.css'
import { ContextMenu } from './ContextMenu'
import { api } from '../api'

export function DiffWindow(): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const state = useTrafficState()
  const [leftId, setLeftId] = useState('')
  const [rightId, setRightId] = useState('')
  const [texts, setTexts] = useState({ left: '', right: '' })
  const [error, setError] = useState('')
  const [pool, setPool] = useState<string[]>([])
  const [poolSelection, setPoolSelection] = useState('')
  const [poolMenu, setPoolMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  const [comment, setComment] = useState<{ id: string; text: string } | null>(null)
  const selectionRef = useRef('')
  const selectedPoolId = pool.includes(poolSelection) && state.rows.some((r) => r.id === poolSelection) ? poolSelection : ''
  selectionRef.current = selectedPoolId
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('diff-selection', { detail: { open, selectedId: selectionRef.current } }))
  }, [open, selectedPoolId])
  const [side, setSide] = useState<'request' | 'response'>('response')
  const [mode, setMode] = useState<'side' | 'unified'>('side')
  const [sortHeaders, setSortHeaders] = useState(false)
  const [sortJson, setSortJson] = useState(false)

  // self-managed visibility + pool intake
  useEffect(() => {
    const onOpen = (): void => setOpen(true)
    const onPool = (e: Event): void => {
      const id = (e as CustomEvent<string>).detail
      if (!id) return
      setPool((prev) => (prev.includes(id) ? prev : [...prev.slice(-5), id]))
      setOpen(true)
    }
    // Left Side (Ctrl+[) / Right Side (Ctrl+]): assign the selected request to a slot
    const onSide = (which: 'left' | 'right') => (e: Event): void => {
      const id = selectionRef.current
      if (!id) return
      setPool((prev) => (prev.includes(id) ? prev : [...prev.slice(-5), id]))
      if (which === 'left') setLeftId(id)
      else setRightId(id)
      setOpen(true)
    }
    window.addEventListener('open-diff', onOpen)
    window.addEventListener('add-to-diff-pool', onPool)
    const onLeft = onSide('left')
    const onRight = onSide('right')
    window.addEventListener('diff-left', onLeft)
    window.addEventListener('diff-right', onRight)
    return () => {
      window.removeEventListener('open-diff', onOpen)
      window.removeEventListener('add-to-diff-pool', onPool)
      window.removeEventListener('diff-left', onLeft)
      window.removeEventListener('diff-right', onRight)
    }
  }, [])

  // when opened, default the pair to the selected row and its neighbour
  useEffect(() => {
    if (!open) return
    const rows = trafficStore.state.rows
    if (rows.length === 0) return
    const selIdx = rows.findIndex((r) => r.id === trafficStore.state.selectedId)
    const primaryIdx = selIdx >= 0 ? selIdx : rows.length - 1
    const otherIdx = primaryIdx > 0 ? primaryIdx - 1 : rows.length > 1 ? 1 : -1
    setLeftId((prev) => prev || rows[primaryIdx].id)
    setRightId((prev) => prev || (otherIdx >= 0 ? rows[otherIdx].id : ''))
  }, [open])

  // fetch bodies when the pair (or side) changes
  useEffect(() => {
    if (!open) return
    let alive = true
    void (async () => {
      try {
        const [left, right] = await Promise.all([fetchBodyText(leftId, side, sortHeaders), fetchBodyText(rightId, side, sortHeaders)])
        if (!alive) return
        setTexts({ left: left.text, right: right.text })
        setError(left.error || right.error)
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      alive = false
    }
  }, [open, leftId, rightId, side, sortHeaders])

  const prepare = (t: string): string => {
    if (!sortJson) return t
    try {
      return stableStringify(JSON.parse(t) as unknown)
    } catch {
      return t
    }
  }

  const diff = useMemo(() => diffLines(prepare(texts.left), prepare(texts.right)), [texts, sortJson])
  const sideRows = useMemo(() => sideBySide(diff), [diff])
  const adds = useMemo(() => diff.reduce((n, l) => (l.type === 'add' ? n + 1 : n), 0), [diff])
  const dels = useMemo(() => diff.reduce((n, l) => (l.type === 'del' ? n + 1 : n), 0), [diff])

  if (!open) return null

  const leftRow = state.rows.find((r) => r.id === leftId)
  const rightRow = state.rows.find((r) => r.id === rightId)

  return (
    <ModalWindow title="Diff" width={1180} onClose={() => setOpen(false)}>
      <div className="diff-root">
        {poolMenu && <ContextMenu x={poolMenu.x} y={poolMenu.y} onClose={() => setPoolMenu(null)} items={[
          { type: 'item', label: 'Add Comment...', onClick: () => setComment({ id: poolMenu.id, text: state.byId.get(poolMenu.id)?.comment ?? '' }) },
          { type: 'item', label: 'Delete', onClick: () => { setPool((prev) => prev.filter((id) => id !== poolMenu.id)); if (leftId === poolMenu.id) setLeftId(''); if (rightId === poolMenu.id) setRightId('') } },
          { type: 'item', label: 'Delete All', onClick: () => { setPool([]); setLeftId(''); setRightId('') } },
          { type: 'item', label: 'Left Side', onClick: () => setLeftId(poolMenu.id) },
          { type: 'item', label: 'Right Side', onClick: () => setRightId(poolMenu.id) }
        ]} />}
        {comment && <ModalWindow title="Add Comment" width={500} onClose={() => setComment(null)}><textarea autoFocus aria-label="Diff comment" value={comment.text} onChange={(e) => setComment({ ...comment, text: e.target.value })} /><button className="rw-btn" onClick={() => { const local = trafficStore.localDetail(comment.id); if (local) trafficStore.updateLocalTransaction({ ...local, comment: comment.text }); else void api.addComment(comment.id, comment.text); setComment(null) }}>Save</button></ModalWindow>}
        <div className="diff-pickers">
          <select value={side} onChange={(e) => setSide(e.target.value as 'request' | 'response')} title="Diff on">
            <option value="response">Diff on Response</option>
            <option value="request">Diff on Request</option>
          </select>
          <span className="diff-vs">·</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as 'side' | 'unified')} title="Layout">
            <option value="side">Side By Side</option>
            <option value="unified">Unified</option>
          </select>
          <label className="diff-sortkeys" title="Sort JSON keys before comparing">
            <input type="checkbox" checked={sortJson} onChange={(e) => setSortJson(e.target.checked)} />
            Sort JSON Key
          </label>
<label className="diff-sortkeys"><input type="checkbox" checked={sortHeaders} onChange={e => setSortHeaders(e.target.checked)} />Sort Key Header</label>
          <span className="diff-vs">·</span>
          <select value={leftId} onChange={(e) => setLeftId(e.target.value)}>
            <option value="">— none —</option>
            {state.rows.map((r) => (
              <option key={r.id} value={r.id}>
                {rowLabel(r)}
              </option>
            ))}
          </select>
          <span className="diff-vs">vs</span>
          <select value={rightId} onChange={(e) => setRightId(e.target.value)}>
            <option value="">— none —</option>
            {state.rows.map((r) => (
              <option key={r.id} value={r.id}>
                {rowLabel(r)}
              </option>
            ))}
          </select>
          <span className="diff-stats">
            <span className="diff-stat-add">+{adds}</span> <span className="diff-stat-del">-{dels}</span> lines
          </span>
        </div>
        {pool.length > 0 && (
          <div className="diff-pool">
            <span className="diff-pool-title">Diff Pool</span>
            {pool.map((id) => {
              const row = state.rows.find((r) => r.id === id)
              if (!row) return null
              return (
                <span className={'diff-pool-item' + (poolSelection === id ? ' selected' : '')} key={id} onClick={() => setPoolSelection(id)} onContextMenu={(e) => { e.preventDefault(); setPoolSelection(id); setPoolMenu({ x: e.clientX, y: e.clientY, id }) }}>
                  <span className="mono">{rowLabel(row)}</span>
                  <button className="diff-pool-btn" title="Set as A (left)" onClick={() => setLeftId(id)}>
                    A
                  </button>
                  <button className="diff-pool-btn" title="Set as B (right)" onClick={() => setRightId(id)}>
                    B
                  </button>
                  <button
                    className="diff-pool-btn danger"
                    title="Remove from pool"
                    onClick={() => setPool((prev) => prev.filter((p) => p !== id))}
                  >
                    ✕
                  </button>
                </span>
              )
            })}
          </div>
        )}
        {!leftId && !rightId && <div className="detail-empty"><strong>No Item Selection</strong><p>Press Ctrl+Y or right-click a request and choose Add to Diff Pool.</p><p>You can also open Diff from the Tools menu.</p></div>}
        {error && <div className="diff-error">{error}</div>}
        <div className="diff-col-headers">
          <div className="diff-col-header">A{leftRow ? ` — ${rowLabel(leftRow)}` : ''}</div>
          <div className="diff-col-header">B{rightRow ? ` — ${rowLabel(rightRow)}` : ''}</div>
        </div>
        {mode === 'side' ? (
          <div className="diff-grid">
            {sideRows.map((row, i) => (
              <Fragment key={i}>
                {renderCell(row.left, 'a')}
                {renderCell(row.right, 'b')}
              </Fragment>
            ))}
          </div>
        ) : (
          <div className="diff-grid unified">
            {diff.map((line, i) => (
              <div key={i} className={`diff-cell ${line.type}`}>
                <span className="diff-ln">{line.aLine ?? ''}</span>
                <span className="diff-ln">{line.bLine ?? ''}</span>
                <span className="diff-text">{line.text.length > 0 ? line.text : ' '}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </ModalWindow>
  )
}

function rowLabel(r: TrafficRow): string {
  return `#${r.seq} ${r.request.method} ${r.request.host}${r.request.path}`
}

/** JSON.stringify with recursively sorted object keys (Sort JSON Key). */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

async function fetchBodyText(id: string, side: 'request' | 'response', sortHeaders = false): Promise<{ text: string; error: string }> {
  if (!id) return { text: '', error: '' }
  // unified reader: imported session/HAR rows resolve from the local cache
  const detail = await getDetailForSave(id)
  if (!detail) return { text: '', error: '' }
  if (sortHeaders) { const headers = [...(side === 'request' ? detail.request.headers : detail.response?.headers ?? [])].sort((a,b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())).map(h => `${h.name}: ${h.value}`).join('\n'); const body = side === 'request' ? detail.request.body : detail.response?.body; return { text: headers + '\n\n' + (body ? base64ToText(body) : ''), error: '' } }
  if (side === 'request') {
    if (!detail.request.body) return { text: '', error: '' }
    return { text: base64ToText(detail.request.body), error: '' }
  }
  if (!detail.response?.body) {
    return { text: '', error: detail.error ? `#${detail.seq}: ${detail.error}` : '' }
  }
  return { text: base64ToText(detail.response.body), error: '' }
}

function renderCell(line: DiffLine | null, side: 'a' | 'b'): React.JSX.Element {
  if (!line) return <div className="diff-cell empty" />
  const lineNo = side === 'a' ? line.aLine : line.bLine
  return (
    <div className={`diff-cell ${line.type}`}>
      <span className="diff-ln">{lineNo ?? ''}</span>
      <span className="diff-text">{line.text.length > 0 ? line.text : ' '}</span>
    </div>
  )
}
