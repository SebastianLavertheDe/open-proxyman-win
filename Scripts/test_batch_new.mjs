// E2E test for the 2026-11-21 batch: query-param rewrite, anchored regex
// semantics, breakpoint refuse/retarget, onConnect hook, WebSocket message
// hook (frame rewrite mode), DNS override with a domain target, compose
// timeout. Drives the built engine bundle with a fake parentPort.
// Usage: node Scripts/test_batch_new.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening } from './test-helpers.mjs'

const { engineMessages, sendToEngine, waitForMessage, waiters } = createEngineHarness()

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-batch-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* fixture: HTTP echo + slow endpoint + WS echo */
const fixture = createServerAsHttp()
fixture.on('connection', (sock) => console.error('[fixture] connection from', sock.remoteAddress, sock.remotePort))
fixture.on('clientError', (e, sock) => console.error('[fixture] clientError', e.message))
fixture.on('request', (req) => console.error('[fixture] request', req.method, req.url))
function createServerAsHttp() {
  const srv = createHttpServer((req, res) => {
    if (req.url === '/slowly') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('SLOW-DONE')
      }, 1500)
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
  srv.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (buf) => {
      if (buf.length < 2) return
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        len = (buf[2] << 8) | buf[3]
        off += 2
      } else if (len === 127) {
        len = Number(buf.readBigUInt64BE(2))
        off += 8
      }
      let payload = buf.subarray(off, off + len)
      if (masked) {
        const mask = buf.subarray(off, off + 4)
        payload = Buffer.from(buf.subarray(off + 4, off + 4 + len))
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        off += 4
      }
      const reply = Buffer.from(`echo:${payload.toString('utf8')}`, 'utf8')
      const head = Buffer.from([0x81, reply.length])
      socket.write(Buffer.concat([head, reply]))
      void opcode
    })
  })
  return srv
}
const fixturePort = await listenOnRandomPort(fixture)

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
function proxyGet(path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: `http://fixture.test:${fixturePort}${path}`,
      method: 'GET',
      headers: { Host: `fixture.test:${fixturePort}`, ...extraHeaders }
    })
    const chunks = []
    req.on('response', (res) => {
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: e.message }))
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
  environments: [],
  h2Enabled: false,
  h2cUpstream: false,
  h2UpstreamEnabled: false
}

async function setRules(patch) {
  console.error('[step] setRules')
  // rules are applied synchronously through the fake parentPort — no settle wait needed
  sendToEngine({ type: 'rules', rules: { ...baseRules, ...patch } })
}

console.error('[step] pre-1')
/* 1. query-param rewrite */
await setRules({
  rewrite: [
    { id: 'rwq', enabled: true, url: `http://fixture.test:${fixturePort}/qtest*`, actions: [{ id: 'a', type: 'request-query-set', queryName: 'marker', queryValue: 'xyz-123' }] }
  ]
})
try {
  console.error('[step] req1')
  const r = await proxyGet('/qtest')
  console.error('[step] req1 done')
  check('Rewrite query-set: 请求 URL 追加参数', r.body.toString() === 'fallback:/qtest?marker=xyz-123', `body=${r.body.toString()}`)
} catch (e) {
  check('Rewrite query-set', false, e.message)
}

/* 2. anchored regex semantics: '/old' must NOT match '.../x/old' */
await setRules({
  redirect: [{ id: 'rx', enabled: true, url: `http://fixture\\.test:${fixturePort}/old`, isRegex: true, statusCode: 301, location: 'https://should-not-hit' }]
})
try {
  const r = await proxyGet('/x/old')
  check('正则锚定: 部分子串不再命中', r.status === 200 && r.body.toString() === 'fallback:/x/old', `status=${r.status} body=${r.body.toString().slice(0, 50)}`)
  const r2 = await proxyGet('/old')
  check('正则锚定: 整 URL 命中生效', r2.status === 301, `status=${r2.status}`)
} catch (e) {
  check('正则锚定', false, e.message)
}

/* 3. breakpoint refuse with custom status */
await setRules({
  redirect: [],
  breakpoints: [{ id: 'bp1', enabled: true, url: `http://fixture.test:${fixturePort}/bp*`, scope: 'request' }]
})
try {
  const pendingPromise = new Promise((resolve) => {
    waiters.push((m) => {
      if (m.type === 'breakpoint') {
        resolve(m.pending)
        return true
      }
      return false
    })
  })
  const responsePromise = proxyGet('/bp-refuse')
  const pending = await pendingPromise
  sendToEngine({ type: 'breakpointResolve', pendingId: pending.id, action: 'refuse', status: 429 })
  const r = await responsePromise
  check('断点 Refuse 返回自定义 429', r.status === 429, `status=${r.status} body=${r.body.toString().slice(0, 40)}`)
} catch (e) {
  check('断点 Refuse', false, e.message)
}

