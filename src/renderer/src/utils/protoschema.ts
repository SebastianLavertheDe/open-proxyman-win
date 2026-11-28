// .proto schema parsing + schema-driven protobuf wire decode (renderer side).
// Parses the practical subset of proto2/proto3 text files: messages (nested),
// enums, oneofs (flattened), map<k,v> fields, repeated/optional labels.
// option/import/reserved lines are ignored. Used by the gRPC view to decode
// captured messages with real field names/types (mirrors Proxyman's Protobuf
// tool, which imports .proto files).

export interface ProtoFieldDef {
  name: string
  number: number
  /** declared type name (string, int32, bool, message/enum name, ...) */
  type: string
  repeated: boolean
  /** map<k,v> fields decode as a length-delimited {key,value} entry per element */
  isMap: boolean
  mapKey?: 'string' | 'int'
  mapValue?: string
}

export interface ProtoMessageDef {
  /** simple name (and package-qualified name also registered in the schema) */
  name: string
  fields: ProtoFieldDef[]
  /** enum types declared inside this message (and file-level) */
  enums: Record<string, Record<string, number>>
}

export interface ProtoSchema {
  /** keyed by simple name AND package-qualified name when a package exists */
  messages: Record<string, ProtoMessageDef>
}

export interface SchemaField {
  name: string
  type: string
  value: string
  children?: SchemaField[]
}

