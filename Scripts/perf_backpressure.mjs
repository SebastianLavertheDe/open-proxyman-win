// Performance backpressure (anti-regression canary, NOT a strict benchmark):
// slow-client behavior for big bodies through the engine.
//   A: 50 MiB chunked response (in-memory generated, every chunk carries a
//      #seq# marker); the client reads only 64 KiB per 200ms. Run twice:
//      with an 8 MiB/s bandwidth rule ON and OFF. Sample RSS every 500ms;
//      assert full delivery, strictly increasing sequence markers, and
//      RSS peak delta < 250 MiB.
//   B: 20 MiB through a CONNECT tunnel in pass-through mode (SSL proxying
//      disabled): same slow read, bounded RSS, byte-complete stream.
//   C (control): a fast client pulls the same 50 MiB body — elapsed time and
//      RSS delta are recorded as the reference values (informational).
// Usage:
//   node Scripts/perf_backpressure.mjs            # full sizes (50/20 MiB)
//   node Scripts/perf_backpressure.mjs --quick    # 8/4 MiB canary sizes
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening } from './test-helpers.mjs'

const args = process.argv.slice(2)
const QUICK = args.includes('--quick')
const CHUNK_SIZE = 64 * 1024
const A_CHUNKS = QUICK ? 128 : 800 // x 64 KiB = 8 MiB / 50 MiB
const B_CHUNKS = QUICK ? 64 : 320 // x 64 KiB = 4 MiB / 20 MiB