/* 4. breakpoint retarget via execute + url */
try {
  const pendingPromise = new Promise((resolve) => {
    waiters.push((m) => {
      if (m.type === 'breakpoint') {
        resolve(m.pending)
        return true
      }
      return false
    })
  })
  const responsePromise = proxyGet('/bp-move')
  const pending = await pendingPromise
  sendToEngine({
    type: 'breakpointResolve',
    pendingId: pending.id,
    action: 'execute',
    headers: pending.headers,
    url: `http://fixture.test:${fixturePort}/data`
  })
  const r = await responsePromise
  check('断点 retarget: URL 改写转发到 /data', r.status === 200 && r.body.toString() === 'HELLOW', `status=${r.status} body=${r.body.toString().slice(0, 40)}`)
} catch (e) {
  check('断点 retarget', false, e.message)
}

/* 5. onConnect hook retargets the upstream */
await setRules({
  breakpoints: [],
  scripts: [
    {
      id: 'sc1',
      name: 'connect-retarget',
      enabled: true,
      code: `function onConnect(ctx) {
  ctx.request.host = '127.0.0.1'
  ctx.request.port = ${fixturePort}
}`
    }
  ]
})
try {
  const r = await proxyGet('/onconnect-test')
  check('脚本 onConnect: 上游重定向', r.status === 200 && r.body.toString() === 'fallback:/onconnect-test', `status=${r.status} body=${r.body.toString().slice(0, 50)}`)
} catch (e) {
  check('脚本 onConnect', false, e.message)
}

/* 6. onWebSocketMessage hook (frame rewrite mode) */
await setRules({
  scripts: [
    {
      id: 'sc2',
      name: 'ws-rewrite',
      enabled: true,
      code: `async function onWebSocketMessage(ctx) {
  if (ctx.direction === 'send') {
    ctx.setPayload('scripted-hello')
  }
}`
    }
  ]
})
try {
  const wsResult = await new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const connectReq = request({ host: '127.0.0.1', port: proxyPort, path: `ws://fixture.test:${fixturePort}/ws`, method: 'GET', headers: { Host: `fixture.test:${fixturePort}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } })
      connectReq.on('upgrade', (res, socket) => {
        const payload = Buffer.from('original-msg', 'utf8')
        const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
        const masked = Buffer.from(payload)
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3]
        const head = Buffer.from([0x81, 0x80 | payload.length])
        socket.write(Buffer.concat([head, mask, masked]))
        socket.on('data', (d) => {
          resolve(d.toString('latin1'))
          socket.destroy()
        })
        setTimeout(() => resolve(''), 3000)
      })
      connectReq.on('error', reject)
      connectReq.end()
    })
  })
  check('WS 消息钩子: 组帧重写生效', wsResult.includes('echo:scripted-hello'), `raw=${JSON.stringify(wsResult.slice(0, 60))}`)
} catch (e) {
  check('WS 消息钩子', false, e.message)
}

/* 7. DNS override with a domain target */
await setRules({
  scripts: [],
  dnsOverride: [
        { id: 'dnsStar', enabled: true, host: '*', ip: '127.0.0.1' },
        { id: 'dns2', enabled: true, host: '*.dnstest', ip: 'localhost' }
      ]
})
try {
  const r = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: `http://a.dnstest:${fixturePort}/data`, method: 'GET', headers: { Host: `a.dnstest:${fixturePort}` } })
    const chunks = []
    req.on('response', (res) => {
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
    })
    req.on('error', (e) => resolve({ status: 0, body: Buffer.alloc(0), error: e.message }))
    req.end()
  })
  check('DNS override 域名目标(-> localhost)', r.status === 200 && r.body.toString() === 'HELLOW', `status=${r.status} body=${r.body.toString().slice(0, 40)} err=${r.error ?? ''}`)
} catch (e) {
  check('DNS override 域名目标', false, e.message)
}

/* 8. compose timeout */
try {
  const detail = await new Promise((resolve, reject) => {
    sendToEngine({ type: 'compose', method: 'GET', url: `http://fixture.test:${fixturePort}/slowly`, headers: [{ name: 'Host', value: `fixture.test:${fixturePort}` }], bodyBase64: undefined, timeoutMs: 300, requestId: 777 })
    const timer = setTimeout(() => reject(new Error('compose result timeout')), 8000)
    waiters.push((m) => {
      if (m.type === 'composeResult' && m.requestId === 777) {
        clearTimeout(timer)
        resolve(m.transaction)
        return true
      }
      return false
    })
  })
  check('Compose 超时: 300ms 中止 /slowly(1.5s)', (detail?.error ?? '').includes('timeout'), `error=${detail?.error ?? '(none)'} state=${detail?.state}`)
} catch (e) {
  check('Compose 超时', false, e.message)
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
