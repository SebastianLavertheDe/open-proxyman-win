import { base64ToText, utf8ToBase64 } from '../utils/bodyText'
// Breakpoint interception bar: edit and execute/refuse/drop paused traffic.
// Request direction additionally supports retargeting (URL/method edit).
import { useEffect, useState } from 'react'
import { api } from '../api'
import { trafficStore } from '../store/traffic'
import type { HeaderEntry, PendingBreakpoint } from '@shared/protocol'
import './BreakpointBar.css'

export function BreakpointBar({ pending }: { pending: PendingBreakpoint | null }): React.JSX.Element | null {
  const [headers, setHeaders] = useState<HeaderEntry[]>([])
  const [body, setBody] = useState('')
  const [status, setStatus] = useState('')
  const [refuseStatus, setRefuseStatus] = useState('503')
  const [url, setUrl] = useState('')
  const [method, setMethod] = useState('')

  useEffect(() => {
    if (pending) {
      setHeaders(pending.headers.map((h) => ({ ...h })))
      setBody(pending.body ? base64ToText(pending.body) : '')
      setStatus(pending.status ? String(pending.status) : '')
      setUrl(pending.url)
      setMethod(pending.method)
    }
  }, [pending?.id])

  if (!pending) return null

  const resolve = async (action: 'execute' | 'drop' | 'refuse'): Promise<void> => {
    await api.engineBreakpointResolve({
      pendingId: pending.id,
      action,
      headers,
      body: body ? utf8ToBase64(body) : undefined,
      status: status ? parseInt(status, 10) : undefined,
      statusCode: action === 'refuse' ? parseInt(refuseStatus, 10) || 503 : undefined,
      url: pending.direction === 'request' && url && url !== pending.url ? url : undefined,
      method: pending.direction === 'request' && method && method.toUpperCase() !== pending.method ? method.toUpperCase() : undefined
    })
    trafficStore.removeBreakpoint(pending.id)
  }

  /** Send the original request/response untouched (Proxyman "Continue Original"). */
  const continueOriginal = async (): Promise<void> => {
    await api.engineBreakpointResolve({
      pendingId: pending.id,
      action: 'execute',
      headers: pending.headers,
      body: pending.body ?? undefined,
      status: pending.status,
      url: undefined,
      method: undefined
    })
    trafficStore.removeBreakpoint(pending.id)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void resolve('execute')
  }

  return (
    <div className="breakpoint-bar" onKeyDown={onKeyDown}>
      <div className="bp-header">
        <span className="bp-title">⏸ Breakpoint: {pending.direction === 'request' ? 'Request' : 'Response'}</span>
        {pending.direction === 'request' ? (
          <span className="bp-url-edit">
            <input className="bp-method mono" value={method} onChange={(e) => setMethod(e.target.value)} spellCheck={false} title="Method" />
            <input className="bp-url-input mono" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} title="Request URL (scheme://host[:port]/path)" />
          </span>
        ) : (
          <span className="bp-url">
            {pending.method} {pending.url}
          </span>
        )}
        <button className="bp-btn primary" title="Send the edited request/response (Ctrl+Enter)" onClick={() => void resolve('execute')}>
          Apply &amp; Execute
        </button>
        <button className="bp-btn" title="Continue with the original, unedited message" onClick={() => void continueOriginal()}>
          Continue Original
        </button>
        <button className="bp-btn refuse" title="Skip the upstream and answer with the status code" onClick={() => void resolve('refuse')}>
          Return {refuseStatus || 503}
        </button>
        <input className="bp-refuse-status" value={refuseStatus} onChange={(e) => setRefuseStatus(e.target.value)} title="Refuse status code" />
        <button className="bp-btn danger" onClick={() => void resolve('drop')}>
          Drop
        </button>
      </div>
      <div className="bp-body">
        <div className="bp-headers">
          <div className="bp-subtitle">Headers</div>
          <div className="bp-header-rows">
            {headers.map((h, i) => (
              <div className="bp-header-row" key={i}>
                <input
                  value={h.name}
                  onChange={(e) => {
                    const next = [...headers]
                    next[i] = { ...next[i], name: e.target.value }
                    setHeaders(next)
                  }}
                />
                <input
                  value={h.value}
                  onChange={(e) => {
                    const next = [...headers]
                    next[i] = { ...next[i], value: e.target.value }
                    setHeaders(next)
                  }}
                />
                <button
                  className="bp-del"
                  onClick={() => setHeaders(headers.filter((_, idx) => idx !== i))}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
          <button className="bp-add" onClick={() => setHeaders([...headers, { name: '', value: '' }])}>
            + Add Header
          </button>
        </div>
        <div className="bp-right">
          {pending.direction === 'response' && (
            <div className="bp-status-row">
              <label>Status</label>
              <input value={status} onChange={(e) => setStatus(e.target.value)} placeholder="200" />
            </div>
          )}
          <div className="bp-subtitle">Body</div>
          <textarea className="bp-textarea mono" value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} />
        </div>
      </div>
    </div>
  )
}
