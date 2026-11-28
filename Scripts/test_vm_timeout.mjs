// Test: scripting hooks are hard-killable. A sync `while(true){}` inside
// onRequest/onResponse used to pin the single-threaded engine process forever
// (the vm timeout only guarded top-level compile); hook calls now run through
// a precompiled vm invoker carrying a hard {timeout} — the loop is interrupted
// and the flow fails open (original bytes forwarded, error recorded). Async
// hangs (`await new Promise(()=>{})`) still fall through to withTimeout.
// Bundles src/engine/scripting.ts directly with esbuild (no out/ dependency);
// exercises the ScriptRunnerCore execution core in-process (the engine itself
// runs this core inside the scripting-worker thread — see scripting-host.ts).
// Usage: node Scripts/test_vm_timeout.mjs
import { buildSync } from 'esbuild'
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { listenOnRandomPort } from './test-helpers.mjs'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-vmtimeout-'))
const outfile = path.join(tmp, 'scripting.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/engine/scripting.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node'
})
const { ScriptRunnerCore: ScriptRunner } = await import('file:///' + outfile.replace(/\\/g, '/'))

let passed = 0
let failed = 0
const check = (name, ok, extra = '') => {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}

const HOOK_MS = 700 // per-hook budget, shortened via setHookTimeoutMs (configurable)
const BUDGET = HOOK_MS + 1500 // hang watchdog: hook timeout + margin

/** Reject when `p` is not settled within `ms`; the watchdog is cleared as soon
 *  as `p` settles (a wedged sync loop cannot fire it — the suite-level runner
 *  watchdog contains that; this guards against async hangs in this suite). */
