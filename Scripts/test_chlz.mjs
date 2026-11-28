// Unit test for the Charles CHLZ importer (src/main/chlz.ts):
// ZIP reading (stored + deflate), entry grouping, meta.json → Transaction,
// zip-slip rejection, per-entry failure isolation.
// Usage: node Scripts/test_chlz.mjs
import { buildSync } from 'esbuild'
import * as zlib from 'node:zlib'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-chlz-'))
const outfile = path.join(tmp, 'chlz.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/main/chlz.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  external: ['node:zlib']
})
const { chlzToTransactions, readZipEntries, UnsafeEntryError } = await import('file:///' + outfile.replace(/\\/g, '/'))

/* ---------- minimal zip writer ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data, deflate } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    let payload = data
    let method = 0
    if (deflate) {
      payload = zlib.deflateRawSync(data)
      method = 8
    }
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10)
    lfh.writeUInt16LE(0, 12)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(payload.length, 18)
    lfh.writeUInt32LE(data.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)
    locals.push(lfh, nameBuf, payload)
    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE(20, 4)
    cen.writeUInt16LE(20, 6)
    cen.writeUInt16LE(0, 8)
    cen.writeUInt16LE(method, 10)
    cen.writeUInt32LE(crc, 16)
    cen.writeUInt32LE(payload.length, 20)
    cen.writeUInt32LE(data.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt16LE(0, 30)
    cen.writeUInt16LE(0, 32)
    cen.writeUInt16LE(0, 34)
    cen.writeUInt16LE(0, 36)
    cen.writeUInt32LE(0, 38)
    cen.writeUInt32LE(offset, 42)
    centrals.push(cen, nameBuf)
    offset += 30 + nameBuf.length + payload.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cd, eocd])
}

/* ---------- fixture meta.json ---------- */
const meta1 = JSON.stringify({
  scheme: 'https',
  host: 'api.example.com',
  actualPort: 443,
  clientAddress: '127.0.0.1',
  clientPort: 54321,
  remoteAddress: '93.184.216.34',
  protocolVersion: 'HTTP/1.1',
  times: { start: 1700000000000 },
  request: {
    header: {
      firstLine: 'POST /api/v1?x=1 HTTP/1.1',
      headers: [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Authorization', value: 'Bearer tok' }
      ]
    },
    body: { text: '{"a":1}' }
  },
  response: {
    status: 200,
    header: { headers: [{ name: 'Content-Type', value: 'application/json' }] },
    body: { text: '{"ok":true}' }
  },
  query: [{ name: 'x', value: '1' }]
})
const meta2bad = '{not json'
const meta3 = JSON.stringify({ scheme: 'https', actualPort: 443 }) // missing host → skipped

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

/* ---------- 1. read + group + convert ---------- */
const goodZip = makeZip([
  { name: '1-meta.json', data: Buffer.from(meta1) },
  { name: '1-req.bin', data: Buffer.from('{"a":1}') },
  { name: '1-res.bin', data: Buffer.from('{"ok":true}'), deflate: true },
  { name: '2-meta.json', data: Buffer.from(meta2bad) },
  { name: '3-meta.json', data: Buffer.from(meta3) },
  { name: 'nested/ignore.txt', data: Buffer.from('x') }
])
let txs = null
try {
  txs = chlzToTransactions(goodZip)
  check('CHLZ 解析成功(坏条目静默跳过)', txs.length === 1, `got=${txs.length}`)
  const t = txs[0]
  check('method/path 来自 firstLine', t.request.method === 'POST' && t.request.path === '/api/v1?x=1', `${t.request.method} ${t.request.path}`)
  check('scheme/host/port', t.request.scheme === 'https' && t.request.host === 'api.example.com' && t.request.port === 443)
  check('headers 解析', t.request.headers.some((h) => h.name === 'Authorization'), JSON.stringify(t.request.headers))
  check('请求体 base64', Buffer.from(t.request.body ?? '', 'base64').toString() === '{"a":1}')
  check('响应 status/body', t.response?.status === 200 && Buffer.from(t.response?.body ?? '', 'base64').toString() === '{"ok":true}')
  check('startedAt 来自 times.start', t.startedAt === 1700000000000)
  check('contentType 从响应头取', t.contentType === 'application/json', String(t.contentType))
} catch (e) {
  check('CHLZ 解析成功', false, e.message)
}

/* ---------- 2. deflate entry readable ---------- */
try {
  const entries = readZipEntries(goodZip)
  const res = entries.find((e) => e.name === '1-res.bin')
  check('deflate 条目解压', res?.data.toString() === '{"ok":true}')
} catch (e) {
  check('deflate 条目解压', false, e.message)
}

/* ---------- 3. zip-slip rejection ---------- */
const slipZip = makeZip([{ name: '../evil.json', data: Buffer.from('{}') }])
try {
  chlzToTransactions(slipZip)
  check('zip-slip 路径拒绝(../)', false, 'no error thrown')
} catch (e) {
  check('zip-slip 路径拒绝(../)', e instanceof UnsafeEntryError || /Unsafe CHLZ/.test(e.message), e.message)
}
const driveZip = makeZip([{ name: 'C:-evil.json', data: Buffer.from('{}') }])
try {
  chlzToTransactions(driveZip)
  check('zip-slip 盘符拒绝', false, 'no error thrown')
} catch (e) {
  check('zip-slip 盘符拒绝', /Unsafe CHLZ/.test(e.message), e.message)
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
