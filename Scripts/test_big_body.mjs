// E2E regression: large request bodies (>8 MiB capture cap) must reach the
// upstream in full on BOTH relay paths — streaming (no tools) and buffered
// (request-side rewrite active). Covers the h2 request-body split too.
// Usage: node Scripts/test_big_body.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitFor } from './test-helpers.mjs'

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-bigbody-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture: counts received request bytes ---------- */
const received = {}
const fixture = createHttpServer((req, res) => {
  let n = 0
  req.on('data', (c) => (n += c.length))
  req.on('end', () => {
    received[req.url] = { bytes: n, contentLength: req.headers['content-length'] ?? null }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ bytes: n }))
  })
  req.on('error', () => {
    res.writeHead(500)
    res.end('fixture error')
  })
})
const fixturePort = await listenOnRandomPort(fixture)

/* ---------- helpers ---------- */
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

const BIG = Buffer.alloc(12 * 1024 * 1024, 0x61) // 12 MiB > 8 MiB capture cap

function proxyPost(urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: `http://127.0.0.1:${fixturePort}${urlPath}`,
        method: 'POST',
        headers: { Host: `127.0.0.1:${fixturePort}`, 'Content-Length': String(body.length), ...headers }
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      }
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

function lastRow(pathPart) {
  const rowsMsg = engineMessages.filter((m) => m.type === 'rows')
  const all = rowsMsg.flatMap((m) => m.rows)
  return [...all].reverse().find((r) => (r.request?.path ?? '').includes(pathPart))
}

const noRules = {
  sslProxying: [],
  sslProxyingWildcard: false,
  sslBypassHosts: [],
  mapLocal: [],
  mapRemote: [],
  blockAllow: [],
  noCache: [],
  dnsOverride: [],
  reverseProxy: [],
  latency: [],
  externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
  clientTLSIdentities: [],
  breakpoints: [],
  scripts: [],
  rewrite: [],
  redirect: [],
  abort: [],
  h2Enabled: false,
  h2cUpstream: false,
  h2UpstreamEnabled: false
}

/* ---------- 1. streaming path (no request tools) ---------- */
try {
  // rules applied synchronously through the fake parentPort
  sendToEngine({ type: 'rules', rules: noRules })
  const r = await proxyPost('/upload-stream', BIG)
  // rows emission is throttled — poll until the captured row carries the final bodySize
  await waitFor('captured /upload-stream row with final bodySize', () => {
    const row = lastRow('/upload-stream')
    return row?.request?.bodySize === BIG.length ? true : false
  })
  const stat = received['/upload-stream']
  check(
    '流式路径: 12MiB 请求体完整到达上游',
    r.status === 200 && stat && stat.bytes === BIG.length && stat.contentLength === String(BIG.length),
    `status=${r.status} got=${stat?.bytes}/${BIG.length} cl=${stat?.contentLength}`
  )
  const row = lastRow('/upload-stream')
  check('流式路径: 捕获 bodySize=完整长度(存储截帽)', row?.request?.bodySize === BIG.length, `bodySize=${row?.request?.bodySize}`)
} catch (e) {
  check('流式路径: 12MiB 请求体完整到达上游', false, e.message)
}

/* ---------- 2. buffered path (request rewrite active) ---------- */
try {
  const rules = {
    ...noRules,
    rewrite: [
      {
        id: 'rw1',
        enabled: true,
        url: `http://127.0.0.1:${fixturePort}/upload-buffered`,
        comment: '',
        actions: [{ id: 'a1', type: 'request-header-set', name: 'X-Buffered', value: '1' }]
      }
    ]
  }
  // rules applied synchronously through the fake parentPort
  sendToEngine({ type: 'rules', rules })
  const r = await proxyPost('/upload-buffered', BIG)
  // rows emission is throttled — poll until the captured row carries the final bodySize
  await waitFor('captured /upload-buffered row with final bodySize', () => {
    const row = lastRow('/upload-buffered')
    return row?.request?.bodySize === BIG.length ? true : false
  })
  const stat = received['/upload-buffered']
  check(
    '缓冲路径: 12MiB 请求体完整到达上游',
    r.status === 200 && stat && stat.bytes === BIG.length && stat.contentLength === String(BIG.length),
    `status=${r.status} got=${stat?.bytes}/${BIG.length} cl=${stat?.contentLength}`
  )
  const row = lastRow('/upload-buffered')
  check('缓冲路径: 捕获 bodySize=完整长度(存储截帽)', row?.request?.bodySize === BIG.length, `bodySize=${row?.request?.bodySize}`)
} catch (e) {
  check('缓冲路径: 12MiB 请求体完整到达上游', false, e.message)
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