function expectWithin(p, ms, label) {
  let timer
  const watchdog = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 未在预算 ${ms}ms 内返回`)), ms)
  })
  return Promise.race([p, watchdog]).finally(() => clearTimeout(timer))
}

/* ---------- fixture upstream: echoes url + body ---------- */
const upstreamHits = []
const fixture = createHttpServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    upstreamHits.push({ url: req.url, body, mark: req.headers['x-mark'] })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('UPSTREAM:' + req.url + (body ? ':' + body : ''))
  })
})
const fixturePort = await listenOnRandomPort(fixture)

/* ---------- minimal proxy seam mirroring http-relay's scripting fail-open:
   the hook output (headers/body) is applied verbatim and the flow continues
   even when a hook died (original bytes preserved, error recorded) ---------- */
async function proxyOnce(runner, urlPath, { method = 'GET', body = '' } = {}) {
  const url = `http://127.0.0.1:${fixturePort}${urlPath}`
  const headers = [
    { name: 'Host', value: `127.0.0.1:${fixturePort}` },
    { name: 'Content-Type', value: 'text/plain' }
  ]
  const reqOut = await runner.runBeforeRequest({ method, url, headers, body: Buffer.from(body, 'utf8') })
  const fwdHeaders = Object.fromEntries(reqOut.headers.map((h) => [h.name, h.value]))
  const upstream = await new Promise((resolve, reject) => {
    const r = http.request(url, { method: reqOut.method ?? method, headers: fwdHeaders }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, statusMessage: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    r.on('error', reject)
    if (reqOut.body.length > 0) r.write(reqOut.body)
    r.end()
  })
  const resHeaders = Object.entries(upstream.headers)
    .filter(([, v]) => typeof v === 'string')
    .map(([name, value]) => ({ name, value: String(value) }))
  const resOut = await runner.runBeforeResponse({
    method,
    url,
    headers: resHeaders,
    body: Buffer.from(upstream.body, 'utf8'),
    status: upstream.status,
    statusMessage: upstream.statusMessage ?? ''
  })
  return { reqOut, resOut, upstream }
}

function runnerWith(name, code) {
  const runner = new ScriptRunner()
  runner.setHookTimeoutMs(HOOK_MS)
  runner.setScripts([{ id: name, enabled: true, name, code }])
  const errs = runner.getCompileErrors()
  check(`脚本编译 ${name}`, errs.length === 0, errs.join('; '))
  return runner
}

/** One scenario = one runner + one fresh script; a thrown error (e.g. the
 *  hang watchdog) is reported as a failed scenario, never a crashed suite. */
async function scenario(name, fn) {
  try {
    await fn()
  } catch (err) {
    failed++
    console.log(`FAIL  场景 ${name} 异常: ${(err && err.message) || err}`)
  }
}

const timedOut700 = (errors) => errors.length === 1 && /timed out after 700ms/.test(errors[0])

await scenario('A onRequest 同步死循环', async () => {
  const runner = runnerWith('loop-req', 'function onRequest(context, url, request) { while (true) {} }')
  const t0 = Date.now()
  const first = await expectWithin(proxyOnce(runner, '/a1'), BUDGET, 'A 第一笔请求')
  const elapsed = Date.now() - t0
  check('A 请求在预算内返回（vm 打断）', elapsed < BUDGET, `elapsed=${elapsed}ms`)
  check('A 打断耗时≈钩子超时（非瞬间跳过）', elapsed >= HOOK_MS - 120, `elapsed=${elapsed}ms`)
  check('A fail-open 放行原响应', String(first.resOut.body) === 'UPSTREAM:/a1', String(first.resOut.body))
  check('A 原请求字节转发上游', first.upstream.body === 'UPSTREAM:/a1', first.upstream.body)
  check('A 事务记录 hook 错误', timedOut700(first.reqOut.errors), JSON.stringify(first.reqOut.errors))
  const second = await expectWithin(proxyOnce(runner, '/a2'), BUDGET, 'A 第二笔请求')
  check('A 第二笔请求仍正常服务', String(second.resOut.body) === 'UPSTREAM:/a2', String(second.resOut.body))
})

await scenario('B onResponse 同步死循环', async () => {
  const runner = runnerWith('loop-resp', 'function onResponse(context, url, request, response) { while (true) {} }')
  const t0 = Date.now()
  const first = await expectWithin(proxyOnce(runner, '/b1'), BUDGET, 'B 第一笔请求')
  const elapsed = Date.now() - t0
  check('B 响应阶段在预算内返回（vm 打断）', elapsed < BUDGET, `elapsed=${elapsed}ms`)
  check('B fail-open 放行原响应 body', String(first.resOut.body) === 'UPSTREAM:/b1', String(first.resOut.body))
  check('B 原状态码透传', first.resOut.status === 200 && first.upstream.status === 200, `status=${first.resOut.status}`)
  check('B 事务记录 hook 错误', timedOut700(first.resOut.errors), JSON.stringify(first.resOut.errors))
  const second = await expectWithin(proxyOnce(runner, '/b2'), BUDGET, 'B 第二笔请求')
  check('B 第二笔请求仍正常服务', String(second.resOut.body) === 'UPSTREAM:/b2', String(second.resOut.body))
})

await scenario('C 异步卡死（withTimeout 兜底）', async () => {
  const runner = runnerWith('hang-req', 'async function onRequest(context, url, request) { await new Promise(() => {}) }')
  const t0 = Date.now()
  const first = await expectWithin(proxyOnce(runner, '/c1'), BUDGET, 'C 第一笔请求')
  const elapsed = Date.now() - t0
  check('C await 卡死在预算内被放弃', elapsed < BUDGET && elapsed >= HOOK_MS - 120, `elapsed=${elapsed}ms`)
  check('C fail-open 放行原请求/响应', first.upstream.body === 'UPSTREAM:/c1' && String(first.resOut.body) === 'UPSTREAM:/c1', String(first.resOut.body))
  check('C 事务记录 hook 错误', timedOut700(first.reqOut.errors), JSON.stringify(first.reqOut.errors))
  const second = await expectWithin(proxyOnce(runner, '/c2'), BUDGET, 'C 第二笔请求')
  check('C 第二笔请求仍正常服务', String(second.resOut.body) === 'UPSTREAM:/c2', String(second.resOut.body))
})

await scenario('D 正常钩子改写不受影响', async () => {
  const runner = runnerWith(
    'rewrite',
    `async function onRequest(context, url, request) {
  request.setHeader('x-mark', 'scripted');
  request.body = 'PATCHED-BY-SCRIPT';
}
function onResponse(context, url, request, response) {
  response.body = response.body.replace('UPSTREAM:', 'SCRIPTED:');
  response.setHeader('x-scripted', 'yes');
}`
  )
  const out = await expectWithin(proxyOnce(runner, '/d1', { method: 'POST', body: 'orig-body' }), BUDGET, 'D 正常改写请求')
  check('D 上游收到改写 body', upstreamHits.find((h) => h.url === '/d1')?.body === 'PATCHED-BY-SCRIPT', JSON.stringify(upstreamHits.find((h) => h.url === '/d1')))
  check('D 上游收到 x-mark 头', upstreamHits.find((h) => h.url === '/d1')?.mark === 'scripted')
  check('D 响应 body 改写生效', String(out.resOut.body) === 'SCRIPTED:/d1:PATCHED-BY-SCRIPT', String(out.resOut.body))
  check('D 响应头改写生效', out.resOut.headers.some((h) => h.name === 'x-scripted' && h.value === 'yes'), JSON.stringify(out.resOut.headers))
  check('D 无 hook 错误', out.reqOut.errors.length === 0 && out.resOut.errors.length === 0, JSON.stringify([out.reqOut.errors, out.resOut.errors]))

  const native = runnerWith('native', 'function onBeforeRequest(context) { context.request.body = "NATIVE-SET"; context.setHeader("x-native", "1") }')
  const out2 = await expectWithin(proxyOnce(native, '/d2', { method: 'POST', body: 'orig' }), BUDGET, 'D 原生钩子请求')
  check('D 原生 onBeforeRequest 改写 body 生效', upstreamHits.find((h) => h.url === '/d2')?.body === 'NATIVE-SET', JSON.stringify(upstreamHits.find((h) => h.url === '/d2')))
  check('D 原生钩子无错误', out2.reqOut.errors.length === 0, JSON.stringify(out2.reqOut.errors))
})

fixture.close(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  process.exit(failed > 0 ? 1 : 0)
})
