// Unit test for the .proto parser + schema-driven protobuf decode
// (src/renderer/src/utils/protoschema.ts) — esbuild-transpiled like test_jq.
// Usage: node Scripts/test_protoschema.mjs
import { buildSync } from 'esbuild'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-proto-'))
const outfile = path.join(tmp, 'protoschema.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/renderer/src/utils/protoschema.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral'
})
const { parseProto, decodeWithSchema, renderSchemaTree } = await import('file:///' + outfile.replace(/\\/g, '/'))

let passed = 0
let failed = 0
const check = (name, ok, extra = '') => {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}

const protoText = `
syntax = "proto3";
package demo.v1;

// a comment
message Order {
  string id = 1;                 // order id
  int32 quantity = 2;
  Status status = 3;
  repeated string tags = 4;
  map<string, int64> meta = 5;
  double amount = 6;
  Inner inner = 7;
  repeated int32 codes = 8 [packed = true];

  enum Status {
    UNKNOWN = 0;
    OPEN = 1;
    PAID = 2;
  }

  message Inner {
    bool ok = 1;
    bytes payload = 2;
  }
}
`

let schema
try {
  schema = parseProto(protoText)
  check('parse .proto', !!schema.messages['Order'] && !!schema.messages['demo.v1.Order'])
} catch (e) {
  check('parse .proto', false, e.message)
}

/* hand-encode an Order payload */
function tag(field, wire) {
  let v = (field << 3) | wire
  const out = []
  while (v > 127) {
    out.push((v & 0x7f) | 0x80)
    v >>= 7
  }
  out.push(v)
  return out
}
function varint(v) {
  const out = []
  let x = BigInt(v)
  while (x > 127n) {
    out.push(Number((x & 0x7n) | 0x80n))
    x >>= 7n
  }
  out.push(Number(x))
  return out
}
function lenDelim(bytes) {
  return [...varint(bytes.length), ...bytes]
}
const bytesOf = (s) => [...s].map((c) => c.charCodeAt(0))

const payload = [
  ...tag(1, 2), ...lenDelim(bytesOf('ord-123')),            // id = "ord-123"
  ...tag(2, 0), ...varint(5),                                // quantity = 5
  ...tag(3, 0), ...varint(2),                                // status = PAID (2)
  ...tag(4, 2), ...lenDelim(bytesOf('a')),                   // tags += "a"
  ...tag(4, 2), ...lenDelim(bytesOf('b')),                   // tags += "b"
  // meta entry: {key:"k1", value:42}
  ...tag(5, 2), ...lenDelim([
    ...tag(1, 2), ...lenDelim(bytesOf('k1')),
    ...tag(2, 0), ...varint(42)
  ]),
  // amount = 12.5 (double fixed64)
  ...tag(6, 1), ...(() => { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, 12.5, true); return [...new Uint8Array(b.buffer)] })(),
  // inner {ok: true, payload: "hi"}
  ...tag(7, 2), ...lenDelim([...tag(1, 0), ...varint(1), ...tag(2, 2), ...lenDelim(bytesOf('hi'))]),
  // packed codes [7, 8]
  ...tag(8, 2), ...lenDelim([...varint(7), ...varint(8)])
]

const b64 = Buffer.from(payload).toString('base64')
const fields = decodeWithSchema(b64, schema, 'Order')
check('decode entries (tags x2 -> 9)', fields && fields.length === 9, `got=${fields?.length}`)
const byName = Object.fromEntries((fields ?? []).map((f) => [f.name, f]))
check('string id', byName['id']?.value === '"ord-123"', byName['id']?.value)
check('int32 quantity', byName['quantity']?.value === '5', byName['quantity']?.value)
check('enum symbolic', byName['status']?.value === 'PAID (2)', byName['status']?.value)
check('repeated string tags', byName['tags']?.value === '"b"' || (byName['tags']?.value ?? '').includes('a'), byName['tags']?.value)
check('map entry decodes', !!byName['meta']?.children, byName['meta']?.value)
check('double amount', byName['amount']?.value === '12.5', byName['amount']?.value)
check('nested message inner', byName['inner']?.children?.length === 2 && byName['inner'].children[0].value === 'true', JSON.stringify(byName['inner']))
check('packed codes', byName['codes[]']?.value === '[7, 8]', byName['codes[]']?.value)
const tree = renderSchemaTree(fields ?? [])
check('renderSchemaTree has names', tree.includes('quantity (int32): 5'), tree.slice(0, 120))

/* unknown fields render as unknown */
const unknownB64 = Buffer.from([...tag(99, 0), ...varint(1)]).toString('base64')
const uf = decodeWithSchema(unknownB64, schema, 'Order')
check('unknown field marked', (uf ?? [])[0]?.name.includes('unknown'), JSON.stringify(uf))

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
