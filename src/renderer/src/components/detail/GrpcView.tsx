// gRPC inspector: decodes length-prefixed message frames
// (1 byte compressed flag + 4 bytes big-endian length + payload).
// Frames come either from the engine-captured GrpcMessageInfo list or are
// parsed locally from the base64 body of the selected side. Payloads get a
// schema-less protobuf wire decode view in addition to hex/UTF-8, plus an
// optional .proto import for typed field decoding (Proxyman's Protobuf tool).
import { useMemo, useState } from 'react'
import type { GrpcMessageInfo } from '@shared/protocol'
import { decodeProtobuf, renderProtoTree } from '../../utils/protobuf'
import { decodeWithSchema, parseProto, renderSchemaTree, type ProtoSchema } from '../../utils/protoschema'
import { api } from '../../api'
import './GrpcView.css'

const MAX_MESSAGES = 64
const MAX_HEX_BYTES = 2048

interface GrpcMessage {
  direction: 'send' | 'receive'
  compressed: boolean
  data: Uint8Array
}

interface HexLine {
  offset: string
  hex: string
  ascii: string
}

export function GrpcView({
  body,
  messages,
  direction
}: {
  body?: string
  messages: GrpcMessageInfo[]
  direction: 'send' | 'receive'
}): React.JSX.Element {
  const [selected, setSelected] = useState<number | null>(null)
  const [showProto, setShowProto] = useState(true)
  // imported .proto schema (Proxyman Protobuf-tool parity)
  const [proto, setProto] = useState<{ schema: ProtoSchema; message: string } | null>(null)
  const [protoError, setProtoError] = useState<string | null>(null)

  const loadProto = async (): Promise<void> => {
    setProtoError(null)
    const picked = await api.openData({ title: 'Import .proto schema', extensions: ['proto', 'prototext'] })
    if (!picked.ok || !picked.base64) return
    try {
      const text = new TextDecoder('utf-8').decode(Uint8Array.from(atob(picked.base64), (c) => c.charCodeAt(0)))
      const schema = parseProto(text)
      const names = Object.keys(schema.messages)
      setProto({ schema, message: names[0] })
    } catch (err) {
      setProtoError(`Could not parse .proto: ${(err as Error).message}`)
    }
  }

  const parsed = useMemo(() => collectMessages(body, messages, direction), [body, messages, direction])

  if (parsed.list.length === 0) {
    return <div className="grpc-empty">No gRPC messages captured</div>
  }

  const sel = selected !== null ? parsed.list[selected] : undefined
  const dump = sel ? hexDump(sel.data) : null
  const text = sel ? utf8Attempt(sel.data) : null

  return (
    <div className="grpc-view">
      <div className="grpc-list">
        <div className="grpc-cols">
          <div className="grpc-col" style={{ width: 90 }}>Direction</div>
          <div className="grpc-col" style={{ width: 44 }}>#</div>
          <div className="grpc-col" style={{ width: 96 }}>Flags</div>
          <div className="grpc-col" style={{ width: 84 }}>Size</div>
          <div className="grpc-col">Payload</div>
        </div>
        <div className="grpc-rows">
          {parsed.list.map((m, i) => (
            <div
              key={i}
              className={'grpc-row' + (selected === i ? ' selected' : '')}
              onClick={() => setSelected(i)}
            >
              <div className={'grpc-dir ' + m.direction} style={{ width: 90 }}>
                {m.direction === 'send' ? '↑ Send' : '↓ Receive'}
              </div>
              <div className="grpc-size" style={{ width: 44 }}>{i + 1}</div>
              <div className="grpc-size" style={{ width: 96 }}>{m.compressed ? 'compressed' : '—'}</div>
              <div className="grpc-size" style={{ width: 84 }}>{m.data.length} B</div>
              <div className="grpc-preview mono">{previewOf(m)}</div>
            </div>
          ))}
        </div>
      </div>
      {parsed.truncated && (
        <div className="grpc-truncated">
          Showing first {MAX_MESSAGES} messages — remaining frames hidden for performance
        </div>
      )}
      {sel && dump && text && (
        <div className="grpc-detail">
          <div className="grpc-detail-header">
            Message #{(selected ?? 0) + 1} · {sel.direction === 'send' ? 'Send' : 'Receive'} · {sel.data.length} B
            {sel.compressed ? ' · compressed' : ''}
            <span className="grpc-proto-toggle">
              {proto && (
                <select
                  className="grpc-proto-select"
                  value={proto.message}
                  onChange={(e) => setProto({ ...proto, message: e.target.value })}
                >
                  {[...new Set(Object.keys(proto.schema.messages))].sort().map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              )}
              <button className="grpc-proto-load" title="Import a .proto file for typed field decoding" onClick={() => void loadProto()}>
                {proto ? 'Change .proto…' : 'Load .proto…'}
              </button>
              <label>
                <input type="checkbox" checked={showProto} onChange={(e) => setShowProto(e.target.checked)} />
                protobuf view
              </label>
            </span>
          </div>
          {protoError && <div className="grpc-proto-error">{protoError}</div>}
          {showProto && proto && sel && (
            <pre className="grpc-proto mono">
              {(() => {
                const b64 = btoa(String.fromCharCode(...sel.data))
                const fields = decodeWithSchema(b64, proto.schema, proto.message)
                return fields && fields.length > 0 ? renderSchemaTree(fields) : '(payload does not match the selected message schema)'
              })()}
            </pre>
          )}
          {showProto && !proto && protoTree(sel.data) && <pre className="grpc-proto mono">{protoTree(sel.data)}</pre>}
          <div className="grpc-detail-body">
            <div className="grpc-hex mono">
              {dump.lines.map((l, i) => (
                <div className="grpc-hex-line" key={i}>
                  <span className="grpc-hex-offset">{l.offset}</span>
                  <span className="grpc-hex-bytes">{l.hex}</span>
                  <span className="grpc-hex-ascii">{l.ascii}</span>
                </div>
              ))}
              {dump.truncated && (
                <div className="grpc-hex-truncated">Hex dump truncated to the first {MAX_HEX_BYTES} bytes</div>
              )}
            </div>
            <div className="grpc-text-label">
              UTF-8 {text.clean ? 'decode' : '(not valid UTF-8 — lossy decode)'}
            </div>
            <pre className="grpc-text mono">{text.text.length > 0 ? text.text : '<binary payload>'}</pre>
          </div>
        </div>
      )}
    </div>
  )
}

/** Prefer engine-captured messages (they carry directions); fall back to body frames. */
function collectMessages(
  body: string | undefined,
  messages: GrpcMessageInfo[],
  direction: 'send' | 'receive'
): { list: GrpcMessage[]; truncated: boolean } {
  if (messages.length > 0) {
    const list: GrpcMessage[] = []
    for (const m of messages) {
      if (list.length >= MAX_MESSAGES) return { list, truncated: true }
      list.push({ direction: m.direction, compressed: m.compressed, data: b64ToBytes(m.data) })
    }
    return { list, truncated: messages.length > list.length }
  }
  if (body) {
    return parseBodyFrames(b64ToBytes(body), direction)
  }
  return { list: [], truncated: false }
}

/** Split a wire-format byte stream into length-prefixed frames (max MAX_MESSAGES). */
function parseBodyFrames(bytes: Uint8Array, direction: 'send' | 'receive'): { list: GrpcMessage[]; truncated: boolean } {
  const list: GrpcMessage[] = []
  let offset = 0
  let truncated = false
  while (offset + 5 <= bytes.length) {
    if (list.length >= MAX_MESSAGES) {
      truncated = true
      break
    }
    const compressed = bytes[offset] !== 0
    const length =
      ((bytes[offset + 1] << 24) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 8) | bytes[offset + 4]) >>> 0
    offset += 5
    const end = offset + length
    if (end > bytes.length) {
      // Incomplete trailing frame (stream cut off) — surface what we have.
      list.push({ direction, compressed, data: bytes.subarray(offset) })
      truncated = true
      break
    }
    list.push({ direction, compressed, data: bytes.subarray(offset, end) })
    offset = end
  }
  return { list, truncated }
}

