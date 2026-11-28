import { base64ToText } from '../../utils/bodyText'
// Server-Sent Events inspector: parses a text/event-stream body
// (blank-line separated events with event:/data:/id:/retry: fields).
import { useMemo, useState } from 'react'
import './SseView.css'
import { mergeOpenAiSse } from '../../utils/sse'

const PREVIEW_LEN = 240

interface SseEvent {
  event: string // 'message' when the event field is absent
  data: string
  id?: string
  retry?: string
}

export function SseView({ body, streaming, initialMode = 'events' }: { body?: string; streaming?: boolean; initialMode?: 'events' | 'openai' }): React.JSX.Element {
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const [mode, setMode] = useState(initialMode)

  const events = useMemo(() => (body ? parseSse(decodeBody(body)) : []), [body])
  const merged = useMemo(() => mergeOpenAiSse(body ? decodeBody(body) : ''), [body])

  const toggle = (i: number): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(i)) {
        next.delete(i)
      } else {
        next.add(i)
      }
      return next
    })
  }

  return (
    <div className="sse-view">
      <div className="sse-stats">
        <button className="ws-filter-btn" aria-pressed={mode === 'events'} onClick={() => setMode('events')}>Events</button>{' '}
        <button className="ws-filter-btn" aria-pressed={mode === 'openai'} onClick={() => setMode('openai')}>OpenAI · merged text</button>{' '}
        {events.length} event{events.length === 1 ? '' : 's'}
        {streaming ? ' · stream in progress…' : ''}
      </div>
      {mode === 'openai' && <div className="sse-merged">
        <button className="ws-filter-btn" onClick={() => void navigator.clipboard.writeText(merged.text)} disabled={!merged.text}>Copy merged text</button>
        {!merged.recognized && <p>No OpenAI text events found. Supports Completions, Chat Completions and Responses API streams.</p>}
        {!!merged.invalid && <p>{merged.invalid} incomplete or invalid JSON event(s) skipped.</p>}
        {merged.channels.map(channel => <section key={channel.name}>{merged.channels.length > 1 && <h4>{channel.name}</h4>}<pre>{channel.text}</pre></section>)}
      </div>}
      <div className="sse-list" hidden={mode !== 'events'}>
        <div className="sse-cols">
          <div className="sse-col" style={{ width: 44 }}>#</div>
          <div className="sse-col" style={{ width: 120 }}>Event</div>
          <div className="sse-col" style={{ width: 110 }}>ID</div>
          <div className="sse-col">Data</div>
        </div>
        <div className="sse-rows">
          {events.map((ev, i) => {
            const isLong = ev.data.length > PREVIEW_LEN
            const open = expanded.has(i)
            return (
              <div
                key={i}
                className={'sse-row' + (isLong ? ' expandable' : '')}
                onClick={() => {
                  if (isLong) toggle(i)
                }}
                title={isLong ? (open ? 'Click to collapse' : 'Click to expand') : undefined}
              >
                <div className="sse-idx" style={{ width: 44 }}>{i + 1}</div>
                <div className="sse-event" style={{ width: 120 }}>{ev.event}</div>
                <div className="sse-id" style={{ width: 110 }}>{ev.id ?? ''}</div>
                <div className={'sse-data mono' + (open ? ' open' : '')}>
                  {open || !isLong ? ev.data : ev.data.slice(0, PREVIEW_LEN) + '…'}
                </div>
              </div>
            )
          })}
          {events.length === 0 && <div className="sse-empty">No SSE events captured</div>}
        </div>
      </div>
    </div>
  )
}

/** base64 body -> utf8 text (may be lossy for non-text payloads). */
function decodeBody(b64: string): string {
  return base64ToText(b64)
}

/** Parse SSE text: events separated by blank lines, "field: value" lines inside. */
export function parseSse(text: string): SseEvent[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const events: SseEvent[] = []
  for (const block of normalized.split('\n\n')) {
    let event = ''
    const dataLines: string[] = []
    let id: string | undefined
    let retry: string | undefined
    let hasFields = false
    for (const line of block.split('\n')) {
      if (line.length === 0 || line.startsWith(':')) continue // comment / empty
      const colon = line.indexOf(':')
      const field = colon >= 0 ? line.slice(0, colon) : line
      let value = colon >= 0 ? line.slice(colon + 1) : ''
      if (value.startsWith(' ')) value = value.slice(1) // spec: strip one leading space
      switch (field) {
        case 'event':
          event = value
          hasFields = true
          break
        case 'data':
          dataLines.push(value)
          hasFields = true
          break
        case 'id':
          id = value
          hasFields = true
          break
        case 'retry':
          retry = value
          hasFields = true
          break
        default:
          break // unknown fields are ignored per spec
      }
    }
    if (!hasFields) continue
    events.push({ event: event || 'message', data: dataLines.join('\n'), id, retry })
  }
  return events
}
