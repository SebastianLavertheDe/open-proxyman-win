// E2E test: engine-side filter search (body / header.<name> / query.<name>
// clauses) — backs the advanced filter expression fields the UI parses.
// Usage: node Scripts/test_filter_search.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow } from './test-helpers.mjs'

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-search-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture ---------- */
const fixture = createHttpServer((req, res) => {
  if (req.url.startsWith('/api/1')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ msg: 'hello-token-xyz', ok: true }))
    return
  }
  if (req.url.startsWith('/api/2')) {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('plain')
    return
  }
  if (req.url.startsWith('/api/3')) {
    res.writeHead(200, { 'content-type': 'text/plain', 'x-custom': 'secret-value' })
    res.end('hdr')
    return
  }
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('fallback')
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

function proxyGet(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, path: `http://127.0.0.1:${fixturePort}${urlPath}`, method: 'GET', headers: { Host: `127.0.0.1:${fixturePort}` } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function rowsFor(pathPart) {
  const all = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
  return all.filter((r) => (r.request?.path ?? '').includes(pathPart))
}

let filterSearchSeq = 0
async function filterSearch(clauses) {
  const requestId = --filterSearchSeq // unique negative ids, independent of traffic rows
  sendToEngine({ type: 'filterSearch', clauses, requestId })
  const msg = await waitForMessage((m) => m.type === 'filterSearchResult' && m.requestId === requestId, 5000)
  return msg.results
}

/* ---------- traffic ---------- */
await proxyGet('/api/1')
await proxyGet('/api/2?session=abc123&x=1')
await proxyGet('/api/3')
// rows emission is throttled — wait until the last transaction row flushed
await waitForRow({ waitForMessage }, (r) => (r.request?.path ?? '').includes('/api/3'))

/* ---------- 1. body contains ---------- */
{
  const results = await filterSearch([{ field: 'body', op: 'contains', value: 'token-xyz' }])
  const ids = results[0]?.ids ?? []
  const want = rowsFor('/api/1').map((r) => r.id)
  check('body contains 命中 /api/1', ids.length >= 1 && ids.every((id) => want.includes(id)), `ids=${JSON.stringify(ids)} want=${JSON.stringify(want)}`)
}

/* ---------- 2. body negative ---------- */
{
  const results = await filterSearch([{ field: 'body', op: 'contains', value: 'no-such-string-qq' }])
  check('body contains 无命中', (results[0]?.ids ?? []).length === 0, `ids=${JSON.stringify(results[0]?.ids)}`)
}

/* ---------- 3. query.<name> = ---------- */
{
  const results = await filterSearch([{ field: 'query.session', op: '=', value: 'abc123' }])
  const ids = results[0]?.ids ?? []
  const want = rowsFor('/api/2').map((r) => r.id)
  check('query.session=abc123 命中 /api/2', ids.length >= 1 && ids.every((id) => want.includes(id)), `ids=${JSON.stringify(ids)} want=${JSON.stringify(want)}`)
}

/* ---------- 4. header.<name> contains (response header) ---------- */
{
  const results = await filterSearch([{ field: 'header.x-custom', op: 'contains', value: 'secret' }])
  const ids = results[0]?.ids ?? []
  const want = rowsFor('/api/3').map((r) => r.id)
  check('header.x-custom contains secret 命中 /api/3', ids.length >= 1 && ids.every((id) => want.includes(id)), `ids=${JSON.stringify(ids)} want=${JSON.stringify(want)}`)
}

/* ---------- 5. request header ---------- */
{
  const results = await filterSearch([{ field: 'header.host', op: '=', value: `127.0.0.1:${fixturePort}` }])
  const ids = results[0]?.ids ?? []
  check('header.host= 全部命中(3 条)', ids.length >= 3, `ids=${ids.length}`)
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
