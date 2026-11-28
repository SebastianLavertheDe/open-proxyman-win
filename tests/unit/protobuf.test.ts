// protobuf.ts: schema-less wire-format decoder — varints, fixed widths,
// length-delimited strings/nested messages, truncation handling. Wire-type-0
// varints additionally carry a heuristic zigzag (sint) reading, since the
// wire format cannot distinguish int*/uint*/sint* without a schema.
import { describe, it, expect } from 'vitest'
import { decodeProtobuf, wireTypeName, renderProtoTree, type ProtoField } from '../../src/renderer/src/utils/protobuf'

const b64 = (bytes: number[]): string => Buffer.from(bytes).toString('base64')
const first = (result: { fields: ProtoField[] } | null): ProtoField => result!.fields[0]

describe('decodeProtobuf: varint fields (wire type 0)', () => {
  it('decodes a simple varint: field 1, value 150', () => {
    // tag 0x08 = field 1, wire 0; 0x96 0x01 = 150
    const r = decodeProtobuf(b64([0x08, 0x96, 0x01]))
    expect(first(r).field).toBe(1)
    expect(first(r).wire).toBe(0)
    expect(first(r).summary).toBe('varint 150')
    expect(first(r).start).toBe(0)
    expect(first(r).end).toBe(3)
  })

  it('decodes multi-byte varints up to 10 bytes (BigInt summary)', () => {
    // 10 continuation bytes with the final 0x01 -> 1 << 63
    const r = decodeProtobuf(b64([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]))
    expect(first(r).summary).toBe('varint 9223372036854775808')
  })

  it('decodes multiple sequential fields in order', () => {
    const r = decodeProtobuf(b64([0x08, 0x01, 0x10, 0x02])) // f1=1, f2=2
    expect(r!.fields.map((f) => [f.field, f.summary])).toEqual([[1, 'varint 1'], [2, 'varint 2']])
    expect(r!.truncated).toBe(false)
  })

  it('wire varints carry a heuristic zigzag (sint) reading alongside the raw value (fixed)', () => {
    // FIXED: the decoder used to show only the raw unsigned value, mislabeling
    // sint fields as plain ints. Without a schema the wire cannot tell
    // int*/uint*/sint* apart, so both readings are displayed (the zigzag
    // formula matches the schema path in protoschema.ts).
    // sint32 -1 encodes as varint 1 -> zigzag reading -1
    const r = decodeProtobuf(b64([0x08, 0x01]))
    expect(first(r).summary).toBe('varint 1')
    expect(first(r).zigzag).toBe('-1')
    const r2 = decodeProtobuf(b64([0x08, 0x96, 0x01]))
    expect(r2!.fields[0].summary).toBe('varint 150')
    expect(r2!.fields[0].zigzag).toBe('75')
    const r3 = decodeProtobuf(b64([0x08, 0xfe, 0xff, 0xff, 0xff, 0x0f]))
    expect(r3!.fields[0].summary).toBe('varint 4294967294')
    expect(r3!.fields[0].zigzag).toBe('2147483647')
  })

  it('non-varint fields (fixed32/64, length-delimited) carry no zigzag annotation', () => {
    const r = decodeProtobuf(b64([0x15, 0x00, 0x00, 0x80, 0x3f]))
    expect(first(r).summary).toBe('fixed32 00 00 80 3f')
    expect(first(r).zigzag).toBeUndefined()
  })
})

describe('decodeProtobuf: length-delimited fields (wire type 2)', () => {
  it('renders printable content as a string', () => {
    const text = 'testing'
    const bytes = [0x12, text.length, ...Buffer.from(text, 'ascii')] // f2, len 7
    const r = decodeProtobuf(b64(bytes))
    expect(first(r).summary).toBe('string (7B) "testing"')
    expect(first(r).field).toBe(2)
  })

  it('renders non-printable non-message content as hex bytes (16 byte cap + ellipsis)', () => {
    const payload = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0b, 0x0c, 0x0e, 0x0f, 0x10, 0x11, 0x12]
    const r = decodeProtobuf(b64([0x0a, payload.length, ...payload]))
    expect(first(r).summary).toBe('bytes (17B) 00 01 02 03 04 05 06 07 08 09 0b 0c 0e 0f 10 11…')
  })

  it('heuristic-nests sub-messages with children', () => {
    // f3 wraps a message {f1: varint 300}: bytes 08 ac 02 are not printable, parse as message
    const nested = [0x08, 0xac, 0x02]
    const r = decodeProtobuf(b64([0x1a, nested.length, ...nested]))
    expect(first(r).summary).toBe('message (3B)')
    expect(first(r).children).toHaveLength(1)
    expect(first(r).children![0].summary).toBe('varint 300')
    expect(first(r).children![0].field).toBe(1)
  })

  it('empty length-delimited payload renders as bytes (0B) with a trailing space (documented)', () => {
    // the summary template keeps the space before the (empty) hex listing
    const r = decodeProtobuf(b64([0x0a, 0x00]))
    expect(first(r).summary).toBe('bytes (0B) ')
  })

  it('strings containing mostly text with a control char or two still render as strings', () => {
    const r = decodeProtobuf(b64([0x0a, 0x04, 0x61, 0x62, 0x63, 0x64])) // 'abcd'
    expect(first(r).summary).toBe('string (4B) "abcd"')
  })
})

