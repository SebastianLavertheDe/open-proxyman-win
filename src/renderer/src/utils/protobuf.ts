// Schema-less protobuf wire-format decoder (renderer side).
// Walks the wire types and renders a field tree: field numbers, wire types,
// varints, fixed bits, length-delimited strings (printable) or nested
// messages (heuristic) or hex. Good-enough for gRPC payload inspection when
// no .proto schema is available — mirrors protobuf-inspector behavior.

export interface ProtoField {
  /** field number from the tag */
  field: number
  /** wire type 0..5 */
  wire: number
  /** rendered summary of the value */
  summary: string
  /** heuristic zigzag (sint32/sint64) reading of a wire-type-0 varint */
  zigzag?: string
  /** nested fields when a length-delimited value parsed as a message */
  children?: ProtoField[]
  /** start/end offsets in the source buffer (for debugging) */
  start: number
  end: number
}

export interface DecodeResult {
  fields: ProtoField[]
  /** bytes that could not be parsed (payload was probably not protobuf) */
  truncated: boolean
}

function isProbablyPrintable(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false
  let printable = 0
  const n = Math.min(bytes.length, 200)
  for (let i = 0; i < n; i++) {
    const b = bytes[i]
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 128) printable++
  }
  return printable / n > 0.85
}

function looksLikeMessage(bytes: Uint8Array): boolean {
  // heuristic: the first byte must be a plausible tag (field >= 1, wire type
  // 0/1/2/5) and at least one field must parse cleanly
  if (bytes.length < 2) return false
  const first = bytes[0]
  const wire = first & 0x07
  if (first < 8 || wire > 5 || wire === 3 || wire === 4) return false
  return true
}

/**
 * Zigzag (sint32/sint64) reading of a wire varint — same formula as the
 * schema path in protoschema.ts. The heuristic decoder cannot tell int,
 * uint and sint field types apart on the wire, so the value is displayed
 * alongside the raw reading instead of replacing it (a signed field is no
 * longer mislabeled as a plain unsigned int).
 */
function zigzagDecode(v: bigint): bigint {
  return (v >> 1n) ^ -(v & 1n)
}

function decodeVarint(bytes: Uint8Array, offset: number): { value: bigint; end: number } | null {
  let result = 0n
  let shift = 0n
  let pos = offset
  for (;;) {
    if (pos >= bytes.length || pos - offset > 10) return null
    const b = bytes[pos]
    result |= BigInt(b & 0x7f) << shift
    pos++
    if ((b & 0x80) === 0) return { value: result, end: pos }
    shift += 7n
  }
}

function decodeFields(bytes: Uint8Array, budget = { remaining: 100000 }, depth = 0): DecodeResult {
  if (depth > 64) return { fields: [], truncated: true }
  const fields: ProtoField[] = []
  let pos = 0
  let truncated = false
  while (pos < bytes.length) {
    if (--budget.remaining < 0) return { fields, truncated: true }
    const start = pos
    const tag = decodeVarint(bytes, pos)
    if (!tag) {
      truncated = true
      break
    }
    const fieldNumber = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    pos = tag.end
    if (fieldNumber < 1) {
      truncated = true
      break
    }
    switch (wire) {
      case 0: {
        const v = decodeVarint(bytes, pos)
        if (!v) {
          truncated = true
          pos = bytes.length
          break
        }
        pos = v.end
        fields.push({ field: fieldNumber, wire, summary: `varint ${v.value}`, zigzag: zigzagDecode(v.value).toString(), start, end: pos })
        break
      }
      case 1: {
        if (pos + 8 > bytes.length) {
          truncated = true
          pos = bytes.length
          break
        }
        const hex = [...bytes.slice(pos, pos + 8)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
        pos += 8
        fields.push({ field: fieldNumber, wire, summary: `fixed64 ${hex}`, start, end: pos })
        break
      }
      case 2: {
        const len = decodeVarint(bytes, pos)
        if (!len) {
          truncated = true
          pos = bytes.length
          break
        }
        pos = len.end
        const length = Number(len.value)
        if (pos + length > bytes.length) {
          truncated = true
          pos = bytes.length
          break
        }
        const content = bytes.subarray(pos, pos + length)
        pos += length
        let summary: string
        let children: ProtoField[] | undefined
        if (isProbablyPrintable(content)) {
          try {
            summary = `string (${length}B) "${new TextDecoder('utf-8', { fatal: false }).decode(content)}"`
          } catch {
            summary = `bytes (${length}B)`
          }
        } else if (looksLikeMessage(content)) {
          // Parse a candidate once. Probing recursively and then parsing it
          // again doubled work at every nesting level.
          const nested = decodeFields(content, budget, depth + 1)
          if (nested.fields.length && !nested.truncated) {
            children = nested.fields
            summary = `message (${length}B)`
          } else summary = `bytes (${length}B)`
        } else {
          const hex = [...content.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
          summary = `bytes (${length}B) ${hex}${length > 16 ? '…' : ''}`
        }
        fields.push({ field: fieldNumber, wire, summary, children, start, end: pos })
        break
      }
      case 5: {
        if (pos + 4 > bytes.length) {
          truncated = true
          pos = bytes.length
          break
        }
        const hex = [...bytes.slice(pos, pos + 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
        pos += 4
        fields.push({ field: fieldNumber, wire, summary: `fixed32 ${hex}`, start, end: pos })
        break
      }
      default: {
        // wire types 3/4 (groups) are deprecated; bail out
        truncated = true
        pos = bytes.length
        break
      }
    }
  }
  return { fields, truncated }
}

export function decodeProtobuf(base64: string): DecodeResult | null {
  let bin: string
  try {
    bin = atob(base64)
  } catch {
    return null
  }
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  if (bytes.length === 0) return null
  const result = decodeFields(bytes)
  if (result.fields.length === 0) return null
  return result
}

export function wireTypeName(wire: number): string {
  switch (wire) {
    case 0: return 'varint'
    case 1: return 'i64'
    case 2: return 'len'
    case 5: return 'i32'
    default: return `w${wire}`
  }
}

/** Render the field tree as indented text. */
export function renderProtoTree(fields: ProtoField[], indent = 0): string {
  const pad = '  '.repeat(indent)
  const lines: string[] = []
  for (const f of fields) {
    lines.push(`${pad}#${f.field} (${wireTypeName(f.wire)}): ${f.summary}${f.zigzag !== undefined ? ` (sint ${f.zigzag})` : ''}`)
    if (f.children && indent < 6) lines.push(renderProtoTree(f.children, indent + 1))
  }
  return lines.join('\n')
}
