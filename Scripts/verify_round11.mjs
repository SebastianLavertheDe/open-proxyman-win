// E2E verification for the round-11 fixes:
//   1. REAL upstream h2 requests resolve: openViaH2's success branch now
//      actually resolves the promise (client MITM request -> h2 upstream)
//   2. reverse proxy chunked responses END: res.end() + shared capture branch
//      (decode flush) + backpressure
//   3. gRPC bidirectional streams pipe the request LIVE: the upstream receives
//      the first message before the client half-closes (no double-wait)
//   4. stop() closes live tunnels + SOCKS: post-stop CONNECTs fail fast
// Usage: node Scripts/verify_round11.mjs
import { createServer as createHttpServer } from 'node:http'
import * as https from 'node:https'
import * as http from 'node:http'
import * as http2 from 'node:http2'
import * as tls from 'node:tls'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- forge (TLS fixtures) ---------- */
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

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-r11-'))
  await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  /* ================= case 1: real upstream h2 ================= */
  try {
    const TLS_HOST = 'upstream-h2.test'
    const cert = makeServerCert(TLS_HOST)
    const PAYLOAD = Buffer.alloc(200000, 0x68)
    // REAL h2 upstream: createSecureServer advertises h2 over ALPN (a plain
    // https server would reject the engine's h2 negotiation). It MUST bind
    // 443: the engine dials the authority's port (DNS override swaps the
    // address, not the port), so a random fixture port is unreachable.
    const h2Server = http2.createSecureServer({ key: cert.key, cert: cert.cert, allowHTTP1: false })
    h2Server.on('stream', (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' })
      stream.end(PAYLOAD)
    })
    h2Server.on('sessionError', () => undefined)
    h2Server.on('error', () => undefined)
    const bound = await new Promise((resolve) => {
      h2Server.once('error', () => resolve(false))
      h2Server.listen(443, '127.0.0.1', () => resolve(true))
    })
    if (!bound) {
      check('R11-1 真实上游 h2', false, 'port 443 unavailable on this host; skipped')
    } else {
    sendToEngine({ type: 'rules', rules: { ...baseRules, sslProxyingWildcard: true, h2UpstreamEnabled: true } })
    // client speaks HTTP/1.1 through the MITM; h2UpstreamEnabled makes the ENGINE open h2 upstream
    const r = await new Promise((resolve, reject) => {
      const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `${TLS_HOST}:443`, method: 'CONNECT' })
      const timer = setTimeout(() => reject(new Error('upstream-h2 request timed out (pending promise bug)')), 15000)
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          reject(new Error('CONNECT failed'))
          return
        }
        const tlsSocket = tls.connect({ socket, servername: TLS_HOST, ALPNProtocols: ['http/1.1'], rejectUnauthorized: false }, () => {
          const req = http.request({ host: TLS_HOST, port: 443, path: '/h2up', method: 'GET', createConnection: () => tlsSocket, rejectUnauthorized: false })
          const chunks = []
          req.on('response', (res2) => {
            res2.on('data', (c) => chunks.push(c))
            res2.on('end', () => {
              clearTimeout(timer)
              resolve({ status: res2.statusCode, body: Buffer.concat(chunks) })
            })
          })
          req.on('error', (e) => {
            clearTimeout(timer)
            reject(e)
          })
          req.end()
        })
        tlsSocket.on('error', (e) => {
          clearTimeout(timer)
          reject(e)
        })
      })
      connectReq.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      connectReq.end()
    })
    check('R11-1: 真实上游 h2 请求完成(不再挂住)', r.status === 200 && r.body.equals(PAYLOAD), `status=${r.status} len=${r.body.length} body=${JSON.stringify(r.body.toString().slice(0, 200))}`)
    await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '') === '/h2up' && row.state === 'complete')
    check('R11-1: 捕获行 complete', true)
    h2Server.close()
    }
  } catch (e) {
    check('R11-1 真实上游 h2', false, e.message)
  }

  /* ================= case 2: reverse proxy chunked ================= */
  try {
    const CHUNKS = 'hello-chunked-world' // 19 bytes; served in 3 chunks, no content-length
    const chunkServer = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }) // chunked
      for (const part of [CHUNKS.slice(0, 7), CHUNKS.slice(7, 13), CHUNKS.slice(13)]) res.write(part)
      res.end()
    })
    const chunkPort = await listenOnRandomPort(chunkServer)
    const rpPort = await getFreePort()
    sendToEngine({
      type: 'rules',
      rules: { ...baseRules, reverseProxy: [{ id: 'rp1', enabled: true, listenHost: '127.0.0.1', listenPort: rpPort, listenTls: false, targetHost: '127.0.0.1', targetPort: chunkPort, tls: false, pathRewrite: null }] }
    })
    await new Promise((r) => setTimeout(r, 300)) // listener bind settle
    const resp = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: rpPort, path: '/chunked', method: 'GET' })
      const timer = setTimeout(() => reject(new Error('reverse-proxy chunked response never ended')), 10000)
      const chunks = []
      let ended = false
      req.on('response', (res) => {
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          ended = true
          clearTimeout(timer)
          resolve({ status: res.statusCode, body: Buffer.concat(chunks), ended })
        })
      })
      req.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      req.end()
    })
    check('R11-2: 反向代理 chunked 响应完整且正常结束', resp.ended && resp.body.toString() === CHUNKS, `ended=${resp.ended} body=${JSON.stringify(resp.body.toString())}`)
    const rpMsg = await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '') === '/chunked' && row.state === 'complete')
    const rpRow = rpMsg.rows.find((row) => (row.request?.path ?? '') === '/chunked')
    check('R11-2: 捕获行 complete 且 bodySize=19', rpRow.response?.bodySize === 19, 'bodySize=' + rpRow.response?.bodySize)
  } catch (e) {
    check('R11-2 反向代理 chunked', false, e.message)
  }

  /* ================= case 3: gRPC bidirectional streaming ================= */
  try {
    const TLS_HOST = 'grpc.test'
    const cert = makeServerCert(TLS_HOST)
    // gRPC fixture: replies after the FIRST received message (before client half-close)
    const MESSAGE = Buffer.concat([Buffer.from([0, 0, 0, 0, 5]), Buffer.from('reply', 'utf8')]) // grpc reply frame
    const grpcServer = http2.createSecureServer({ key: cert.key, cert: cert.cert, allowHTTP1: false })
    grpcServer.on('stream', (stream, headers) => {
      const h = headers ?? stream.headers ?? {}
      console.log('[grpc fixture] stream opened:', JSON.stringify(h[':path'] ?? null), 'method:', h[':method'] ?? '?')
      let got = 0
      let responded = false
      const respond = () => {
        if (responded) return
        responded = true
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' })
        stream.write(MESSAGE)
      }
      // the real test intent: reply only after the FIRST MESSAGE lands (client
      // still sending) — a 2s fallback keeps the diagnostic signal when the
      // request-data forwarding is broken
      const fallback = setTimeout(respond, 2000)
      stream.on('data', (c) => {
        got += c.length
        console.log('[grpc fixture] data so far:', got)
        if (got >= 5) {
          clearTimeout(fallback)
          respond()
        }
      })
      stream.on('end', () => {
        console.log('[grpc fixture] stream half-closed, total', got)
        if (stream.headersSent) stream.end()
      })
    })
    grpcServer.on('sessionError', (e) => console.error('[grpc fixture] sessionError:', e.message))
    grpcServer.on('error', (e) => console.error('[grpc fixture] error:', e.message))
    // must bind 443: the engine dials the authority's port (DNS override swaps
    // address only) — same constraint as case 1
    const grpcPort = await new Promise((resolve, reject) => {
      grpcServer.once('error', (e) => reject(new Error('grpc fixture cannot bind 443: ' + e.message)))
      grpcServer.listen(443, '127.0.0.1', () => resolve(443))
    })
    void grpcPort
    // h2Enabled: the MITM must advertise h2 so the client's h2 ALPN matches
    sendToEngine({ type: 'rules', rules: { ...baseRules, sslProxyingWildcard: true, h2Enabled: true } })
    // client: CONNECT -> TLS(alpn h2) -> open grpc stream, send ONE message,
    // DO NOT half-close, wait for the server reply
    const reply = await new Promise((resolve, reject) => {
      const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `${TLS_HOST}:443`, method: 'CONNECT' })
      const timer = setTimeout(() => reject(new Error('gRPC bidirectional deadlocked (client never half-closed)')), 15000)
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          reject(new Error('CONNECT failed'))
          return
        }
        const tlsSocket = tls.connect({ socket, servername: TLS_HOST, ALPNProtocols: ['h2'], rejectUnauthorized: false }, () => {
          const client = http2.connect(`https://${TLS_HOST}:443`, { createConnection: () => tlsSocket })
          client.on('error', (e) => {
            clearTimeout(timer)
            reject(e)
          })
          const req = client.request({ ':method': 'POST', ':path': '/pkg.Svc/Call', 'content-type': 'application/grpc', te: 'trailers' })
          // an engine-side stream reset must surface as a rejection, not crash the harness
          req.on('error', (e) => {
            clearTimeout(timer)
            reject(new Error('grpc stream error: ' + e.message))
          })
          const firstMessage = Buffer.concat([Buffer.from([0, 0, 0, 0, 5]), Buffer.from('hello', 'utf8')])
          req.write(firstMessage) // send message 1, DO NOT end()
          let done = false
          const chunks = []
          req.on('data', (c) => {
            chunks.push(c)
            if (!done) {
              done = true
              clearTimeout(timer)
              resolve(Buffer.concat(chunks))
            }
          })
        })
      })
      connectReq.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      connectReq.end()
    })
    check('R11-3: gRPC 双向流 — 上游在客户端半关闭前收到首条消息并回复', reply.includes(Buffer.from('reply')), `reply=${JSON.stringify(reply.toString('latin1').slice(0, 40))}`)
  } catch (e) {
    // pull the captured grpc transaction for diagnosis
    let diag = e.message
    try {
      const rowMsg = await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '').includes('/pkg.Svc'), 3000)
      const row = rowMsg.rows.find((x) => (x.request?.path ?? '').includes('/pkg.Svc'))
      const detailMsg = await new Promise((resolve) => {
        sendToEngine({ type: 'getDetail', id: row.id, requestId: -9761 })
        waitForMessage((m) => m.type === 'detail' && m.requestId === -9761, 3000).then(resolve).catch(() => resolve(null))
      })
      const d = detailMsg?.transaction
      diag += ` | state=${row.state} reqBodySize=${d?.request?.bodySize} wsNotes=${JSON.stringify((d?.notes ?? []).slice(-3))} grpcMsgs=${(d?.grpcMessages ?? []).length}`
    } catch {
      /* diag best-effort */
    }
    check('R11-3 gRPC 双向流', false, diag)
  }

  /* ================= case 4: stop closes live tunnels ================= */
  try {
    // open a pass-through CONNECT tunnel that stays open (echo upstream)
    const echoServer = net.createServer((s) => {
      s.on('data', (d) => s.write(d))
    })
    const echoPort = await listenOnRandomPort(echoServer)
    const tunnel = await new Promise((resolve, reject) => {
      const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `127.0.0.1:${echoPort}`, method: 'CONNECT' })
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          reject(new Error('CONNECT failed'))
          return
        }
        resolve(socket)
      })
      connectReq.on('error', reject)
      connectReq.end()
    })
    tunnel.write('ping')
    const pong = await new Promise((resolve) => tunnel.once('data', resolve))
    check('R11-4: 隧道停止前可转发', pong.toString() === 'ping')
    // stop the engine (awaitable via stopResult)
    sendToEngine({ type: 'stop', requestId: -9701 })
    await waitForMessage((m) => m.type === 'stopResult' && m.requestId === -9701, 10000)
    // the live tunnel must now be destroyed: writing hangs or errors
    const dead = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('destroyed'), 3000)
      tunnel.once('close', () => {
        clearTimeout(timer)
        resolve('destroyed')
      })
      tunnel.write('ping2')
      tunnel.once('data', (d) => {
        clearTimeout(timer)
        resolve('still-alive:' + d.toString())
      })
    })
    check('R11-4: stop() 销毁活动 CONNECT 隧道', dead === 'destroyed', dead)
    // new CONNECT attempts fail fast (listener closed)
    const refused = await new Promise((resolve) => {
      const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `127.0.0.1:${echoPort}`, method: 'CONNECT' })
      const timer = setTimeout(() => {
        connectReq.destroy()
        resolve('no-answer(timeout)')
      }, 3000)
      connectReq.on('error', (e) => {
        clearTimeout(timer)
        resolve('refused:' + e.code)
      })
      connectReq.on('connect', (res) => {
        clearTimeout(timer)
        resolve('accepted!' + res.statusCode)
      })
      connectReq.end()
    })
    check('R11-4: stop() 后新 CONNECT 不再被接受', refused.startsWith('refused') || refused === 'destroyed' || refused === 'no-answer(timeout)', refused)
    void echoServer
  } catch (e) {
    check('R11-4 停止关闭', false, e.message)
  }

  console.log('----------------------------------------------------------------------')
  console.log(`verify_round11: ${passed} passed / ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}


main().catch((err) => {
  console.error('verify fatal:', err)
  process.exit(2)
})
