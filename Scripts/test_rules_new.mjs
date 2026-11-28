// E2E test: new rule types — Redirect, Rewrite (headers/body/status),
// Abort (drop/refuse) and network conditions (bandwidth/latency).
// Drives the built engine bundle directly with a fake parentPort.
// Usage: node Scripts/test_rules_new.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow } from './test-helpers.mjs'

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage, waiters } = createEngineHarness()

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-rules-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture ---------- */
const fixture = createHttpServer((req, res) => {
  if (req.url === '/echo') {
    const headers = JSON.stringify(req.headers)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(headers)
    return
  }
  if (req.url === '/data') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 6 })
    res.end('HELLOW')
    return
  }
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('fallback:' + req.url)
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

function proxyGet(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: `http://127.0.0.1:${fixturePort}${path}`,
      method: 'GET',
      headers: { Host: `127.0.0.1:${fixturePort}`, ...headers }
    })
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
  h2Enabled: false,
  h2cUpstream: false,
  h2UpstreamEnabled: false
}

/* ---------- 1. baseline ---------- */
try {
  sendToEngine({ type: 'rules', rules: baseRules })
  /* rules applied synchronously via the fake parentPort */
  const r = await proxyGet('/data')
  check('baseline /data 透传', r.status === 200 && r.body.toString() === 'HELLOW', `status=${r.status} body=${r.body.toString().slice(0, 30)}`)
} catch (e) {
  check('baseline /data 透传', false, e.message)
}

/* ---------- 2. Redirect rule ---------- */
try {
  sendToEngine({
    type: 'rules',
    rules: {
      ...baseRules,
      redirect: [{ id: 'rd1', enabled: true, url: `http://127.0.0.1:${fixturePort}/old*`, statusCode: 302, location: 'https://new.example.com/moved' }]
    }
  })
  /* rules applied synchronously via the fake parentPort */
  const r = await proxyGet('/old-thing')
  check(
    'Redirect 规则本地 302',
    r.status === 302 && r.headers.location === 'https://new.example.com/moved',
    `status=${r.status} location=${r.headers.location}`
  )
} catch (e) {
  check('Redirect 规则本地 302', false, e.message)
}

/* ---------- 3. Rewrite rules ---------- */
try {
  sendToEngine({
    type: 'rules',
    rules: {
      ...baseRules,
      rewrite: [
        {
          id: 'rw1',
          enabled: true,
          url: `http://127.0.0.1:${fixturePort}/echo`,
          actions: [
            { id: 'a1', type: 'request-header-set', headerName: 'X-Rewritten-By', headerValue: 'openproxyman' },
            { id: 'a2', type: 'response-body-replace', search: 'openproxyman', replace: 'REWRITTEN', caseSensitive: false },
            { id: 'a3', type: 'response-header-set', headerName: 'X-Opx-Rewrite', headerValue: 'yes' }
          ]
        }
      ]
    }
  })
  /* rules applied synchronously via the fake parentPort */
  const r = await proxyGet('/echo', { 'x-original': 'keep-me' })
  const body = r.body.toString()
  // the injected request header is echoed back by the fixture, then the
  // response-body replace rule rewrites its value inside that echo — both
  // behaviors are visible in one payload
  const headerInjected = body.includes('"x-original":"keep-me"') && body.includes('REWRITTEN')
  check('Rewrite: 请求头注入(+回显 body 被同一规则替换)', headerInjected, `body=${body.slice(0, 120)}`)
  check(
    'Rewrite: 响应 body 替换',
    body.includes('REWRITTEN') && !body.includes('openproxyman'),
    `body=${body.slice(0, 80)}`
  )
  check('Rewrite: 响应头设置', r.headers['x-opx-rewrite'] === 'yes', `headers=${Object.keys(r.headers).join(',')}`)
} catch (e) {
  check('Rewrite 规则', false, e.message)
}

