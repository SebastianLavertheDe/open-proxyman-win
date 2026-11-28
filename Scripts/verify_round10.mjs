// E2E verification for the round-10 fixes:
//   1. gzip streaming capture commits AFTER the async decoder flushes —
//      sequential gzip responses store complete bodies (getDetail AND
//      exportLogFlows previously saw 0-byte bodies while the detail view
//      composed on the fly looked fine)
//   2. buffered-forward overflow REFUSES (502 + failure record) instead of
//      silently truncating — uses the OPENPROXYMAN_BUFFERED_FORWARD_CAP test
//      override to exercise the refusal path without allocating 512 MiB
// Usage: node Scripts/verify_round10.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as zlib from 'node:zlib'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow } from './test-helpers.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}

const baseRules = {
  sslProxying: [],
  sslProxyingWildcard: false,
  sslBypassHosts: [],
  mapLocal: [],
  mapRemote: [],
  blockAllow: [],
  noCache: [],
  dnsOverride: [{ id: 'dns', enabled: true, host: '*', ip: '127.0.0.1' }],
  reverseProxy: [],
  latency: [],
  externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
  clientTLSIdentities: [],
  breakpoints: [],
  scripts: [],
  rewrite: [],
  redirect: [],
  abort: [],
  environments: [],
  h2Enabled: false,
  h2cUpstream: false,
  h2UpstreamEnabled: false
}

function proxyGet(port, host, urlPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: `http://${host}${urlPath}`, method: 'GET', headers: { Host: host, ...extraHeaders } })
    const chunks = []
    req.on('response', (res) => {
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

async function getDetail(id, reqId) {
  sendToEngine({ type: 'getDetail', id, requestId: reqId })
  const msg = await waitForMessage((m) => m.type === 'detail' && m.requestId === reqId, 8000)
  return msg.transaction
}

async function main() {
  // the buffered-cap refusal case needs the engine loaded with a small cap
  process.env.OPENPROXYMAN_BUFFERED_FORWARD_CAP = String(2 * 1024 * 1024) // 2 MiB test cap
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-r10-'))
  await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  /* ---------- fixture: gzip + oversized bodies ---------- */
  const PAYLOAD = Buffer.alloc(1024 * 1024, 0x62) // 1 MiB
  const GZ = zlib.gzipSync(PAYLOAD)
  const OVER = Buffer.alloc(3 * 1024 * 1024, 0x63) // 3 MiB > 2 MiB test cap
  const httpServer = createHttpServer((req, res) => {
    if (req.url.startsWith('/gz')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'content-length': String(GZ.length) })
      res.end(GZ)
      return
    }
    if (req.url.startsWith('/over')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(OVER.length) })
      res.end(OVER)
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('fallback:' + req.url)
  })
  const httpPort = await listenOnRandomPort(httpServer)
  const HOST = `fixture.test:${httpPort}`

  /* ---------- case 1: sequential gzip bodies are fully captured ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules } })
    const ids = []
    for (let i = 0; i < 5; i++) {
      const r = await proxyGet(proxyPort, HOST, `/gz?seq=${i}`)
      check(`gzip#${i}: 客户端完整收到原始 gzip 字节`, r.status === 200 && r.body.equals(GZ), `got ${r.body.length}B (gzip=${GZ.length}B) status=${r.status}`)
      const rowMsg = await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '').startsWith('/gz?seq=' + i) && row.responseStatus === 200 && !row.response?.incomplete)
      const row = rowMsg.rows.find((x) => (x.request?.path ?? '').startsWith('/gz?seq=' + i))
      ids.push(row.id)
    }
    let allFull = true
    for (let i = 0; i < ids.length; i++) {
      const detail = await getDetail(ids[i], -9300 - i)
      const body = detail?.response?.body ? Buffer.from(detail.response.body, 'base64') : Buffer.alloc(0)
      if (!body.equals(PAYLOAD)) allFull = false
    }
    check('gzip×5: getDetail 解压正文全部完整', allFull)
    // exportLogFlows is the CLI export path the report saw empty
    sendToEngine({ type: 'exportLogFlows', requestId: -9400 })
    const exportMsg = await waitForMessage((m) => m.type === 'exportLogFlowsResult' && m.requestId === -9400, 8000)
    const flows = exportMsg.transactions.filter((t) => (t.request?.path ?? '').startsWith('/gz'))
    check('exportLogFlows: gzip 正文非空且完整', flows.length >= 5 && flows.every((t) => t.response?.body && Buffer.from(t.response.body, 'base64').equals(PAYLOAD)), `flows=${flows.length}`)
  } catch (e) {
    check('gzip 捕获闭环', false, e.message)
  }

  /* ---------- case 2: buffered-forward overflow refuses loudly ---------- */
  try {
    // a response-body rewrite action forces the buffered path
    sendToEngine({
      type: 'rules',
      rules: {
        ...baseRules,
        rewrite: [{ id: 'rw-body', enabled: true, url: `http://${HOST}/over*`, actions: [{ id: 'a', type: 'response-body-replace', search: 'nope', replace: 'nope' }] }]
      }
    })
    const r = await proxyGet(proxyPort, HOST, '/over')
    check('缓冲超限: 返回 502 拒绝而非截断的 200', r.status === 502 && r.headers['x-openproxyman-truncated'] === 'true', `status=${r.status}`)
    check('缓冲超限: 客户端不收到 3MiB 残缺 200 体', !(r.status === 200 && r.body.length === OVER.length), `status=${r.status} len=${r.body.length}`)
    const rowMsg = await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '') === '/over' && row.state === 'failure')
    const row = rowMsg.rows.find((x) => (x.request?.path ?? '') === '/over')
    check('缓冲超限: 事务标记 failure + error 说明', row?.state === 'failure' && (row.responseStatus ?? 0) !== 200, `state=${row?.state}`)
  } catch (e) {
    check('缓冲超限拒绝', false, e.message)
  }

  console.log('----------------------------------------------------------------------')
  console.log(`verify_round10: ${passed} passed / ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('verify fatal:', err)
  process.exit(2)
})
