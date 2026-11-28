// E2E test: P0 script loop guard. A synchronous `while (true) {}` inside a
// script hook (and a timer-armed spin that runs outside any vm script
// execution, where the in-worker vm interrupt cannot reach) must never wedge
// the engine event loop: the scripting worker is killed + respawned, the
// request completes fail-open with the usual hook-timeout note, and later
// requests execute scripts correctly again.
// Usage: node Scripts/test_script_loop_guard.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow, waitFor, sleep } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* ---------- fake parentPort harness ---------- */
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

let detailSeq = 730000
/** Transaction notes for the first captured row with `rpath` (fresh detail). */
async function getNotes(rpath) {
  await waitForRow({ waitForMessage }, (r) => r.request.path === rpath)
  const rowsMsg = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
  const row = rowsMsg.find((r) => r.request.path === rpath)
  return await new Promise((resolve) => {
    const requestId = ++detailSeq
    waitForMessage((m) => m.type === 'detail' && m.requestId === requestId, 5000).then((msg) => resolve(msg.transaction?.notes ?? []))
    sendToEngine({ type: 'getDetail', id: row?.id ?? 'none', requestId })
  })
}

/* ---------- main ---------- */
async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-loop-guard-'))

  const engineLoaded = waitForMessage((m) => m.type === 'ready', 20000)
  require(path.join(projectRoot, 'out/main/engine.js'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  await engineLoaded

  /** GET via proxy (absolute-form target), resolves { status, body } */
  function proxyReq(url) {
    return new Promise((resolve, reject) => {
      const target = new URL(url)
      const req = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: target.href,
        method: 'GET',
        headers: { Host: target.host }
      })
      req.on('response', (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end()
    })
  }

  /* fixture: /fixed echoes the received headers (script-execution proof) */
  const fixture = createHttpServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/fixed') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ headers: req.headers }))
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('FIXTURE:' + req.url)
      }
    })
  })
  const fixturePort = await listenOnRandomPort(fixture)

  /* one script covering all three hang/recovery scenarios */
  const script = `async function onRequest(context, url, request) {
    if (url.indexOf('/hang') >= 0) {
      while (true) {}
    }
    if (url.indexOf('/arm-spin') >= 0) {
      setInterval(function () { while (true) {} }, 1);
    }
    if (url.indexOf('/fixed') >= 0) {
      request.headers['x-guard'] = 'alive';
    }
    return request;
  }`

  sendToEngine({
    type: 'rules',
    rules: {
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
      scripts: [{ id: 'loop-guard', name: 'loop-guard', enabled: true, code: script }],
      h2Enabled: false,
      h2cUpstream: false
    }
  })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  const base = `http://127.0.0.1:${fixturePort}`

  /* ---- scenario 1: direct `while (true) {}` in onRequest ---- */
  const tA = Date.now()
  let respA = null
  let errA = null
  const pendingA = proxyReq(`${base}/hang`).then((r) => (respA = r)).catch((e) => (errA = e))

  // While the worker thread spins inside the hook, the engine host loop must
  // stay responsive (pre-fix, this command could not be serviced at all).
  const statusMarker = engineMessages.length
  sendToEngine({ type: 'recording', on: true })
  try {
    await waitFor('engine status push while hook spins', () => engineMessages.slice(statusMarker).some((m) => m.type === 'status'), { timeout: 2500 })
    check('引擎宿主循环在钩子自旋期间仍响应', true)
  } catch (e) {
    check('引擎宿主循环在钩子自旋期间仍响应', false, e.message)
  }

  await pendingA
  const durA = Date.now() - tA
  check(
    '挂死钩子的请求在限定时间内 fail-open 完成',
    !!respA && respA.status === 200 && durA < 20000,
    `status=${respA?.status} dur=${durA}ms err=${errA?.message}`
  )
  try {
    const notesA = await getNotes('/hang')
    check(
      '钩子超时错误写入事务 notes(既有失败语义)',
      notesA.some((n) => typeof n === 'string' && n.includes('timed out after')),
      JSON.stringify(notesA).slice(0, 160)
    )
  } catch (e) {
    check('钩子超时错误写入事务 notes(既有失败语义)', false, e.message)
  }

  /* ---- scenario 2: timer-armed spin (outside vm script execution; only the
   * host kill+respawn backstop can recover) ---- */
  const respB1 = await proxyReq(`${base}/arm-spin`)
  check('布置自旋的请求本身正常完成', respB1.status === 200, `status=${respB1.status}`)
  // let the 1ms interval fire and pin the worker thread (not observable from
  // outside — the only sleep-based step in this suite)
  await sleep(200)

  const tB2 = Date.now()
  let respB2 = null
  let errB2 = null
  try {
    respB2 = await proxyReq(`${base}/fixed`)
  } catch (e) {
    errB2 = e
  }
  const durB2 = Date.now() - tB2
  check(
    'host 兜底 kill+respawn 后请求仍完成',
    !!respB2 && respB2.status === 200 && durB2 > 4000 && durB2 < 15000,
    `status=${respB2?.status} dur=${durB2}ms err=${errB2?.message}`
  )
  try {
    const killLog = await waitForMessage(
      (m) => m.type === 'scriptLog' && m.log?.script === 'script-worker' && m.log?.level === 'warn',
      15000
    )
    check('worker kill/respawn 记录到 scriptLog sink', typeof killLog.log?.text === 'string' && killLog.log.text.includes('unresponsive'), killLog.log?.text)
  } catch (e) {
    check('worker kill/respawn 记录到 scriptLog sink', false, e.message)
  }
  try {
    const notesB2 = await getNotes('/fixed')
    check(
      '兜底路径的失败信息与既有超时语义一致',
      notesB2.some((n) => typeof n === 'string' && n.includes('timed out after 5000ms')),
      JSON.stringify(notesB2).slice(0, 160)
    )
  } catch (e) {
    check('兜底路径的失败信息与既有超时语义一致', false, e.message)
  }

  /* ---- scenario 3: engine fully functional after the respawn ---- */
  const tB3 = Date.now()
  let respB3 = null
  let errB3 = null
  try {
    respB3 = await proxyReq(`${base}/fixed`)
  } catch (e) {
    errB3 = e
  }
  const durB3 = Date.now() - tB3
  let echoedHeaders = {}
  try {
    echoedHeaders = JSON.parse(respB3?.body ?? '{}').headers ?? {}
  } catch {
    /* ignore */
  }
  check(
    'respawn 后脚本仍正确执行(x-guard 注入)',
    respB3?.status === 200 && echoedHeaders['x-guard'] === 'alive',
    `status=${respB3?.status} x-guard=${echoedHeaders['x-guard']} err=${errB3?.message}`
  )
  check('respawn 后引擎吞吐恢复(快速完成)', durB3 < 5000, `dur=${durB3}ms err=${errB3?.message}`)

  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  fixture.close()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('E2E fatal:', err)
  process.exit(2)
})
