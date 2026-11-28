// E2E regression: streaming response ordering + backpressure through the proxy.
//   A: throttled stream (bandwidth rule + jitter, 2MiB / 250 chunks) — received bytes
//      strictly in order; per-chunk pacing must not reorder (ResponseThrottler FIFO).
//   B: unthrottled ~5MiB / 1250 chunks — same order/completeness asserts.
//   C: slow client (socket paused 2s mid-transfer) — engine process RSS growth stays
//      bounded (write side must honor res.write() backpressure), full body after resume.
//   D: h2 equivalent of A over TLS MITM (h2Enabled + ALPN h2) — http2.ts serial write queue.
// Usage: node Scripts/test_streaming_order.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import * as http2 from 'node:http2'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow, waitFor } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- forge (h2 fixture needs a TLS server) ---------- */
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
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert)
  }
}

/* ---------- deterministic chunk payloads with per-chunk sequence markers ---------- */
function fillerBytes(len, seed) {
  const out = Buffer.alloc(len)
  let x = (seed * 2654435761 + 1013904223) >>> 0
  for (let i = 0; i < len; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    out[i] = x & 0xff
  }
  return out
}
function chunkPayload(i, size) {
  const head = Buffer.from(`#${String(i).padStart(8, '0')}#`, 'latin1') // 10-byte marker
  return Buffer.concat([head, fillerBytes(size - head.length, i + 1)])
}
function expectedBody(nChunks, size) {
  const parts = []
  for (let i = 0; i < nChunks; i++) parts.push(chunkPayload(i, size))
  return Buffer.concat(parts)
}
function firstDiff(a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i
  return n
}

/* ---------- pass/fail helpers ---------- */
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
function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      t.unref?.()
    })
  ])
}
function assertOrdered(label, buf, expected, nChunks, size) {
  check(`${label}: 总字节数一致`, buf.length === expected.length, `got=${buf.length} want=${expected.length}`)
  let okOrder = true
  let badAt = -1
  const maxScan = Math.min(nChunks, Math.floor(buf.length / size))
  for (let k = 0; k < maxScan; k++) {
    const m = buf.subarray(k * size, k * size + 10).toString('latin1')
    if (m !== `#${String(k).padStart(8, '0')}#`) {
      okOrder = false
      badAt = k
      break
    }
  }
  check(`${label}: 收到的字节序严格递增(序列标记扫描)`, okOrder && maxScan === nChunks, `first out-of-order chunk #${badAt}, scanned=${maxScan}/${nChunks}`)
  check(`${label}: 内容逐字节一致`, buf.equals(expected), `first diff at offset ${firstDiff(buf, expected)}`)
}

/* ---------- streaming clients ---------- */
/** GET through the proxy, collecting the raw response body. Optionally simulates a slow client. */
function proxyStreamGet(proxyPort, targetUrl, { pauseAfterBytes = 0, pauseMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: target.href, // absolute URI form for the proxy
      method: 'GET',
      headers: { Host: target.host }
    })
    const chunks = []
    let total = 0
    let paused = false
    const t0 = Date.now()
    req.on('response', (res) => {
      res.on('data', (c) => {
        chunks.push(c)
        total += c.length
        if (!paused && pauseAfterBytes > 0 && total >= pauseAfterBytes) {
          paused = true
          res.pause()
          setTimeout(() => res.resume(), pauseMs)
        }
      })
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), elapsed: Date.now() - t0 }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

/** GET over h2 through the proxy's TLS MITM: CONNECT, TLS handshake with ALPN h2, then http2.connect. */
function h2StreamGet(proxyPort, host, port, urlPath) {
  return new Promise((resolve, reject) => {
    // Switching h2Enabled intentionally retires existing proxy connections.
    // A CONNECT tunnel needs a fresh socket instead of a global-agent socket
    // from cases A–C that may still be queued for removal after that switch.
    const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `${host}:${port}`, method: 'CONNECT', agent: false })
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
          resolve({ buffer: Buffer.concat(chunks) })
        })
        h2req.on('error', reject)
      })
      tlsSocket.on('error', reject)
    })
    connectReq.on('error', reject)
    connectReq.end()
  })
}