const VARINT_TYPES = new Set(['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'bool'])
const FIXED64_TYPES = new Set(['double', 'fixed64', 'sfixed64'])
const FIXED32_TYPES = new Set(['float', 'fixed32', 'sfixed32'])
const LEN_TYPES = new Set(['string', 'bytes'])

/* --------------------------------- parser -------------------------------- */

interface Tok {
  t: 'word' | 'punct' | 'str'
  v: string
}

function tokenizeProto(src: string): Tok[] {
  // strip comments first
  const noComments = src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
  const toks: Tok[] = []
  let i = 0
  while (i < noComments.length) {
    const c = noComments[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '"') {
      let out = ''
      i++
      while (i < noComments.length && noComments[i] !== '"') {
        if (noComments[i] === '\\' && i + 1 < noComments.length) {
          out += noComments[i] + noComments[i + 1]
          i += 2
          continue
        }
        out += noComments[i]
        i++
      }
      i++
      toks.push({ t: 'str', v: out })
      continue
    }
    if (/[a-zA-Z_0-9.]/.test(c)) {
      let j = i
      while (j < noComments.length && /[a-zA-Z_0-9.]/.test(noComments[j])) j++
      toks.push({ t: 'word', v: noComments.slice(i, j) })
      i = j
      continue
    }
    toks.push({ t: 'punct', v: c })
    i++
  }
  return toks
}

class ProtoParser {
  private pos = 0
  private prefix = ''
  /** stack of enclosing message full names (for enum registration) */
  private msgStack: string[] = []
  constructor(private toks: Tok[], private schema: ProtoSchema) {}

  private peek(): Tok | undefined {
    return this.toks[this.pos]
  }
  private word(): string {
    const t = this.toks[this.pos]
    if (!t || t.t !== 'word') throw new Error('proto: expected identifier')
    this.pos++
    return t.v
  }
  private punct(v: string): boolean {
    const t = this.toks[this.pos]
    if (t && t.t === 'punct' && t.v === v) {
      this.pos++
      return true
    }
    return false
  }
  private expectPunct(v: string): void {
    if (!this.punct(v)) throw new Error(`proto: expected '${v}'`)
  }
  private skipUntilPunct(v: string): void {
    while (this.pos < this.toks.length && !this.punct(v)) this.pos++
  }

  parseTop(): void {
    while (this.pos < this.toks.length) {
      const t = this.peek()
      if (!t) break
      if (t.t === 'punct' && (t.v === ';' || t.v === '}')) {
        this.pos++
        continue
      }
      if (t.t !== 'word') {
        this.pos++
        continue
      }
      switch (t.v) {
        case 'syntax':
        case 'import':
        case 'option':
          this.pos++
          this.skipUntilPunct(';')
          break
        case 'package': {
          this.pos++
          const parts: string[] = []
          while (this.pos < this.toks.length) {
            const tk = this.toks[this.pos]
            if (tk.t === 'punct' && tk.v === ';') {
              this.pos++
              break
            }
            if (tk.t === 'word') parts.push(tk.v)
            this.pos++
          }
          this.prefix = parts.join('.')
          break
        }
        case 'message':
          this.pos++
          this.parseMessage(this.word())
          break
        case 'enum':
          this.pos++
          this.parseEnum(this.word())
          break
        case 'service':
        case 'extend':
          this.pos++
          this.word()
          this.skipBlock()
          break
        default:
          this.pos++
          break
      }
    }
  }

  private skipBlock(): void {
    // after the identifier of service/extend: optional { ... }
    this.skipUntilPunct('{')
    let depth = 1
    while (this.pos < this.toks.length && depth > 0) {
      const t = this.toks[this.pos]
      if (t.t === 'punct' && t.v === '{') depth++
      if (t.t === 'punct' && t.v === '}') depth--
      this.pos++
    }
  }

  private parseEnum(name: string): void {
    this.expectPunct('{')
    const values: Record<string, number> = {}
    while (!this.punct('}')) {
      const t = this.peek()
      if (!t) break
      if (t.t === 'word' && (t.v === 'option' || t.v === 'reserved')) {
        this.pos++
        this.skipUntilPunct(';')
        continue
      }
      const vName = this.word()
      this.expectPunct('=')
      const numTok = this.word()
      values[vName] = parseInt(numTok, 10) || 0
      while (this.punct(',') || this.punct(';')) {
        /* consume separators */
      }
    }
    // register into the enclosing message so field types resolve symbolically
    const top = this.msgStack[this.msgStack.length - 1]
    if (top) {
      const holder = this.schema.messages[top]
      if (holder) holder.enums = { ...holder.enums, [name]: values }
    }
    this.lastEnums[name] = values
  }

  private lastEnums: Record<string, Record<string, number>> = {}

  private parseMessage(name: string, qualifiedPath?: string): void {
    const full = qualifiedPath ?? (this.prefix ? `${this.prefix}.${name}` : name)
    const def: ProtoMessageDef = { name: full, fields: [], enums: {} }
    // inherit enums visible so far (shallow copy of references)
    def.enums = { ...this.lastEnums }
    this.schema.messages[name] = def
    if (full !== name) this.schema.messages[full] = def
    this.msgStack.push(full)
    this.expectPunct('{')
    while (!this.punct('}')) {
      const t = this.peek()
      if (!t) break
      if (!t || t.t === 'punct' && (t.v === ';' || t.v === '{' || t.v === '}')) {
        this.pos++
        continue
      }
      if (t.t === 'word' && t.v === 'message') {
        this.pos++
        const childName = this.word()
        this.parseMessage(childName, `${full}.${childName}`)
        continue
      }
      if (t.t === 'word' && t.v === 'enum') {
        this.pos++
        this.parseEnum(this.word())
        continue
      }
      if (t.t === 'word' && t.v === 'oneof') {
        this.pos++
        this.word() // name
        this.expectPunct('{')
        while (!this.punct('}')) {
          if (this.peek()?.t === 'punct' && this.toks[this.pos].v === ';') {
            this.pos++
            continue
          }
          const f = this.parseField()
          if (f) def.fields.push(f)
        }
        continue
      }
      if (t.t === 'word' && (t.v === 'option' || t.v === 'reserved' || t.v === 'extensions')) {
        this.pos++
        this.skipUntilPunct(';')
        continue
      }
      const f = this.parseField()
      if (f) def.fields.push(f)
    }
    this.msgStack.pop()
  }

  private parseField(): ProtoFieldDef | null {
    let repeated = false
    let type = this.word()
    if (type === 'repeated' || type === 'optional' || type === 'required') {
      repeated = type === 'repeated'
      type = this.word()
    }
    let isMap = false
    let mapKey: ProtoFieldDef['mapKey']
    let mapValue: string | undefined
    if (type === 'map' && this.punct('<')) {
      isMap = true
      const k = this.word()
      mapKey = k === 'string' ? 'string' : 'int'
      this.expectPunct(',')
      mapValue = this.word()
      this.expectPunct('>')
      type = 'map'
    }
    const name = this.word()
    this.expectPunct('=')
    const numTok = this.word()
    const number = parseInt(numTok, 10)
    // field options like [deprecated = true] / [packed = true]; separators
    for (;;) {
      const t = this.peek()
      if (!t) break
      if (t.t === 'punct' && t.v === '[') {
        let depth = 0
        do {
          const tk = this.toks[this.pos]
          if (tk.t === 'punct' && tk.v === '[') depth++
          if (tk.t === 'punct' && tk.v === ']') depth--
          this.pos++
        } while (depth > 0 && this.pos < this.toks.length)
        continue
      }
      if (t.t === 'punct' && (t.v === ',' || t.v === ';')) {
        this.pos++
        if (t.v === ';') break
        continue
      }
      break
    }
    if (!Number.isFinite(number)) return null
    return { name, number, type, repeated, isMap, mapKey, mapValue }
  }
}

/** Parse a .proto file into a message schema. Throws on malformed input. */
export function parseProto(text: string): ProtoSchema {
  const schema: ProtoSchema = { messages: {} }
  const parser = new ProtoParser(tokenizeProto(text), schema)
  parser.parseTop()
  if (Object.keys(schema.messages).length === 0) throw new Error('no message definitions found')
  return schema
}

/* -------------------------- schema-driven decode ------------------------- */

interface RawEntry {
  field: number
  wire: number
  varint?: bigint
  bytes?: Uint8Array
}

function readRawEntries(bytes: Uint8Array): RawEntry[] | null {
  const out: RawEntry[] = []
  let pos = 0
  while (pos < bytes.length) {
    let tag = 0n
    let shift = 0n
    for (;;) {
      if (pos >= bytes.length) return null
      const b = bytes[pos]
      tag |= BigInt(b & 0x7f) << shift
      pos++
      if ((b & 0x80) === 0) break
      shift += 7n
      if (shift > 63n) return null
    }
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    const entry: RawEntry = { field, wire }
    switch (wire) {
      case 0: {
        let v = 0n
        let s = 0n
        for (;;) {
          if (pos >= bytes.length) return null
          const b = bytes[pos]
          v |= BigInt(b & 0x7f) << s
          pos++
          if ((b & 0x80) === 0) break
          s += 7n
        }
        entry.varint = v
        break
      }
      case 1:
        if (pos + 8 > bytes.length) return null
        entry.bytes = bytes.slice(pos, pos + 8)
        pos += 8
        break
      case 2: {
        let len = 0n
        let s = 0n
        for (;;) {
          if (pos >= bytes.length) return null
          const b = bytes[pos]
          len |= BigInt(b & 0x7f) << s
          pos++
          if ((b & 0x80) === 0) break
          s += 7n
        }
        const n = Number(len)
        if (n < 0 || pos + n > bytes.length) return null
        entry.bytes = bytes.slice(pos, pos + n)
        pos += n
        break
      }
      case 5:
        if (pos + 4 > bytes.length) return null
        entry.bytes = bytes.slice(pos, pos + 4)
        pos += 4
        break
      default:
        return null
    }
    out.push(entry)
  }
  return out
}

function zigzag(v: bigint): bigint {
  return (v >> 1n) ^ -(v & 1n)
}

function varintToNumber(v: bigint, type: string): string {
  switch (type) {
    case 'bool':
      return v !== 0n ? 'true' : 'false'
    case 'sint32':
    case 'sint64':
      return zigzag(v).toString()
    case 'int32':
    case 'sfixed32':
      return Number(BigInt.asIntN(32, v)).toString()
    case 'uint32':
      return Number(BigInt.asUintN(32, v)).toString()
    case 'uint64':
    case 'int64':
      return v.toString()
    default:
      return v.toString()
  }
}

function fixedToNumber(bytes: Uint8Array, type: string): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  switch (type) {
    case 'double':
      return view.getFloat64(0, true).toString()
    case 'float':
      return view.getFloat32(0, true).toString()
    case 'fixed64':
      return view.getBigUint64(0, true).toString()
    case 'sfixed64':
      return view.getBigInt64(0, true).toString()
    case 'fixed32':
      return view.getUint32(0, true).toString()
    case 'sfixed32':
      return view.getInt32(0, true).toString()
    default:
      return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')
  }
}

/** Decode one wire value per the field's declared type. */
function decodeTyped(entry: RawEntry, def: ProtoFieldDef, schema: ProtoSchema, enums: Record<string, Record<string, number>>): SchemaField {
  const { name, type } = def
  const base: SchemaField = { name, type, value: '' }
  if (entry.wire === 0 && entry.varint !== undefined) {
    if (VARINT_TYPES.has(type)) {
      base.value = varintToNumber(entry.varint, type)
      // enum numeric -> symbolic name when known
      if (!VARINT_TYPES.has(type) || type === 'bool') return base
      const enumVals = enums[type]
      if (enumVals) {
        const n = Number(entry.varint)
        const match = Object.entries(enumVals).find(([, num]) => num === n)
        if (match) base.value = `${match[0]} (${n})`
      }
      return base
    }
    const enumVals = enums[type]
    if (enumVals) {
      const n = Number(entry.varint)
      const match = Object.entries(enumVals).find(([, num]) => num === n)
      base.value = match ? `${match[0]} (${n})` : String(n)
      return base
    }
    base.value = entry.varint.toString()
    return base
  }
  if (entry.wire === 1 && entry.bytes) {
    base.value = FIXED64_TYPES.has(type) ? fixedToNumber(entry.bytes, type) : [...entry.bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')
    return base
  }
  if (entry.wire === 5 && entry.bytes) {
    base.value = FIXED32_TYPES.has(type) ? fixedToNumber(entry.bytes, type) : [...entry.bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')
    return base
  }
  if (entry.wire === 2 && entry.bytes) {
    if (type === 'string') {
      base.value = `"${new TextDecoder('utf-8', { fatal: false }).decode(entry.bytes)}"`
      return base
    }
    if (type === 'bytes') {
      base.value = `${entry.bytes.length}B ${[...entry.bytes.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}${entry.bytes.length > 12 ? '…' : ''}`
      return base
    }
    if (def.isMap && def.mapKey !== undefined) {
      // map entry: a mini message with fields 1=key, 2=value
      const keyDef: ProtoFieldDef = { name: 'key', number: 1, type: def.mapKey === 'string' ? 'string' : 'int64', repeated: false, isMap: false }
      const valueDef: ProtoFieldDef = { name: 'value', number: 2, type: def.mapValue ?? 'string', repeated: false, isMap: false }
      const children = decodeMessageRaw(entry.bytes, schema, enums, [keyDef, valueDef])
      base.value = '{...}'
      base.children = children ?? undefined
      return base
    }
    const nested = schema.messages[type] ?? schema.messages[qualifySimple(type)]
    if (nested) {
      base.value = `${type} {...}`
      base.children = decodeMessageRaw(entry.bytes, schema, { ...(nested.enums ?? {}), ...(schema.messages[nested.name]?.enums ?? {}) }, nested.fields) ?? undefined
      return base
    }
    // unknown message type: printable string or hex fallback
    const text = new TextDecoder('utf-8', { fatal: false }).decode(entry.bytes)
    base.value = /[^\x09\x0a\x0d\x20-\x7e]/.test(text.slice(0, 64)) ? `${entry.bytes.length}B (unknown type "${type}")` : `"${text}"`
    return base
  }
  base.value = '(wire mismatch)'
  return base
}

function qualifySimple(name: string): string {
  // resolve the last path segment against any registered message
  const suffix = name.split('.').pop() ?? name
  for (const key of Object.keys(messagesIndex)) {
    if (key.split('.').pop() === suffix) return key
  }
  return name
}

let messagesIndex: Record<string, ProtoMessageDef> = {}

/** Decode a base64 protobuf payload against a message definition. */
export function decodeWithSchema(b64: string, schema: ProtoSchema, messageName: string): SchemaField[] | null {
  const def = schema.messages[messageName]
  if (!def) return null
  let bin: string
  try {
    bin = atob(b64)
  } catch {
    return null
  }
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  messagesIndex = schema.messages
  return decodeMessageRaw(bytes, schema, def.enums ?? {}, def.fields)
}

function decodeMessageRaw(bytes: Uint8Array, schema: ProtoSchema, enums: Record<string, Record<string, number>>, fields: ProtoFieldDef[]): SchemaField[] | null {
  const raw = readRawEntries(bytes)
  if (!raw) return null
  const byNumber = new Map<number, ProtoFieldDef>()
  for (const f of fields) byNumber.set(f.number, f)
  const out: SchemaField[] = []
  for (const entry of raw) {
    const def = byNumber.get(entry.field)
    if (!def) {
      const preview = entry.bytes ? `${entry.bytes.length}B` : entry.varint !== undefined ? entry.varint.toString() : ''
      out.push({ name: `#${entry.field} (unknown, wire ${entry.wire})`, type: '-', value: preview })
      continue
    }
    if (def.repeated && entry.wire === 2 && !LEN_TYPES.has(def.type) && !def.isMap) {
      // packed repeated scalars
      if (entry.bytes) {
        const vals: string[] = []
        if (VARINT_TYPES.has(def.type)) {
          let pos = 0
          while (pos < entry.bytes.length) {
            let v = 0n
            let s = 0n
            for (;;) {
              const b = entry.bytes[pos]
              v |= BigInt(b & 0x7f) << s
              pos++
              if ((b & 0x80) === 0) break
              s += 7n
            }
            vals.push(varintToNumber(v, def.type))
          }
        } else if (FIXED64_TYPES.has(def.type)) {
          for (let pos = 0; pos + 8 <= entry.bytes.length; pos += 8) vals.push(fixedToNumber(entry.bytes.slice(pos, pos + 8), def.type))
        } else if (FIXED32_TYPES.has(def.type)) {
          for (let pos = 0; pos + 4 <= entry.bytes.length; pos += 4) vals.push(fixedToNumber(entry.bytes.slice(pos, pos + 4), def.type))
        }
        out.push({ name: `${def.name}[]`, type: def.type, value: `[${vals.join(', ')}]` })
        continue
      }
    }
    out.push(decodeTyped(entry, def, schema, enums))
  }
  return out
}

/** Render the schema-decoded tree as indented text. */
export function renderSchemaTree(fields: SchemaField[], indent = 0): string {
  const pad = '  '.repeat(indent)
  const lines: string[] = []
  for (const f of fields) {
    lines.push(`${pad}${f.name} (${f.type}): ${f.value}`)
    if (f.children && indent < 8) lines.push(renderSchemaTree(f.children, indent + 1))
  }
  return lines.join('\n')
}
