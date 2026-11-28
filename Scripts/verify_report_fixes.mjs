// E2E verification for the four P1 fixes from the 2026-11-22 review:
//   1. header-only response rewrite no longer truncates large responses
//      (12 MiB streamed through a response-header-set rule arrives in full,
//      with the rewritten header applied to the streamed head)
//   2. WebSocket async script hooks are serialized per direction: a slow hook
//      on message A no longer lets message B clobber the shared parse state
//   3. response backpressure reaches the upstream: a paused client stalls the
//      upstream read instead of buffering unboundedly (bounded RSS)
//   4. h2 uncompressed (identity) responses are captured (bodySize + body)
// Usage: node Scripts/verify_report_fixes.mjs
import { createServer as createHttpServer } from 'node:http'
import * as https from 'node:https'
import * as http from 'node:http'
import * as tls from 'node:tls'
import * as http2 from 'node:http2'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- forge (TLS fixture for the h2 case) ---------- */
const forge = require(path.join(projectRoot, 'node_modules/node-forge'))
function makeServerCert(host) {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date(Date.now() - 86400000)
  cert.validity.notAfter = new Date(Date.now() + 864000000)
  cert.setSubject([{ name: 'commonName', value: host }])
  cert.setIssuer([{ name: 'commonName', value: 'Test Server CA' }])
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: host }, { type: 7, value: '127.0.0.1' }] }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) }
}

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
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `http://${host}${urlPath}`,
      method: 'GET',
      headers: { Host: host, ...extraHeaders }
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

/** GET via CONNECT + TLS with ALPN h2 (MITM path for case 4). */
function h2StreamGet(proxyPort, host, port, urlPath) {
  return new Promise((resolve, reject) => {
    const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `${host}:${port}`, method: 'CONNECT' })
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        reject(new Error('CONNECT failed: ' + res.statusCode))
        return
      }
      const tlsSocket = tls.connect({ socket, servername: host, ALPNProtocols: ['h2'], rejectUnauthorized: false }, () => {
        const client = http2.connect(`https://${host}:${port}`, { createConnection: () => tlsSocket })
        client.on('error', reject)
        const h2req = client.request({ ':method': 'GET', ':path': urlPath })
        const chunks = []
        h2req.on('data', (c) => chunks.push(c))
        h2req.on('end', () => {
          client.close()
          resolve(Buffer.concat(chunks))
        })
        h2req.on('error', reject)
      })
      tlsSocket.on('error', reject)
    })
    connectReq.on('error', reject)
    connectReq.end()
  })
}

