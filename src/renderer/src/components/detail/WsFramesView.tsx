// WebSocket frames inspector: direction filter + text/hex detail modes.
import { useMemo, useState } from 'react'
import type { WsFrameInfo } from '@shared/protocol'
import './WsFramesView.css'
import { TreeView } from './BodyView'
import { inspectWebSocketPayload } from '../../utils/websocketPreview'

export function WsFramesView({ frames }: { frames: WsFrameInfo[] }): React.JSX.Element {
  const [selected, setSelected] = useState<number | null>(null)
  const [direction, setDirection] = useState<'all' | 'send' | 'receive'>('all')
  const [mode, setMode] = useState<'text' | 'json' | 'tree' | 'hex' | 'protobuf' | 'messagepack'>('text')
  const [search, setSearch] = useState('')
  const [hidePing, setHidePing] = useState(false)

  const visible = useMemo(
    () => frames.filter(f => (direction === 'all' || f.direction === direction) && (!hidePing || f.opcode !== 9 && f.opcode !== 10) && (!search || decodeFrame(f).toLowerCase().includes(search.toLowerCase()))),
    [frames, direction, hidePing, search]
  )
  const frame = selected === null ? undefined : visible[selected]
  const payload = useMemo(() => frame ? inspectWebSocketPayload(frame.data) : null, [frame])

  return (
    <div className="ws-view">
      <div className="ws-toolbar">
        <div className="ws-filters">
          {(['all', 'send', 'receive'] as const).map((d) => (
            <button key={d} className={'ws-filter-btn' + (direction === d ? ' active' : '')} onClick={() => setDirection(d)}>
              {d === 'all' ? 'All' : d === 'send' ? '↑ Sent' : '↓ Received'}
            </button>
          ))}
        </div>
        <input aria-label="Search WebSocket messages" placeholder="Filter messages" value={search} onChange={e => { setSearch(e.target.value); setSelected(null) }} />
        <label><input type="checkbox" checked={hidePing} onChange={e => { setHidePing(e.target.checked); setSelected(null) }} />Hide Ping/Pong</label>
      </div>
      <div className="ws-list">
        <div className="ws-cols">
          <div className="ws-col" style={{ width: 70 }}>Direction</div>
          <div className="ws-col" style={{ width: 60 }}>Opcode</div>
          <div className="ws-col" style={{ width: 80 }}>Size</div>
          <div className="ws-col">Preview</div>
        </div>
        <div className="ws-rows">
          {visible.map((f, i) => {
            const text = decodeFrame(f)
            return (
              <div
                key={`${f.timestamp}-${i}`}
                className={'ws-row' + (selected === i ? ' selected' : '')}
                onClick={() => setSelected(i)}
              >
                <div className={'ws-dir ' + f.direction} style={{ width: 70 }}>
                  {f.direction === 'send' ? '↑ Send' : '↓ Receive'}
                </div>
                <div className="ws-op" style={{ width: 60 }}>
                  {opcodeName(f.opcode)}
                </div>
                <div className="ws-size" style={{ width: 80 }}>{f.payloadLength} B</div>
                <div className="ws-preview mono">{text.length > 200 ? text.slice(0, 200) + '…' : text}</div>
              </div>
            )
          })}
          {visible.length === 0 && <div className="ws-empty">No message selected</div>}
        </div>
      </div>
      {selected !== null && visible[selected] && (
        <div className="ws-detail">
          <div className="ws-preview-tabs" role="tablist" aria-label="WebSocket payload preview">
            {(['text','json','tree','hex','protobuf','messagepack'] as const).map(value => <button role="tab" aria-selected={mode === value} key={value} className={'ws-filter-btn' + (mode === value ? ' active' : '')} onClick={() => setMode(value)}>{({text:'Text',json:'JSON',tree:'Tree',hex:'HEX',protobuf:'Protobuf',messagepack:'MessagePack'})[value]}</button>)}
            <button className="ws-filter-btn" onClick={() => void navigator.clipboard.writeText(mode === 'hex' ? toHexDump(visible[selected]) : mode === 'protobuf' ? payload?.protobuf ?? '' : mode === 'messagepack' ? JSON.stringify(payload?.messagepack, null, 2) ?? '' : payload?.json !== undefined && mode !== 'text' ? JSON.stringify(payload.json, null, 2) : payload?.text ?? '')}>Copy</button>
          </div>
          <div className="ws-detail-header">
            Frame #{selected + 1} · {visible[selected].direction === 'send' ? 'Send' : 'Receive'} · {visible[selected].payloadLength} B ·{' '}
            {new Date(visible[selected].timestamp).toLocaleTimeString()}
            {visible[selected].inflated && ' · inflated (permessage-deflate)'}
          </div>
          {mode === 'tree' && payload?.json !== undefined ? <div className="ws-tree"><TreeView data={payload.json} sort={false} /></div> : <pre className="ws-frame-body mono">{mode === 'hex' ? toHexDump(visible[selected]) : mode === 'json' || mode === 'tree' ? payload?.json !== undefined ? JSON.stringify(payload.json, null, 2) : 'This message is not valid JSON.' : mode === 'protobuf' ? payload?.protobuf ? 'Schema-less Protobuf interpretation (inferred field types)\n\n' + payload.protobuf : 'This message could not be decoded as Protobuf.' : mode === 'messagepack' ? payload?.messagepack !== undefined ? JSON.stringify(payload.messagepack, null, 2) : 'This message is not valid MessagePack.' : payload?.text}</pre>}
        </div>
      )}
    </div>
  )
}

function opcodeName(op: number): string {
  switch (op) {
    case 0x0:
      return 'continuation'
    case 0x1:
      return 'text'
    case 0x2:
      return 'binary'
    case 0x8:
      return 'close'
    case 0x9:
      return 'ping'
    case 0xa:
      return 'pong'
    default:
      return `0x${op.toString(16)}`
  }
}

function frameBytes(f: WsFrameInfo): Uint8Array {
  try {
    const bin = atob(f.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  } catch {
    return new Uint8Array(0)
  }
}

function decodeFrame(f: WsFrameInfo): string {
  const bytes = frameBytes(f)
  if (f.opcode === 0x2) {
    return `<binary ${bytes.length} bytes> ${[...bytes.slice(0, 32)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`
  }
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return '<undecodable>'
  }
}

function toHexDump(f: WsFrameInfo): string {
  const bytes = frameBytes(f)
  const lines: string[] = []
  const limit = Math.min(bytes.length, 16 * 1024)
  for (let off = 0; off < limit; off += 16) {
    const slice = bytes.subarray(off, Math.min(off + 16, bytes.length))
    const hex = [...slice].map((b) => b.toString(16).padStart(2, '0')).join(' ')
    const ascii = [...slice].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${ascii}`)
  }
  if (bytes.length > limit) lines.push(`… truncated (${bytes.length - limit} more bytes)`)
  return lines.join('\n')
}