/* ---------- 4. Abort rules ---------- */
try {
  sendToEngine({
    type: 'rules',
    rules: { ...baseRules, abort: [{ id: 'ab1', enabled: true, url: `http://127.0.0.1:${fixturePort}/telemetry*`, mode: 'drop' }] }
  })
  /* rules applied synchronously via the fake parentPort */
  const aborted = await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: `http://127.0.0.1:${fixturePort}/telemetry/ping`,
      method: 'GET',
      headers: { Host: `127.0.0.1:${fixturePort}` }
    })
    req.on('response', () => resolve('got-response'))
    req.on('error', () => resolve('error'))
    req.end()
    setTimeout(() => resolve('timeout'), 4000)
  })
  check('Abort: drop 掐断连接', aborted === 'error', `result=${aborted}`)
} catch (e) {
  check('Abort: drop 掐断连接', false, e.message)
}

try {
  sendToEngine({
    type: 'rules',
    rules: { ...baseRules, abort: [{ id: 'ab2', enabled: true, url: `http://127.0.0.1:${fixturePort}/refuse*`, mode: 'refuse' }] }
  })
  /* rules applied synchronously via the fake parentPort */
  const r = await proxyGet('/refuse-me')
  check('Abort: refuse 502', r.status === 502, `status=${r.status}`)
} catch (e) {
  check('Abort: refuse 502', false, e.message)
}

/* ---------- 5. Latency + bandwidth ---------- */
try {
  sendToEngine({
    type: 'rules',
    rules: {
      ...baseRules,
      latency: [
        {
          id: 'lat1',
          enabled: true,
          host: '*',
          latencyMs: 400
        }
      ]
    }
  })
  /* rules applied synchronously via the fake parentPort */
  const t0 = Date.now()
  const r = await proxyGet('/data')
  const elapsed = Date.now() - t0
  check('Network Conditions: latency 400ms 生效', r.status === 200 && elapsed >= 380, `status=${r.status} elapsed=${elapsed}ms`)
} catch (e) {
  check('Network Conditions: latency', false, `${e.message} code=${e.code}`)
}

/* ---------- 6. regex rule matching ---------- */
try {
  sendToEngine({
    type: 'rules',
    rules: {
      ...baseRules,
      redirect: [{ id: 'rd2', enabled: true, url: `http://127\\.0\\.0\\.1:${fixturePort}/v[0-9]+/x`, isRegex: true, statusCode: 301, location: 'https://regex-hit.test' }]
    }
  })
  /* rules applied synchronously via the fake parentPort */
  const miss = await proxyGet('/vX/x')
  const hit = await proxyGet('/v2/x')
  check(
    '正则规则匹配(isRegex)',
    miss.status === 200 && hit.status === 301 && hit.headers.location === 'https://regex-hit.test',
    `miss=${miss.status} hit=${hit.status}/${hit.headers.location}`
  )
} catch (e) {
  check('正则规则匹配', false, e.message)
}

/* ---------- capture assertions via engine detail ---------- */
try {
  // rows emission is throttled — wait until the /data row actually flushed
  await waitForRow({ waitForMessage }, (r) => r.request?.path === '/data')
  const rowsMsg = engineMessages.filter((m) => m.type === 'rows')
  const allRows = rowsMsg.flatMap((m) => m.rows)
  const dataRow = allRows.filter((r) => r.request?.path === '/data').pop()
  if (!dataRow) throw new Error('no /data row captured')
  const detail = await new Promise((resolve, reject) => {
    // register the waiter BEFORE sending: the fake parentPort delivers synchronously
    const timer = setTimeout(() => reject(new Error('detail timeout')), 3000)
    waiters.push((message) => {
      if (message.type === 'detail' && message.requestId === 12345) {
        clearTimeout(timer)
        resolve(message.transaction)
        return true
      }
      return false
    })
    sendToEngine({ type: 'getDetail', id: dataRow.id, requestId: 12345 })
  })
  const timing = detail?.timing ?? []
  check(
    'capture: timing 记录了 DNS/处理/TTFB 阶段',
    timing.length >= 2 && timing.some((e) => e.label === 'DNS') && timing.some((e) => e.label === 'Time To First Byte'),
    JSON.stringify(timing).slice(0, 160)
  )
} catch (e) {
  check('capture: timing', false, e.message)
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
