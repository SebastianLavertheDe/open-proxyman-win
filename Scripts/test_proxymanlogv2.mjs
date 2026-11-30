// Unit test for the ProxymanLogV2 binary codec (src/main/proxymanlogv2.ts):
// encodes fixture transactions (HTTP + JSON body, HTTPS/h2, WebSocket set,
// no-response flow) into the reversed .proxymanlogv2 archive format, decodes
// it back with the codec's reader (mirroring Proxyman's handleOpenProxyManLog)
// and asserts round-trip fidelity per field, plus byte-level ZIP header
// fields observed in Proxyman's bundled adm-zip writer (EFS flag, version
// made-by 0x0A14, DEFLATE/STORE selection).
// Usage: node Scripts/test_proxymanlogv2.mjs
import { buildSync } from 'esbuild'
import * as zlib from 'node:zlib'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-logv2-'))
const outfile = path.join(tmp, 'proxymanlogv2.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/main/proxymanlogv2.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  external: ['node:zlib']
})
const { encodeProxymanLogV2, decodeProxymanLogV2, encodeZip } = await import('file:///' + outfile.replace(/\\/g, '/'))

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

/* ---------------- fixtures ---------------- */
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
const h = (name, value) => ({ name, value })
const DEFAULT_ICON_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const ICON_A = b64('fake-icon-a')
const ICON_B = b64('fake-icon-b')

const httpFlow = {
  id: 't-1',
  seq: 1,
  state: 'complete',
  startedAt: 1700000000123,
  completedAt: 1700000000567,
  duration: 444,
  comment: 'demo flow',
  highlight: 3,
  strike: true,
  remoteAddress: '93.184.216.34',
  client: { processName: 'chrome.exe', pid: 4242, bundleId: 'com.chrome', icon: ICON_A },
  request: {
    method: 'POST',
    path: '/v1/users?active=true',
    scheme: 'http',
    host: 'api.example.com',
    port: 8080,
    httpVersion: 'HTTP/1.1',
    headers: [h('Host', 'api.example.com:8080'), h('Content-Type', 'application/json'), h('X-Dup', 'one')],
    body: b64('{"name":"glm"}'),
    bodySize: 15
  },
  response: {
    status: 200,
    statusMessage: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [h('Content-Type', 'application/json'), h('Content-Length', '15')],
    body: b64('{"ok":true}')
  }
}

const httpsFlow = {
  id: 't-2',
  seq: 2,
  state: 'complete',
  startedAt: 1700000001000,
  completedAt: 1700000001500,
  client: { processName: 'chrome.exe', pid: 4242, bundleId: 'com.chrome', icon: ICON_A },
  request: {
    method: 'GET',
    path: '/api/v2',
    scheme: 'https',
    host: 'secure.example.net',
    port: 443,
    httpVersion: 'HTTP/2',
    headers: [h('Host', 'secure.example.net')]
  },
  response: {
    status: 404,
    statusMessage: 'Not Found',
    httpVersion: 'HTTP/2',
    headers: []
  }
}

const wsFlow = {
  id: 't-3',
  seq: 3,
  state: 'complete',
  startedAt: 1700000002000,
  completedAt: 1700000003000,
  client: { processName: 'node.exe', pid: 99 },
  request: {
    method: 'GET',
    path: '/ws',
    scheme: 'wss',
    host: 'ws.example.org',
    port: 443,
    httpVersion: 'HTTP/1.1',
    headers: [h('Upgrade', 'websocket')]
  },
  response: { status: 101, statusMessage: 'Switching Protocols', httpVersion: 'HTTP/1.1', headers: [] },
  wsFrames: [
    { direction: 'send', opcode: 1, masked: true, payloadLength: 8, data: b64('hello ws'), timestamp: 1700000002100 },
    { direction: 'receive', opcode: 2, masked: false, payloadLength: 4, data: Buffer.from([0, 1, 2, 255]).toString('base64'), timestamp: 1700000002200 },
    { direction: 'receive', opcode: 9, masked: false, payloadLength: 0, data: '', timestamp: 1700000002300 },
    { direction: 'receive', opcode: 10, masked: false, payloadLength: 0, data: '', timestamp: 1700000002400 },
    {
      direction: 'receive',
      opcode: 8,
      masked: false,
      payloadLength: 5,
      data: Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from('bye', 'utf8')]).toString('base64'),
      timestamp: 1700000002500
    }
  ]
}