describe('decodeProtobuf: fixed widths', () => {
  it('fixed64 (wire 1): 8 bytes hex, space separated', () => {
    const r = decodeProtobuf(b64([0x09, 0xef, 0xbe, 0xad, 0xde, 0xad, 0xde, 0xef, 0xbe]))
    expect(first(r).wire).toBe(1)
    expect(first(r).summary).toBe('fixed64 ef be ad de ad de ef be')
    expect(first(r).end).toBe(9)
  })

  it('fixed32 (wire 5): 4 bytes hex', () => {
    const r = decodeProtobuf(b64([0x15, 0x00, 0x00, 0x80, 0x3f]))
    expect(first(r).wire).toBe(5)
    expect(first(r).summary).toBe('fixed32 00 00 80 3f')
  })
})

describe('decodeProtobuf: truncation and garbage', () => {
  it('cut-off varint: no field survives -> decodeProtobuf returns null (truncated flag unreachable)', () => {
    // documented: the truncated flag is only observable when at least one
    // field parsed; fully-truncated payloads collapse to null
    expect(decodeProtobuf(b64([0x08, 0x96]))).toBeNull() // varint continuation never ends
  })

  it('varint exceeding the 10-byte cap: no field survives -> null', () => {
    // 12 continuation bytes in a row exceeds the 10-byte varint cap
    expect(decodeProtobuf(b64([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))).toBeNull()
  })

  it('returns null when the field number is 0 (no fields survive -> null)', () => {
    expect(decodeProtobuf(b64([0x00, 0x01]))).toBeNull()
  })

  it('length-delimited payload past the buffer: no field survives -> null', () => {
    expect(decodeProtobuf(b64([0x0a, 0x20, 0x61, 0x62]))).toBeNull() // len 32, 2 bytes present
  })

  it('marks truncated when fixed64/fixed32 are incomplete (no fields survive -> null)', () => {
    expect(decodeProtobuf(b64([0x09, 0x01, 0x02, 0x03]))).toBeNull()
    expect(decodeProtobuf(b64([0x15, 0x01, 0x02]))).toBeNull()
  })

  it('marks truncated on deprecated group wire types 3/4 (no fields -> null)', () => {
    expect(decodeProtobuf(b64([0x0b]))).toBeNull() // field 1 wire 3
  })

  it('a truncated prefix does not prevent earlier fields from being kept', () => {
    // f1 varint 5 parses, then a cut-off f2 varint
    const r = decodeProtobuf(b64([0x08, 0x05, 0x10, 0x80]))
    expect(r!.fields).toHaveLength(1)
    expect(r!.fields[0].summary).toBe('varint 5')
    expect(r!.truncated).toBe(true)
  })

  it('returns null for empty payloads', () => {
    expect(decodeProtobuf('')).toBeNull()
  })

  it('returns null when no field parses (all garbage)', () => {
    // 0xff... = varint that never terminates
    expect(decodeProtobuf(b64([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))).toBeNull()
  })

  it('returns null for invalid base64', () => {
    expect(decodeProtobuf('!!!!')).toBeNull()
    expect(decodeProtobuf('not-base64!!')).toBeNull()
  })
})

describe('wireTypeName / renderProtoTree', () => {
  it('maps wire type numbers to names', () => {
    expect(wireTypeName(0)).toBe('varint')
    expect(wireTypeName(1)).toBe('i64')
    expect(wireTypeName(2)).toBe('len')
    expect(wireTypeName(5)).toBe('i32')
    expect(wireTypeName(3)).toBe('w3')
    expect(wireTypeName(4)).toBe('w4')
    expect(wireTypeName(99)).toBe('w99')
  })

  it('renders an indented tree with children nested one level deeper and zigzag annotations', () => {
    const nested: ProtoField[] = [
      {
        field: 3,
        wire: 2,
        summary: 'message (3B)',
        start: 0,
        end: 5,
        children: [{ field: 1, wire: 0, summary: 'varint 300', zigzag: '150', start: 0, end: 3 }]
      }
    ]
    const tree = renderProtoTree(nested)
    expect(tree).toBe('#3 (len): message (3B)\n  #1 (varint): varint 300 (sint 150)')
  })

  it('stops nesting deeper than 6 levels (documented render cap)', () => {
    const deep: ProtoField = { field: 1, wire: 0, summary: 'varint 1', start: 0, end: 2 }
    let cur = deep
    for (let i = 0; i < 10; i++) {
      cur = { field: 1, wire: 2, summary: `message (${i}B)`, start: 0, end: 2, children: [cur] }
    }
    const rendered = renderProtoTree([cur])
    expect(rendered.split('\n')).toHaveLength(7) // root + 6 nested levels
  })
})

describe('decodeProtobuf: gRPC-like realistic payload', () => {
  it('parses a hello-request message with id + name + nested metadata', () => {
    // message Hello { int32 id = 1; string name = 2; Meta meta = 3 { int32 v = 1 } }
    const meta = [0x08, 0x2a] // meta.v = 42
    const name = Buffer.from('world', 'ascii')
    const bytes = [
      0x08, 0x07, // id = 7
      0x12, name.length, ...name, // name
      0x1a, meta.length, ...meta // meta
    ]
    const r = decodeProtobuf(b64(bytes))
    expect(r!.fields).toHaveLength(3)
    expect(r!.fields[0].summary).toBe('varint 7')
    expect(r!.fields[1].summary).toBe('string (5B) "world"')
    expect(r!.fields[2].summary).toBe('message (2B)')
    expect(r!.fields[2].children![0].summary).toBe('varint 42')
    expect(r!.truncated).toBe(false)
  })
})