/* ---------- main ---------- */
async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-stream-'))
  await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  /* fixture: ordered-chunk streaming server (shared by the http and https listeners) */
  const orderedHandler = (req, res) => {
    const u = new URL(req.url ?? '/', 'http://fixture')
    const nChunks = parseInt(u.searchParams.get('chunks') ?? '0', 10)
    const size = parseInt(u.searchParams.get('size') ?? '0', 10)
    res.writeHead(200, { 'content-type': 'application/octet-stream' }) // no content-length -> chunked
    let i = 0
    const writeNext = () => {
      if (res.destroyed) return
      if (i >= nChunks) {
        res.end()
        return
      }
      res.write(chunkPayload(i, size))
      i++
      setImmediate(writeNext) // separate event-loop ticks -> many independent upstream data events
    }
    writeNext()
    res.on('error', () => res.destroy())
  }
  const httpServer = createHttpServer(orderedHandler)
  const httpPort = await listenOnRandomPort(httpServer)
  const serverCert = makeServerCert('secure.test.local')
  const httpsServer = https.createServer({ key: serverCert.key, cert: serverCert.cert }, orderedHandler)
  const httpsPort = await listenOnRandomPort(httpsServer)

  const baseRules = {
    sslProxying: [],
    sslProxyingWildcard: true,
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
  /** bandwidth rule with jitter: per-chunk sleeps vary -> naive per-chunk timers reorder */
  const bwRule = {
    id: 'bw1',
    enabled: true,
    host: '*',
    latencyMs: 0,
    bandwidthBytesPerSec: 4 * 1024 * 1024, // 4 MiB/s
    bandwidthJitterPercent: 60
  }

  /* ---------- case A: throttled stream keeps strict order ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules, latency: [bwRule] } })
    const nChunks = 250
    const size = 8400 // 2.1 MiB total
    const expected = expectedBody(nChunks, size)
    const target = `http://127.0.0.1:${httpPort}/ordered-stream?chunks=${nChunks}&size=${size}`
    const r = await withTimeout(proxyStreamGet(proxyPort, target), 30000, 'case A')
    assertOrdered('用例A(限速2MiB流)', r.buffer, expected, nChunks, size)
    check('用例A: 限速生效(耗时>=300ms)', r.elapsed >= 300, `elapsed=${r.elapsed}ms`)
    // captured row reflects the full streamed body
    await waitForRow({ waitForMessage }, (row) => (row.request?.path ?? '').includes('chunks=250') && row.responseStatus === 200 && row.response?.bodySize === expected.length)
    check('用例A: 捕获行 bodySize=完整长度', true)
  } catch (e) {
    check('用例A(限速2MiB流)', false, e.message)
  }

  /* ---------- case B: unthrottled large stream keeps strict order ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules } })
    const nChunks = 1250
    const size = 4194 // ~5.24 MiB total
    const expected = expectedBody(nChunks, size)
    const target = `http://127.0.0.1:${httpPort}/ordered-stream?chunks=${nChunks}&size=${size}`
    const r = await withTimeout(proxyStreamGet(proxyPort, target), 60000, 'case B')
    assertOrdered('用例B(不限速5MiB流)', r.buffer, expected, nChunks, size)
  } catch (e) {
    check('用例B(不限速5MiB流)', false, e.message)
  }

  /* ---------- case C: slow client — bounded RSS growth, full delivery after resume ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules } })
    const nChunks = 1250
    const size = 4194
    const expected = expectedBody(nChunks, size)
    const target = `http://127.0.0.1:${httpPort}/ordered-stream?chunks=${nChunks}&size=${size}`
    const rssBefore = process.memoryUsage().rss
    const samples = []
    const sampler = setInterval(() => samples.push(process.memoryUsage().rss), 150)
    sampler.unref?.()
    const r = await withTimeout(
      proxyStreamGet(proxyPort, target, { pauseAfterBytes: 256 * 1024, pauseMs: 2000 }),
      90000,
      'case C'
    )
    clearInterval(sampler)
    const rssAfter = process.memoryUsage().rss
    const peakDelta = Math.max(...samples, rssAfter) - rssBefore
    check('用例C: 慢客户端期间 RSS 增长有界(<150MiB)', peakDelta < 150 * 1024 * 1024, `peakDelta=${(peakDelta / 1048576).toFixed(1)}MiB rssBefore=${(rssBefore / 1048576).toFixed(0)}MiB`)
    assertOrdered('用例C(慢客户端恢复后)', r.buffer, expected, nChunks, size)
  } catch (e) {
    check('用例C(慢客户端)', false, e.message)
  }

  /* ---------- case D: h2 over TLS MITM — same throttled-ordering scenario ---------- */
  try {
    sendToEngine({
      type: 'rules',
      rules: {
        ...baseRules,
        h2Enabled: true,
        dnsOverride: [{ id: 'dns1', enabled: true, host: 'secure.test.local', ip: '127.0.0.1' }],
        latency: [bwRule]
      }
    })
    const nChunks = 250
    const size = 8400
    const expected = expectedBody(nChunks, size)
    const r = await withTimeout(
      h2StreamGet(proxyPort, 'secure.test.local', httpsPort, `/ordered-stream?chunks=${nChunks}&size=${size}`),
      45000,
      'case D (h2)'
    )
    assertOrdered('用例D(h2 MITM 限速流)', r.buffer, expected, nChunks, size)
    // confirm the transaction actually rode h2 on the client leg (engine records 2.0)
    await waitFor('captured h2 row for the case-D transaction', () => {
      const rowsMsg = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
      return rowsMsg.some(
        (x) => x.request?.scheme === 'https' && (x.request?.path ?? '').includes('chunks=250') && x.request?.httpVersion === '2.0'
      )
    })
    check('用例D: 客户端腿以 h2 协商(request.httpVersion=2.0)', true)
  } catch (e) {
    check('用例D(h2 MITM 限速流)', false, e.message)
    console.error('h2 diagnostics:', JSON.stringify(engineMessages.filter(message => ['log', 'rows'].includes(message.type)).slice(-3)))
  }

  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  httpServer.close()
  httpsServer.close()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('E2E fatal:', err)
  process.exit(2)
})
