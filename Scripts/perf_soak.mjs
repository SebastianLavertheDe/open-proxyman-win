// Performance soak (anti-regression canary, NOT a strict benchmark):
// memory-leak / long-run check for the engine capture path.
//   - Pours N transactions through the in-process engine harness in a 3-way
//     mix: small JSON (1 KiB) / medium body (100 KiB) / chunked streaming.
//   - Samples process.memoryUsage() (rss/heapUsed) at 5 checkpoints; when the
//     script runs with --expose-gc a full GC runs before every sample (the
//     banner reports whether GC was available).
//   - PASS: for the LATER half of checkpoints, adjacent RSS growth stays under
//     the wider of (<30%) or (<150 MiB absolute) — deliberately loose to avoid
//     flaky failures on GC noise.
//   - Also pins 100 rows, pours past the 20k store capacity to force at least
//     one eviction round, then asserts none of the pinned rows was removed.
// Usage:
//   node --expose-gc Scripts/perf_soak.mjs           # full (N=8000)
//   node Scripts/perf_soak.mjs --quick               # N=1500
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitFor } from './test-helpers.mjs'

const args = process.argv.slice(2)
const QUICK = args.includes('--quick')
const N = QUICK ? 1500 : 8000
const PIN_COUNT = 100
const EVICT_TARGET = 20100 // > MAX_TRANSACTIONS(20000) so eviction fires

const gcAvailable = typeof global.gc === 'function'
console.log(`perf_soak: mode=${QUICK ? 'quick' : 'full'} transactions=${N} gcAvailable=${gcAvailable}${gcAvailable ? '' : ' (hint: run with node --expose-gc for tighter samples)'}`)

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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-soak-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture: small JSON / 100KiB / chunked stream ---------- */
const SMALL = JSON.stringify({ ok: true, items: Array.from({ length: 12 }, (_, i) => ({ id: i, name: `item-${i}`, tags: ['a', 'b'] })) })
const MEDIUM = 'M'.repeat(100 * 1024)
const fixture = http.createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://fixture')
  if (u.pathname === '/small') {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(SMALL)
    })
  } else if (u.pathname === '/medium') {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(MEDIUM.length) })
      res.end(MEDIUM)
    })
  } else if (u.pathname === '/stream') {
    req.resume()
    const nChunks = parseInt(u.searchParams.get('chunks') ?? '10', 10)
    const size = parseInt(u.searchParams.get('size') ?? '4096', 10)
    res.writeHead(200, { 'content-type': 'application/octet-stream' }) // chunked
    let i = 0
    const writeNext = () => {
      if (res.destroyed) return
      if (i >= nChunks) {
        res.end()
        return
      }
      res.write(Buffer.alloc(size, i & 0x7f))
      i++
      setImmediate(writeNext)
    }
    writeNext()
  } else {
    req.resume()
    req.on('end', () => {
      res.writeHead(404)
      res.end('nope')
    })
  }
})
const fixturePort = await listenOnRandomPort(fixture)

/* ---------- proxy request helpers (keep-alive pool) ---------- */
const agent = new http.Agent({ keepAlive: true, maxSockets: 12 })
function proxyGet(urlPath, kind) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: `http://127.0.0.1:${fixturePort}${urlPath}`,
        method: 'GET',
        agent,
        headers: { Host: `127.0.0.1:${fixturePort}` }
      },
      (res) => {
        let bytes = 0
        res.on('data', (c) => (bytes += c.length))
        res.on('end', () => resolve({ status: res.statusCode, bytes }))
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end()
    void kind
  })
}

/* Worker pool: run `jobs` (generator of promise factories) with fixed concurrency. */
async function pump(jobCount, concurrency, makeJob) {
  let next = 0
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const i = next++
      if (i >= jobCount) return
      await makeJob(i)
    }
  })
  await Promise.all(workers)
}

function allRows() {
  return engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
}
function removedIds() {
  return engineMessages.filter((m) => m.type === 'removed').flatMap((m) => m.ids)
}

/* ---------- Phase 1: pin 100 early rows (survival checked after eviction) ---------- */
const pinnedIds = []
{
  await pump(PIN_COUNT, 12, () => proxyGet('/small?phase=pin'))
  await waitFor('100 pin-phase rows captured', () => allRows().filter((r) => (r.request?.path ?? '').includes('phase=pin')).length >= PIN_COUNT)
  const pinRows = allRows().filter((r) => (r.request?.path ?? '').includes('phase=pin'))
  for (const r of pinRows.slice(0, PIN_COUNT)) {
    sendToEngine({ type: 'setPinned', id: r.id, pinned: true })
    pinnedIds.push(r.id)
  }
  console.log(`pinned ${pinnedIds.length} rows (ids collected from captured rows)`)
}