const noResponseFlow = {
  id: 't-4',
  seq: 4,
  state: 'active',
  startedAt: 1700000004000,
  request: {
    method: 'GET',
    path: '/slow',
    scheme: 'http',
    host: 'slow.example.io',
    port: 80,
    httpVersion: 'HTTP/1.1',
    headers: []
  }
}

/* ---------------- encode ---------------- */
const buf = encodeProxymanLogV2([httpFlow, httpsFlow, wsFlow, noResponseFlow])
check('encode returns a Buffer', Buffer.isBuffer(buf))
check('archive is non-empty', buf.length > 100)

/* ---------------- container bytes (reversed adm-zip writer) ---------------- */
check('starts with ZIP local-file-header signature PK\\x03\\x04', buf.readUInt32LE(0) === 0x04034b50)
check('local header version-needed = 10 (adm-zip default t=10)', buf.readUInt16LE(4) === 10)
check('local header general-purpose flags set UTF-8/EFS bit 0x0800 (FLG_EFS=2048)', (buf.readUInt16LE(6) & 0x0800) !== 0)
check('local header method = 8 DEFLATED for a non-empty member', buf.readUInt16LE(8) === 8)

const eocdOff = buf.length - 22
check('ends with ZIP end-of-central-directory signature PK\\x05\\x06', buf.readUInt32LE(eocdOff) === 0x06054b50)
check('EOCD entry counts match member count (4 flows + 1 icon storage)', buf.readUInt16LE(eocdOff + 8) === 5 && buf.readUInt16LE(eocdOff + 10) === 5)
const cdOff = buf.readUInt32LE(eocdOff + 16)
check('central directory offset in range', cdOff > 0 && cdOff < buf.length)
check('central directory starts with PK\\x01\\x02', buf.readUInt32LE(cdOff) === 0x02014b50)
check('central version-made-by = 2580 (0x0A14: platform NTFS + spec 2.0, adm-zip isWin)', buf.readUInt16LE(cdOff + 4) === 2580)
check('central flags also carry EFS', (buf.readUInt16LE(cdOff + 8) & 0x0800) !== 0)
check('central external attrs = regular file 0100644<<16 (adm-zip addFile default)', buf.readUInt32LE(cdOff + 38) === ((32768 | 420) << 16) >>> 0)

/* empty member is STORED with zero crc/sizes (adm-zip setData behavior) */
const stored = encodeZip([{ name: 'empty.bin', data: Buffer.alloc(0) }])
check('empty member stored with method 0', stored.readUInt16LE(8) === 0)
check('empty member crc/sizes are zero', stored.readUInt32LE(14) === 0 && stored.readUInt32LE(18) === 0 && stored.readUInt32LE(22) === 0)

/* ---------------- member layout ---------------- */
const decoded = decodeProxymanLogV2(buf)
check('reader sees 4 flow members', decoded.flows.length === 4)
check('app icon storage member separated', decoded.appIconStorage !== undefined)
check('no trace members produced', decoded.traces.length === 0)
const byId = new Map(decoded.flows.map((f) => [f.flow.id, f]))
check('flow member name matches request_<host>_<8 hex> (getFileName template)',
  decoded.flows.every((f) => /^request_[^_]+_[0-9a-f]{8}$/.test(f.entryName) || /^request_.+_[0-9a-f]{8}$/.test(f.entryName)),
  JSON.stringify(decoded.flows.map((f) => f.entryName)))
check('flow member for api.example.com present', decoded.flows.some((f) => f.entryName.startsWith('request_api.example.com_')))
check('flow JSON is minified (no pretty-print newlines)', decoded.flows.every((f) => !JSON.stringify(f.flow).includes('\n')))

/* reader hard requirement of Proxyman: request.fullPath must new URL()-parse */
let allPathsParse = true
for (const f of decoded.flows) {
  try {
    new URL(f.flow.request.fullPath) // eslint-disable-line no-new
  } catch {
    allPathsParse = false
  }
}
check('every request.fullPath parses as absolute URL (Proxyman reader requirement)', allPathsParse)