console.log(`perf_backpressure: mode=${QUICK ? 'quick' : 'full'} A=${A_CHUNKS * CHUNK_SIZE / 1048576 | 0}MiB B=${B_CHUNKS * CHUNK_SIZE / 1048576 | 0}MiB (slow client: 64KiB per 200ms)`)

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- forge (HTTPS fixture for the CONNECT tunnel case) ---------- */
const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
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
function fmtMiB(n) {
  return (n / 1048576).toFixed(1)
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

/* ---------- deterministic chunk payloads with per-chunk sequence markers ---------- */
function chunkPayload(i, size) {
  const head = Buffer.from(`#${String(i).padStart(8, '0')}#`, 'latin1') // 10-byte marker
  const body = Buffer.alloc(size - head.length)
  for (let k = 0; k < body.length; k++) body[k] = (i + k) & 0x7f
  return Buffer.concat([head, body])
}

/* ---------- RSS sampler ---------- */
function startSampler(intervalMs) {
  const samples = []
  const t = setInterval(() => samples.push(process.memoryUsage().rss), intervalMs)
  t.unref?.()
  return {
    samples,
    stop() {
      clearInterval(t)
      return process.memoryUsage().rss
    }
  }
}
function peakDeltaOf(sampler, rssBefore) {
  return Math.max(...sampler.samples, sampler.last) - rssBefore
}

/* ---------- streaming validator: #seq# markers strictly increasing, byte count ---------- */
function makeValidator(label, nChunks) {
  let expectSeq = 0
  let bytes = 0
  let badAt = -1
  let carry = '' // marker may straddle chunk boundaries on the wire
  return {
    feed(chunk) {
      bytes += chunk.length
      const text = carry + chunk.toString('latin1')
      carry = ''
      let idx = 0
      for (;;) {
        const start = text.indexOf('#', idx)
        if (start < 0) {
          carry = text.slice(Math.max(idx, text.length - 9)) // keep a partial-marker tail
          break
        }
        if (start + 10 > text.length) {
          carry = text.slice(start)
          break
        }
        const m = /^#(\d{8})#$/.exec(text.slice(start, start + 10))
        if (m) {
          const seq = parseInt(m[1], 10)
          if (seq !== expectSeq && badAt < 0) badAt = expectSeq
          expectSeq = seq + 1 // resync so one glitch doesn't cascade
          idx = start + 10
        } else {
          idx = start + 1
        }
      }
    },
    report() {
      const total = nChunks * CHUNK_SIZE
      const complete = bytes === total && expectSeq === nChunks
      check(`${label}: 总字节数一致`, bytes === total, `got=${bytes} want=${total}`)
      check(`${label}: 序号严格递增且无缺失`, badAt < 0 && complete, `first_bad_seq=${badAt} seq_seen=${expectSeq}/${nChunks}`)
      return complete && badAt < 0
    }
  }
}

/* ---------- load built engine bundle ---------- */
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-bp-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture: big chunked stream with drain-aware writes ---------- */
const bigHandler = (req, res) => {
  const u = new URL(req.url ?? '/', 'http://fixture')
  const nChunks = parseInt(u.searchParams.get('chunks') ?? '0', 10)
  res.writeHead(200, { 'content-type': 'application/octet-stream' }) // chunked
  let i = 0
  const writeNext = () => {
    if (res.destroyed) return
    if (i >= nChunks) {
      res.end()
      return
    }
    i++
    if (res.write(chunkPayload(i - 1, CHUNK_SIZE))) setImmediate(writeNext)
    else res.once('drain', writeNext) // honor backpressure: keep the origin bounded too
  }
  writeNext()
  res.on('error', () => res.destroy())
}
const httpServer = http.createServer(bigHandler)
const httpPort = await listenOnRandomPort(httpServer)
const serverCert = makeServerCert('secure.test.local')
const httpsServer = https.createServer({ key: serverCert.key, cert: serverCert.cert }, bigHandler)
const httpsPort = await listenOnRandomPort(httpsServer)

const baseRules = {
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
const bwRule = {
  id: 'bw1',
  enabled: true,
  host: '*',
  latencyMs: 0,
  bandwidthBytesPerSec: 8 * 1024 * 1024, // 8 MiB/s
  bandwidthJitterPercent: 0
}

/** Slow client GET through the proxy: pauses after `quota` bytes for `pauseMs`; feeds onData. */
function slowProxyGet(urlPath, onData, { quota = 64 * 1024, pauseMs = 200 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: `http://127.0.0.1:${httpPort}${urlPath}`, // absolute URI form for the proxy
      method: 'GET',
      headers: { Host: `127.0.0.1:${httpPort}` }
    })
    const t0 = Date.now()
    req.on('response', (res) => {
      let inQuota = 0
      res.on('data', (c) => {
        onData(c)
        inQuota += c.length
        if (inQuota >= quota) {
          inQuota = 0
          res.pause()
          setTimeout(() => res.resume(), pauseMs)
        }
      })
      res.on('end', () => resolve({ elapsed: Date.now() - t0 }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

/** Fast (control) client GET through the proxy, counting bytes only. */
function fastProxyGet(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: `http://127.0.0.1:${httpPort}${urlPath}`,
      method: 'GET',
      headers: { Host: `127.0.0.1:${httpPort}` }
    })
    const t0 = Date.now()
    let bytes = 0
    req.on('response', (res) => {
      res.on('data', (c) => (bytes += c.length))
      res.on('end', () => resolve({ elapsed: Date.now() - t0, bytes }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

/** CONNECT tunnel pass-through (no SSL proxying): TLS inside, slow read, feeds onData. */
function slowTunnelGet(urlPath, onData, { quota = 64 * 1024, pauseMs = 200 } = {}) {
  return new Promise((resolve, reject) => {
    const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, path: `127.0.0.1:${httpsPort}`, method: 'CONNECT' })
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        reject(new Error('CONNECT failed: ' + res.statusCode))
        return
      }
      const tlsSocket = tls.connect({ socket, servername: '127.0.0.1', rejectUnauthorized: false }, () => {
        const req = https.request(
          { host: '127.0.0.1', port: httpsPort, path: urlPath, method: 'GET', createConnection: () => tlsSocket, agent: false, rejectUnauthorized: false },
          (up) => {
            const t0 = Date.now()
            let inQuota = 0
            up.on('data', (c) => {
              onData(c)
              inQuota += c.length
              if (inQuota >= quota) {
                inQuota = 0
                up.pause()
                setTimeout(() => up.resume(), pauseMs)
              }
            })
            up.on('end', () => resolve({ elapsed: Date.now() - t0 }))
            up.on('error', reject)
          }
        )
        req.on('error', reject)
        req.end()
      })
      tlsSocket.on('error', reject)
    })
    connectReq.on('error', reject)
    connectReq.end()
  })
}

/* ---------- one slow-read case: validator + RSS bounds ---------- */
async function slowCase(label, doFetch, nChunks, rssBudgetMiB) {
  const v = makeValidator(label, nChunks)
  const rssBefore = process.memoryUsage().rss
  const sampler = startSampler(500)
  try {
    const r = await withTimeout(doFetch((c) => v.feed(c)), 600000, label)
    const rssAfter = sampler.stop()
    sampler.last = rssAfter
    const peakDelta = peakDeltaOf(sampler, rssBefore)
    check(`${label}: RSS 峰值增量 < ${rssBudgetMiB}MiB`, peakDelta < rssBudgetMiB * 1048576, `peakDelta=${fmtMiB(peakDelta)}MiB rssBefore=${fmtMiB(rssBefore)}MiB`)
    v.report()
    console.log(`${label} 耗时: ${(r.elapsed / 1000).toFixed(1)}s  RSS峰值增量: ${fmtMiB(peakDelta)}MiB`)
    return { elapsed: r.elapsed, peakDeltaMiB: peakDelta / 1048576 }
  } catch (e) {
    sampler.stop()
    check(label, false, e.message)
    return null
  }
}

async function main() {
  /* ---------- case A1: bandwidth rule OFF ---------- */
  sendToEngine({ type: 'rules', rules: { ...baseRules } })
  const a1 = await slowCase(
    '用例A1(限速关/慢读)',
    (onData) => slowProxyGet(`/bigstream?chunks=${A_CHUNKS}`, onData),
    A_CHUNKS,
    250
  )

  /* ---------- case A2: bandwidth rule ON (8 MiB/s) ---------- */
  sendToEngine({ type: 'rules', rules: { ...baseRules, latency: [bwRule] } })
  const a2 = await slowCase(
    '用例A2(限速8MiB/s/慢读)',
    (onData) => slowProxyGet(`/bigstream?chunks=${A_CHUNKS}`, onData),
    A_CHUNKS,
    250
  )
  if (a1 && a2) {
    console.log(`对照: 限速关 ${(a1.elapsed / 1000).toFixed(1)}s vs 限速开 ${(a2.elapsed / 1000).toFixed(1)}s (慢客户端主导时两者接近; 8MiB/s 理论下限 ${((A_CHUNKS * CHUNK_SIZE) / 8 / 1048576).toFixed(1)}s)`)
  }

  /* ---------- case B: CONNECT tunnel pass-through (no decryption) ---------- */
  sendToEngine({ type: 'rules', rules: { ...baseRules } })
  await slowCase(
    '用例B(CONNECT直通/慢读)',
    (onData) => slowTunnelGet(`/bigstream?chunks=${B_CHUNKS}`, onData),
    B_CHUNKS,
    250
  )

  /* ---------- case C: control — fast client, same body ---------- */
  try {
    sendToEngine({ type: 'rules', rules: { ...baseRules } })
    const rssBefore = process.memoryUsage().rss
    const r = await withTimeout(fastProxyGet(`/bigstream?chunks=${A_CHUNKS}`), 300000, '用例C(对照快速拉取)')
    const rssAfter = process.memoryUsage().rss
    const deltaMiB = (rssAfter - rssBefore) / 1048576
    check('用例C(对照): 完整收到', r.bytes === A_CHUNKS * CHUNK_SIZE, `got=${r.bytes}`)
    console.log(`用例C 对照值: ${(r.elapsed / 1000).toFixed(2)}s (${(A_CHUNKS * CHUNK_SIZE / 1048576 / (r.elapsed / 1000)).toFixed(0)}MiB/s)  RSS增量: ${fmtMiB(deltaMiB)}MiB`)
  } catch (e) {
    check('用例C(对照快速拉取)', false, e.message)
  }

  httpServer.close()
  httpsServer.close()
  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('perf_backpressure fatal:', err)
  process.exit(2)
})