/* ---------- Phase 2: pour the mixed load with 5 memory checkpoints ---------- */
const MIX = [
  { kind: 'small', path: '/small?phase=load', weight: 0.5 },
  { kind: 'medium', path: '/medium?phase=load', weight: 0.3 },
  { kind: 'stream', path: '/stream?phase=load&chunks=10&size=4096', weight: 0.2 }
]
function jobPath(i) {
  const slot = i % 100
  if (slot < MIX[0].weight * 100) return MIX[0].path
  if (slot < (MIX[0].weight + MIX[1].weight) * 100) return MIX[1].path
  return MIX[2].path
}

const CHECKPOINTS = 5
const perSegment = Math.floor(N / CHECKPOINTS)
const samples = []
for (let cp = 0; cp < CHECKPOINTS; cp++) {
  const count = cp === CHECKPOINTS - 1 ? N - perSegment * (CHECKPOINTS - 1) : perSegment
  await pump(count, 12, (k) => proxyGet(jobPath(k)))
  // let the last capture flush + streaming finish settle before sampling
  await new Promise((r) => setTimeout(r, 250))
  if (gcAvailable) global.gc()
  const mem = process.memoryUsage()
  samples.push({ cp: cp + 1, rows: allRows().length, rss: mem.rss, heapUsed: mem.heapUsed })
  console.log(`checkpoint ${cp + 1}/${CHECKPOINTS}: rows=${samples[cp].rows} rss=${(mem.rss / 1048576).toFixed(1)}MiB heapUsed=${(mem.heapUsed / 1048576).toFixed(1)}MiB`)
}

/* ---------- checkpoint table ---------- */
console.log('\n=== 内存检查点 ===')
console.log('cp    rows     rss(MiB)  heapUsed(MiB)')
for (const s of samples) {
  console.log(`${String(s.cp).padEnd(6)}${String(s.rows).padEnd(9)}${(s.rss / 1048576).toFixed(1).padEnd(10)}${(s.heapUsed / 1048576).toFixed(1)}`)
}

/* PASS criterion (deliberately loose): for adjacent checkpoints in the LATER
 * half (cp3->cp4, cp4->cp5), growth is OK when it stays under the WIDER of
 * (<30% relative) or (<150 MiB absolute). */
{
  const late = samples.slice(Math.floor(CHECKPOINTS / 2))
  let worst = { from: 0, to: 0, relPct: 0, absMiB: 0 }
  let okLate = true
  for (let i = 1; i < late.length; i++) {
    const prev = late[i - 1]
    const cur = late[i]
    const abs = cur.rss - prev.rss
    const rel = prev.rss > 0 ? abs / prev.rss : 0
    if (rel > worst.relPct) worst = { from: prev.cp, to: cur.cp, relPct: rel, absMiB: abs / 1048576 }
    if (!(rel < 0.3 || abs < 150 * 1048576)) okLate = false
  }
  check(
    '后半程相邻检查点 RSS 增长受控(<30% 或 <150MiB,取宽者)',
    okLate,
    `worst cp${worst.from}->cp${worst.to}: +${(worst.relPct * 100).toFixed(1)}% (+${worst.absMiB.toFixed(1)}MiB)`
  )
}

/* ---------- Phase 3: force eviction past store capacity, pinned rows survive ---------- */
try {
  const totalBefore = allRows().length
  const uniqueSeen = new Set(allRows().map((r) => r.id)).size
  const need = Math.max(0, EVICT_TARGET - uniqueSeen)
  if (need > 0) {
    console.log(`pouring ${need} extra small transactions to pass the 20000 store capacity (eviction)`)
    await pump(need, 16, () => proxyGet('/small?phase=evict'))
    await waitFor('store to exceed capacity (removed events seen)', () => removedIds().length > 0)
  }
  const removed = new Set(removedIds())
  const lost = pinnedIds.filter((id) => removed.has(id))
  check(`pin 存活: ${pinnedIds.length} 个 pinned 行不因淘汰丢失`, lost.length === 0, `lost=${lost.length}`)
  // and the rows are still being served with pinned:true after the churn
  const stillPinnedRows = new Map()
  for (const r of allRows()) stillPinnedRows.set(r.id, r)
  const pinnedVisible = pinnedIds.filter((id) => stillPinnedRows.get(id)?.pinned === true).length
  check(`pin 可见: pinned 行在淘汰后仍以 pinned=true 出现在 rows 推送中`, pinnedVisible === pinnedIds.length, `visible=${pinnedVisible}/${pinnedIds.length}`)
  console.log(`eviction stats: total rows seen=${allRows().length}, unique=${new Set(allRows().map((r) => r.id)).size}, removed_events=${removed.size}, extra_before=${totalBefore}`)
} catch (e) {
  check('pin 存活/淘汰阶段', false, e.message)
}

fixture.close()
agent.destroy()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