function b64ToBytes(b64: string): Uint8Array {
  try {
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  } catch {
    return new Uint8Array(0)
  }
}

function previewOf(m: GrpcMessage): string {
  if (m.data.length === 0) return '<empty>'
  const { text, clean } = utf8Attempt(m.data)
  if (clean && text.length > 0) {
    return text.length > 160 ? text.slice(0, 160) + '…' : text
  }
  return `<binary ${m.data.length} bytes>`
}

/** 16-bytes-per-line offset/hex/ascii dump (mirrors BodyView's hex view). */
function hexDump(data: Uint8Array, maxBytes = MAX_HEX_BYTES): { lines: HexLine[]; truncated: boolean } {
  const view = data.length > maxBytes ? data.subarray(0, maxBytes) : data
  const lines: HexLine[] = []
  for (let base = 0; base < view.length; base += 16) {
    const slice = view.subarray(base, Math.min(base + 16, view.length))
    const hexParts: string[] = []
    const ascii: string[] = []
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i]
      hexParts.push(b.toString(16).padStart(2, '0'))
      ascii.push(b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.')
    }
    lines.push({
      offset: base.toString(16).padStart(8, '0'),
      hex: hexParts.join(' ').padEnd(47),
      ascii: ascii.join('').padEnd(16)
    })
  }
  return { lines, truncated: data.length > view.length }
}

function utf8Attempt(data: Uint8Array): { text: string; clean: boolean } {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(data)
  return { text, clean: !text.includes('\uFFFD') }
}

/** Schema-less protobuf wire decode; null when the payload is not protobuf. */
function protoTree(data: Uint8Array): string | null {
  if (data.length === 0) return null
  let b64: string
  try {
    b64 = btoa(String.fromCharCode(...data.subarray(0, 256 * 1024)))
  } catch {
    return null
  }
  const decoded = decodeProtobuf(b64)
  if (!decoded || decoded.truncated) return null
  const rendered = renderProtoTree(decoded.fields)
  return rendered.length > 0 ? rendered : null
}