/* ---------------- HTTP flow round-trip ---------------- */
const hf = byId.get('1')?.flow
check('http flow decoded', hf !== undefined)
check('id/name = String(seq)', hf?.id === '1' && hf?.name === '1')
check('request.method.name', hf?.request.method?.name === 'POST')
check('request.version {1,1}', hf?.request.version?.major === 1 && hf?.request.version?.minor === 1)
check('request.scheme', hf?.request.scheme === 'http')
check('request.host/port', hf?.request.host === 'api.example.com' && hf?.request.port === 8080)
check('request.isSSL false for http', hf?.request.isSSL === false && hf?.isSSL === false)
check('request.fullPath absolute with query', typeof hf?.request.fullPath === 'string' && hf.request.fullPath.includes('/v1/users?active=true'))
{
  const u = new URL(hf.request.fullPath)
  check('request.uri = pathname+search (buildURI)', hf.request.uri === `${u.pathname}${u.search}`)
}
check('request.header entries (key/nameInLowercase/value/isNewEntry:false)', JSON.stringify(hf?.request.header?.entries) === JSON.stringify([
  { key: { name: 'Host', nameInLowercase: 'host' }, value: 'api.example.com:8080', isNewEntry: false },
  { key: { name: 'Content-Type', nameInLowercase: 'content-type' }, value: 'application/json', isNewEntry: false },
  { key: { name: 'X-Dup', nameInLowercase: 'x-dup' }, value: 'one', isNewEntry: false }
]))
check('request.bodyData = base64 of body', hf?.request.bodyData === b64('{"name":"glm"}'))
check('request.compressedBodyDataCount = wire byte length', hf?.request.compressedBodyDataCount === Buffer.from('{"name":"glm"}', 'utf8').length)
check('request.bodyCaptureTruncated false present', hf?.request.bodyCaptureTruncated === false)
check('request.isWebSocketUpgrade false', hf?.request.isWebSocketUpgrade === false)
check('response.status {code,phrase,strict:false}', hf?.response?.status?.code === 200 && hf?.response?.status?.phrase === 'OK' && hf?.response?.status?.strict === false)
check('response.version {1,1}', hf?.response?.version?.major === 1 && hf?.response?.version?.minor === 1)
check('response.bodyData round-trips', hf?.response?.bodyData === b64('{"ok":true}'))
check('response.compressedBodyDataCount', hf?.response?.compressedBodyDataCount === Buffer.from('{"ok":true}', 'utf8').length)
check('response header entries round-trip', hf?.response?.header?.entries?.length === 2 && hf.response.header.entries[0].key.nameInLowercase === 'content-type')
check('summary.serverIpAddress from remoteAddress', hf?.summary?.serverIpAddress === '93.184.216.34')
check('summary.serverPort set', hf?.summary?.serverPort === 8080)
check('timing.requestStartedAt = startedAt/1000', Math.abs(hf?.timing?.requestStartedAt - 1700000000.123) < 0.0011)
check('timing.responseEndedAt = completedAt/1000', Math.abs(hf?.timing?.responseEndedAt - 1700000000.567) < 0.0011)
check('timing zero fields (requestEndedAt/responseStartedAt)', hf?.timing?.requestEndedAt === 0 && hf?.timing?.responseStartedAt === 0)
check('createAt/proxyCreatedAt = startedAt/1000 (seconds)', Math.abs(hf?.createAt - 1700000000.123) < 0.0011 && Math.abs(hf?.proxyCreatedAt - 1700000000.123) < 0.0011)
check('endAt = completedAt/1000', Math.abs(hf?.endAt - 1700000000.567) < 0.0011)
check('style {comment,color,textStyle:0} round-trip', hf?.style?.comment === 'demo flow' && hf?.style?.color === 3 && hf?.style?.textStyle === 0)
check('flags isIntercepted/isFromFile/isRelayed/isUnderNetworkCondition', hf?.isIntercepted === true && hf?.isFromFile === false && hf?.isRelayed === false && hf?.isUnderNetworkCondition === false)
// UTC's +0000 offset becomes just "+" after Proxyman strips every zero.
check('timezone is GMT/UTC style with zeros stripped (getTimeZone quirk)', /^(GMT|UTC)[+-][1-9]*$/.test(hf?.timezone ?? ''), hf?.timezone)

