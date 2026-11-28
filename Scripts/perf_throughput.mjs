// Performance throughput/latency baseline (informational, anti-regression
// canary — NOT a strict benchmark):
//   stage a: 2000 small JSON requests at concurrency 20 through the proxy;
//   stage b: the same load direct to the origin (no proxy) as the baseline;
//   stage c: 200 x 1 MiB bodies at concurrency 8 through the proxy.
// Reports per-stage req/s, mean/p50/p90/p99 latency and the proxy overhead
// percentage relative to the direct baseline. Exits 0 when no transfer error
// occurred. An optional `--threshold-min-rps <n>` gates stage-a throughput
// (no threshold by default — keeps the canary flake-free).
// Usage:
//   node Scripts/perf_throughput.mjs [--threshold-min-rps 500]
//   node Scripts/perf_throughput.mjs --quick      # 400/40 requests
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening } from './test-helpers.mjs'

const args = process.argv.slice(2)
const QUICK = args.includes('--quick')
const thrIdx = args.indexOf('--threshold-min-rps')
const THRESHOLD_MIN_RPS = thrIdx >= 0 && args[thrIdx + 1] ? Number(args[thrIdx + 1]) : null

const A_COUNT = QUICK ? 400 : 2000
const A_CONCURRENCY = 20
const C_COUNT = QUICK ? 40 : 200
const C_CONCURRENCY = 8
const C_BODY_BYTES = 1024 * 1024

console.log(
  `perf_throughput: mode=${QUICK ? 'quick' : 'full'} ` +
    `a=${A_COUNT}x small JSON @ concurrency ${A_CONCURRENCY}, b=direct baseline, c=${C_COUNT}x 1MiB @ concurrency ${C_CONCURRENCY}` +
    (THRESHOLD_MIN_RPS !== null ? `, threshold: stage-a >= ${THRESHOLD_MIN_RPS} req/s` : ', no threshold')
)

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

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

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-thr-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture ---------- */
const SMALL = JSON.stringify({ ok: true, id: 0, payload: 'x'.repeat(900) })
const BLOB = Buffer.alloc(C_BODY_BYTES, 0x42)
const fixture = http.createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://fixture')
  if (u.pathname === '/small') {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(SMALL)
    })
  } else if (u.pathname === '/blob') {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(BLOB.length) })
      res.end(BLOB)
    })
  } else {
    req.resume()
    req.on('end', () => {
      res.writeHead(404)
      res.end('nope')
    })
  }
})
const fixturePort = await listenOnRandomPort(fixture)

/* ---------- one request; resolves { ok, ms, bytes } ---------- */
function one(targetPort, urlPath, agent) {
  return new Promise((resolve) => {
    const t0 = performance.now()
    const req = http.request(
      { host: '127.0.0.1', port: targetPort, path: urlPath, method: 'GET', agent },
      (res) => {
        let bytes = 0
        res.on('data', (c) => (bytes += c.length))
        res.on('end', () => resolve({ ok: res.statusCode === 200, ms: performance.now() - t0, bytes }))
        res.on('error', () => resolve({ ok: false, ms: performance.now() - t0, bytes }))
      }
    )
    req.on('error', () => resolve({ ok: false, ms: performance.now() - t0, bytes: 0 }))
    req.end()
  })
}

/** Fixed-concurrency load run; returns per-request results. */
async function runLoad(targetPort, urlPath, count, concurrency, agent) {
  const results = new Array(count)
  let next = 0
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const i = next++
      if (i >= count) return
      results[i] = await one(targetPort, urlPath, agent)
    }
  })
  await Promise.all(workers)
  return results
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function report(label, results, wallMs, directRps = null) {
  const ok = results.filter((r) => r.ok)
  const errs = results.length - ok.length
  const lat = ok.map((r) => r.ms).sort((a, b) => a - b)
  const mean = lat.reduce((a, b) => a + b, 0) / (lat.length || 1)
  const rps = results.length / (wallMs / 1000)
  const overhead = directRps !== null && directRps > 0 ? ((rps - directRps) / directRps) * 100 : null
  console.log(
    `${label}: req=${results.length} err=${errs} req/s=${rps.toFixed(0)} ` +
      `mean=${mean.toFixed(1)}ms p50=${percentile(lat, 50).toFixed(1)}ms p90=${percentile(lat, 90).toFixed(1)}ms p99=${percentile(lat, 99).toFixed(1)}ms` +
      (overhead !== null ? ` (vs direct: ${overhead >= 0 ? '+' : ''}${overhead.toFixed(1)}%)` : '')
  )
  return { rps, errs, mean, p50: percentile(lat, 50), p90: percentile(lat, 90), p99: percentile(lat, 99) }
}

async function main() {
  const proxyAgent = new http.Agent({ keepAlive: true, maxSockets: A_CONCURRENCY })
  const directAgent = new http.Agent({ keepAlive: true, maxSockets: A_CONCURRENCY })

  /* stage a: small JSON through the proxy */
  let t0 = performance.now()
  const a = await runLoad(proxyPort, `http://127.0.0.1:${fixturePort}/small`, A_COUNT, A_CONCURRENCY, proxyAgent)
  const aWall = performance.now() - t0
  const aStats = report('阶段a 小JSON经代理', a, aWall)
  check('阶段a: 无传输错误', aStats.errs === 0, `errs=${aStats.errs}`)

  /* stage b: same load direct to the origin */
  t0 = performance.now()
  const b = await runLoad(fixturePort, '/small', A_COUNT, A_CONCURRENCY, directAgent)
  const bWall = performance.now() - t0
  const bStats = report('阶段b 小JSON直连origin', b, bWall)
  check('阶段b: 无传输错误', bStats.errs === 0, `errs=${bStats.errs}`)
  const overheadPct = bStats.rps > 0 ? ((aStats.rps - bStats.rps) / bStats.rps) * 100 : 0
  console.log(`代理开销(吞吐比直连): ${overheadPct >= 0 ? '+' : ''}${overheadPct.toFixed(1)}%`)

  /* stage c: 1MiB bodies through the proxy */
  t0 = performance.now()
  const c = await runLoad(proxyPort, `http://127.0.0.1:${fixturePort}/blob`, C_COUNT, C_CONCURRENCY, proxyAgent)
  const cWall = performance.now() - t0
  const cBytes = c.reduce((s, r) => s + r.bytes, 0)
  const cStats = report('阶段c 1MiB体经代理', c, cWall)
  check('阶段c: 无传输错误', cStats.errs === 0, `errs=${cStats.errs}`)
  check('阶段c: 字节总量完整', cBytes === C_COUNT * C_BODY_BYTES, `got=${cBytes} want=${C_COUNT * C_BODY_BYTES}`)
  console.log(`阶段c 有效吞吐: ${(cBytes / 1048576 / (cWall / 1000)).toFixed(0)}MiB/s`)

  if (THRESHOLD_MIN_RPS !== null) {
    check(`阶段a 吞吐门限 >= ${THRESHOLD_MIN_RPS} req/s`, aStats.rps >= THRESHOLD_MIN_RPS, `got=${aStats.rps.toFixed(0)} req/s`)
  } else {
    console.log('未设吞吐门限(--threshold-min-rps 未传),信息性输出,不判 FAIL。')
  }

  proxyAgent.destroy()
  directAgent.destroy()
  fixture.close()
  void engineMessages
  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('perf_throughput fatal:', err)
  process.exit(2)
})