function engineRssMiB() {
  return process.memoryUsage().rss / (1024 * 1024)
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-verify-'))
  await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  /* ---------- fixtures ---------- */
  const BIG = Buffer.alloc(12 * 1024 * 1024, 0x61) // 12 MiB > 8 MiB capture cap
  const httpServer = createHttpServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(BIG.length) })
      res.end(BIG)
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('fallback:' + req.url)
  })
  const httpPort = await listenOnRandomPort(httpServer)

  const wsServer = createHttpServer((req, res) => {
    res.writeHead(200)
    res.end('ws-fixture')
  })
  wsServer.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (buf) => {
      if (buf.length < 2) return
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        len = (buf[2] << 8) | buf[3]
        off += 2
      }
      let payload = buf.subarray(off, off + len)
      if ((buf[1] & 0x80) !== 0) {
        const mask = buf.subarray(off, off + 4)
        payload = Buffer.from(buf.subarray(off + 4, off + 4 + len))
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      }
      const reply = Buffer.from(`echo:${payload.toString('utf8')}`, 'utf8')
      const head = Buffer.from([0x81, reply.length])
      socket.write(Buffer.concat([head, reply]))
    })
  })
  const wsPort = await listenOnRandomPort(wsServer)

  const TLS_HOST = 'secure.test.local'
  const serverCert = makeServerCert(TLS_HOST)
  const H2_BODY = Buffer.alloc(2_100_000, 0x62) // uncompressed, no content-encoding
  const h2Server = https.createServer({ key: serverCert.key, cert: serverCert.cert }, (req, res) => {
    // node http2 server: respond WITHOUT content-encoding (identity)
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(H2_BODY.length) })
    res.end(H2_BODY)
  })
  const h2Port = await listenOnRandomPort(h2Server)

  /* ---------- case 1: header-only rewrite streams the full 12 MiB ---------- */
  try {
    sendToEngine({
      type: 'rules',
      rules: {
        ...baseRules,
        rewrite: [
          {
            id: 'rw-head',
            enabled: true,
            url: `http://fixture.test:${httpPort}/big`,
            actions: [{ id: 'a1', type: 'response-header-set', headerName: 'X-Rewrite-Probe', headerValue: 'applied' }]
          }
        ]
      }
    })
    const r = await proxyGet(proxyPort, `fixture.test:${httpPort}`, '/big')
    check('P1-1: 12MiB 响应经头部改写规则完整送达', r.body.length === BIG.length && r.body.equals(BIG), `got ${r.body.length}B`)
    check('P1-1: 流式路径头部改写生效', r.headers['x-rewrite-probe'] === 'applied', `x-rewrite-probe=${r.headers['x-rewrite-probe']}`)
    const bigMsg = await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '') === '/big' && row.responseStatus === 200 && !row.response?.incomplete)
    const bigRow = bigMsg.rows.find((row) => (row.request?.path ?? '') === '/big' && !row.response?.incomplete)
    check('P1-1: 捕获 bodySize=12MiB(与转发分离)', bigRow.response?.bodySize === BIG.length, `bodySize=${bigRow.response?.bodySize}`)
  } catch (e) {
    check('P1-1 头部改写大响应', false, e.message)
  }

  /* ---------- case 2: slow WS hook must not drop message B ---------- */
  try {
    sendToEngine({
      type: 'rules',
      rules: {
        ...baseRules,
        scripts: [
          {
            id: 'ws-slow',
            name: 'ws-slow-hook',
            enabled: true,
            code: `async function onWebSocketMessage(ctx) {
  if (ctx.direction === 'send' && ctx.payload.toString() === 'A') {
    await new Promise((r) => setTimeout(r, 150))
  }
}`
          }
        ]
      }
    })
    const echoes = await new Promise((resolve, reject) => {
      const connectReq = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: `ws://fixture.test:${wsPort}/ws`,
        method: 'GET',
        headers: { Host: `fixture.test:${wsPort}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' }
      })
      connectReq.on('upgrade', (res, socket) => {
        const sendMasked = (text) => {
          const payload = Buffer.from(text, 'utf8')
          const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
          const masked = Buffer.from(payload)
          for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3]
          socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]))
        }
        const got = []
        let buf = Buffer.alloc(0)
        socket.on('data', (d) => {
          buf = Buffer.concat([buf, d])
          for (;;) {
            if (buf.length < 2) return
            let len = buf[1] & 0x7f
            let off = 2
            if (len === 126) {
              if (buf.length < 4) return
              len = buf.readUInt16BE(2)
              off = 4
            }
            if (buf.length < off + len) return
            got.push(buf.subarray(off, off + len).toString('utf8'))
            buf = buf.subarray(off + len)
          }
        })
        sendMasked('A')
        setTimeout(() => sendMasked('B'), 40) // B arrives while A's hook is still awaiting
        setTimeout(() => {
          socket.destroy()
          resolve(got)
        }, 1200)
      })
      connectReq.on('error', reject)
      connectReq.end()
    })
    check('P1-2: 慢钩子下 A、B 都按序转发', echoes.length === 2 && echoes[0] === 'echo:A' && echoes[1] === 'echo:B', `got=${JSON.stringify(echoes)}`)
  } catch (e) {
    check('P1-2 WS 竞态', false, e.message)
  }

  /* ---------- case 3: paused client bounds memory, upstream stalls ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules } })
    const TOTAL = 64 * 1024 * 1024
    const CHUNK = 64 * 1024
    let served = 0
    let servedAtResume = 0
    const streamServer = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }) // chunked
      const writeNext = () => {
        if (served >= TOTAL) {
          res.end()
          return
        }
        if (res.destroyed) return
        const n = Math.min(CHUNK, TOTAL - served)
        served += n
        // block when the socket backpressures: write() false -> wait for drain
        if (!res.write(Buffer.alloc(n, 0x63))) res.once('drain', writeNext)
        else setImmediate(writeNext)
      }
      writeNext()
    })
    const streamPort = await listenOnRandomPort(streamServer)
    const rssBefore = engineRssMiB()
    const received = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxyPort, path: `http://fixture.test:${streamPort}/stream`, method: 'GET', headers: { Host: `fixture.test:${streamPort}` } })
      let total = 0
      let paused = false
      const t0 = Date.now()
      req.on('response', (res) => {
        res.on('data', (c) => {
          total += c.length
          if (!paused && total >= 1024 * 1024) {
            paused = true
            res.pause()
            // snapshot what the fixture served while the client is stalled:
            // with backpressure the upstream read stops here; the buggy version
            // poured all 64 MiB into the proxy within the pause window.
            setTimeout(() => {
              servedAtResume = served
              res.resume()
            }, 1500)
          }
        })
        res.on('end', () => resolve({ total, elapsed: Date.now() - t0 }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end()
    })
    const rssAfter = engineRssMiB()
    const rssDelta = rssAfter - rssBefore
    check('P1-3: 暂停客户端后仍完整收到 64MiB', received.total === TOTAL, `got ${received.total}B`)
    check('P1-3: 暂停期间上游停住 (<48MiB, 修复前已全部灌入)', servedAtResume < 48 * 1024 * 1024, `servedAtResume=${(servedAtResume / 1048576).toFixed(1)}MiB`)
    check('P1-3: RSS 增量有界 (<96MiB)', rssDelta < 96, `rssDelta=${rssDelta.toFixed(1)}MiB`)
  } catch (e) {
    check('P1-3 背压', false, e.message)
  }

  /* ---------- case 4: h2 uncompressed response is captured ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules, sslProxyingWildcard: true, h2Enabled: true } })
    const body = await h2StreamGet(proxyPort, TLS_HOST, h2Port, '/h2big')
    check('P1-4: h2 未压缩响应完整送达', body.length === H2_BODY.length && body.equals(H2_BODY), `got ${body.length}B`)
    const h2Msg = await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '') === '/h2big' && row.responseStatus === 200 && !row.response?.incomplete)
    const h2Row = h2Msg.rows.find((row) => (row.request?.path ?? '') === '/h2big' && !row.response?.incomplete)
    check('P1-4: 捕获 bodySize=2100000', h2Row.response?.bodySize === H2_BODY.length, `bodySize=${h2Row.response?.bodySize}`)
    // detail must carry the captured body (requestId-correlated)
    const reqId = -4201
    sendToEngine({ type: 'getDetail', id: h2Row.id, requestId: reqId })
    const detailMsg = await waitForMessage((m) => m.type === 'detail' && m.requestId === reqId, 5000)
    const detailBody = detailMsg.transaction?.response?.body
    const decoded = detailBody ? Buffer.from(detailBody, 'base64') : Buffer.alloc(0)
    check('P1-4: 详情正文非空且一致', decoded.equals(H2_BODY), `decoded=${decoded.length}B`)
  } catch (e) {
    check('P1-4 h2 未压缩捕获', false, e.message)
  }

  console.log('----------------------------------------------------------------------')
  console.log(`verify_report_fixes: ${passed} passed / ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('verify fatal:', err)
  process.exit(2)
})