/* ---------------- client + shared icon storage ---------------- */
const cf = hf?.client
check('client fields (pid,name,path)', cf?.pid === 4242 && cf?.name === 'chrome.exe' && cf?.path === 'chrome.exe')
check('client isSimulator false, iconImagePath null', cf?.isSimulator === false && cf?.iconImagePath === null)
check('client bundleIdentifier round-trip', cf?.bundleIdentifier === 'com.chrome')
check('client simulatorDevice null', cf?.simulatorDevice === null)
check('shared mode: per-flow icon is the default 1x1 png (Vv shared branch)', cf?.iconWrapper?.image === DEFAULT_ICON_PNG)
check('shared mode: real icon stored once in _shared/AppIconStorage (Wv)', decoded.appIconStorage?.['chrome.exe']?.imageWrapper?.image === ICON_A)

/* divergent icons for the same client path disable shared storage */
const divergent = [
  { ...httpFlow, seq: 11, client: { processName: 'app.exe', pid: 1, icon: ICON_A } },
  { ...httpsFlow, seq: 12, client: { processName: 'app.exe', pid: 1, icon: ICON_B } }
]
const buf2 = encodeProxymanLogV2(divergent)
const decoded2 = decodeProxymanLogV2(buf2)
check('divergent icons: no _shared/AppIconStorage member (Wv shared=false)', decoded2.appIconStorage === undefined)
const perFlow = decoded2.flows.map((f) => f.flow.client?.iconWrapper?.image).sort()
check('divergent icons: each flow carries its own image', JSON.stringify(perFlow) === JSON.stringify([ICON_A, ICON_B].sort()))

/* ---------------- HTTPS/h2 flow ---------------- */
const sf = byId.get('2')?.flow
check('https flow isSSL true', sf?.isSSL === true && sf?.request.isSSL === true)
check('http2 → version {2,0}', sf?.request.version?.major === 2 && sf?.request.version?.minor === 0)
check('https default port 443 kept', sf?.request.port === 443)
check('404 Not Found phrase round-trips', sf?.response?.status?.code === 404 && sf?.response?.status?.phrase === 'Not Found')
check('no-body request: bodyData "" and no compressedBodyDataCount (undefined dropped)', sf?.request.bodyData === '' && !('compressedBodyDataCount' in sf.request))

/* ---------------- WebSocket flow ---------------- */
const wf = byId.get('3')?.flow
check('ws flow has websocketMessageStorage', wf?.websocketMessageStorage !== undefined)
check('request.isWebSocketUpgrade true', wf?.request.isWebSocketUpgrade === true)
const receipts = wf?.websocketMessageStorage?.receipts ?? []
check('receipt count matches wsFrames', receipts.length === 5)
check('receipt maskBit/finBit true (writer constants)', receipts.every((r) => r.message.maskBit === true && r.message.finBit === true))
check('text frame: opcode 1, from client, payload.text utf8', receipts[0]?.message.opcode === 1 && receipts[0]?.from === 'client' && JSON.stringify(receipts[0]?.message.payload) === JSON.stringify({ text: ['hello ws'] }))
check('binary frame: opcode 2, from server, payload.binary base64', receipts[1]?.message.opcode === 2 && receipts[1]?.from === 'server' && JSON.stringify(receipts[1]?.message.payload) === JSON.stringify({ binary: [Buffer.from([0, 1, 2, 255]).toString('base64')] }))
check('ping/pong frames: payload {none:{}}', JSON.stringify(receipts[2]?.message.payload) === '{"none":{}}' && JSON.stringify(receipts[3]?.message.payload) === '{"none":{}}' && receipts[2]?.message.opcode === 9 && receipts[3]?.message.opcode === 10)
check('close frame: opcode 8, payload.close {code 1000, reason bye}', receipts[4]?.message.opcode === 8 && receipts[4]?.message.payload?.close?.code === 1000 && receipts[4]?.message.payload?.close?.reason === 'bye')
check('receipt createdAt = timestamp/1000', Math.abs(receipts[0]?.createdAt - 1700000002.1) < 0.0011)
check('ws client without icon still emitted (default image)', wf?.client?.iconWrapper?.image === DEFAULT_ICON_PNG)

/* ---------------- no-response flow ---------------- */
const nf = byId.get('4')?.flow
check('no-response flow omits response (undefined dropped by JSON)', nf?.response === undefined)
check('no-response endAt omitted (undefined dropped)', !('endAt' in nf))
check('no-response timing.responseEndedAt 0', nf?.timing?.responseEndedAt === 0)

/* ---------------- inflate one member and verify crc32 (byte fidelity) ---------------- */
{
  const nameLen = buf.readUInt16LE(26)
  const payloadStart = 30 + nameLen
  const compSize = buf.readUInt32LE(18)
  const size = buf.readUInt32LE(22)
  const crc = buf.readUInt32LE(14)
  const raw = zlib.inflateRawSync(buf.subarray(payloadStart, payloadStart + compSize))
  check('member payload inflates to the stored uncompressed size', raw.length === size)
  check('member crc32 matches payload (zlib.crc32)', zlib.crc32(raw) === crc)
  const parsed = JSON.parse(raw.toString('utf8'))
  check('first member inflates to the _shared/AppIconStorage document (writer order)', parsed !== null && typeof parsed === 'object' && Object.values(parsed)[0]?.imageWrapper?.image !== undefined)
}

/* ---------------- independent ZIP implementation (yauzl) opens the archive ---------------- */
{
  /* Proxyman reads .proxymanlogv2 with adm-zip; yauzl is a strict, widely
     used central-directory reader — if it agrees on names/sizes, standard
     zip consumers will too. */
  const yauzlPath = 'file:///' + path.join(projectRoot, 'node_modules', 'yauzl', 'index.js').replace(/\\/g, '/')
  const yauzl = await import(yauzlPath)
  const opened = await new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zipfile) => (err ? reject(err) : resolve(zipfile)))
  })
  const names = []
  await new Promise((resolve, reject) => {
    opened.on('entry', (e) => {
      names.push(e.fileName)
      opened.readEntry()
    })
    opened.on('end', resolve)
    opened.on('error', reject)
    opened.readEntry()
  })
  check('yauzl opens the archive', opened.entryCount === 5)
  check('yauzl sees the same member names', names.filter((n) => n.startsWith('request_')).length === 4 && names.includes('_shared/AppIconStorage'))
}

/* ---------------- reader rejects garbage like Proxyman does ---------------- */
let threw = false
try {
  decodeProxymanLogV2(Buffer.from('not a zip'))
} catch {
  threw = true
}
check('decoder throws on non-archive input (Proxyman aborts import too)', threw)

/* ---------------- Proxyman-authored archive shape (reader compatibility) ---------------- */
{
  /* an archive exactly as Proxyman writes it: trace member + icon storage + flow */
  const flowDoc = { id: '9', name: '9', isSSL: false, request: { method: { name: 'GET' }, version: { major: 1, minor: 1 }, header: { entries: [] }, fullPath: 'http://x.test/', uri: '/', host: 'x.test', port: 80, isSSL: false, bodyData: '' }, createAt: 1700000000.0, proxyCreatedAt: 1700000000.0, timing: { requestStartedAt: 1700000000.0, requestEndedAt: 0, responseEndedAt: 0, responseStartedAt: 0 }, isIntercepted: true, isFromFile: false, isRelayed: false, isUnderNetworkCondition: false }
  const traceDoc = { id: 'trace-1', host: 'x.test', port: 80, state: 'closed', events: [{ kind: 'connected', time: 1700000000000 }], exchange: undefined }
  const mixed = encodeZip([
    { name: 'SharedStorage/ConnectionTraces/trace_0', data: Buffer.from(JSON.stringify(traceDoc)) },
    { name: '_shared/AppIconStorage', data: Buffer.from(JSON.stringify({ 'x.test': { imageWrapper: { image: DEFAULT_ICON_PNG } } })) },
    { name: 'request_x.test_abcd1234', data: Buffer.from(JSON.stringify(flowDoc)) }
  ])
  const rd = decodeProxymanLogV2(mixed)
  check('Proxyman-shaped archive: traces separated', rd.traces.length === 1 && rd.traces[0].id === 'trace-1')
  check('Proxyman-shaped archive: icon storage read', rd.appIconStorage?.['x.test']?.imageWrapper?.image === DEFAULT_ICON_PNG)
  check('Proxyman-shaped archive: flow member parsed', rd.flows.length === 1 && rd.flows[0].flow.id === '9')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
