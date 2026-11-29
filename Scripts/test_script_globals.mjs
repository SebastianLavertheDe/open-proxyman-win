// E2E test: scripting sandbox globals — @libs/@addons require shortcuts,
// sharedState, ctx.request.queries, async hooks (sleep), Buffer/atob.
// Usage: node Scripts/test_script_globals.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening } from './test-helpers.mjs'

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-script-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture echoes request headers + body ---------- */
const fixture = createHttpServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }))
  })
})
const fixturePort = await listenOnRandomPort(fixture)

/* ---------- script using the new sandbox capabilities ---------- */
sendToEngine({
  type: 'rules',
  rules: {
    sslProxying: [],
    sslProxyingWildcard: false,
    sslBypassHosts: [],
    bypassHosts: [],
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
    scriptExecutionMode: 'all',
    scripts: [
      {
        id: 's1',
        enabled: true,
        name: 'globals-test',
        code: `const { encode } = require('@libs/base64.js');
const { md5 } = require('@libs/hashes.js');

async function onBeforeRequest(context) {
  await sleep(10);
  const q = context.request.queries;
  sharedState.hits = (sharedState.hits ?? 0) + 1;
  context.setHeader('x-lib-b64', encode('ping'));
  context.setHeader('x-lib-md5', md5('abc'));
  context.setHeader('x-q-flag', String(q.flag ?? 'missing'));
  context.setHeader('x-shared-hits', String(sharedState.hits));
  context.setHeader('x-atob', typeof atob === 'function' ? 'yes' : 'no');
  const parsed = context.request.json();
  if (parsed && typeof parsed === 'object') {
    parsed.viaScript = true;
    context.request.body = JSON.stringify(parsed);
    context.setHeader('x-json-ok', 'yes');
  } else {
    context.setHeader('x-json-ok', parsed === undefined ? 'undefined' : 'unexpected');
  }
}`
      },
      {
        id: 's2',
        enabled: true,
        name: 'proxyman-alias',
        code: `// Proxyman-style hook signature (mutate the request object directly)
function onRequest(context, url, request) {
  request.headers['x-pm-alias'] = 'works';
  context.log('alias hook fired: ' + url);
}`
      }
    ],
    rewrite: [],
    redirect: [],
    abort: [],
    h2Enabled: false,
    h2cUpstream: false
  }
})
// rules applied synchronously through the fake parentPort — no settle wait needed

/* ---------- traffic (POST with a JSON body) ---------- */
const BODY = JSON.stringify({ count: 1, note: 'orig' })
const resp = await new Promise((resolve, reject) => {
  const req = http.request(
    {
      host: '127.0.0.1',
      port: proxyPort,
      path: `http://127.0.0.1:${fixturePort}/target?flag=on`,
      method: 'POST',
      headers: { Host: `127.0.0.1:${fixturePort}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(BODY) }
    },
    (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())))
    }
  )
  req.on('error', reject)
  req.write(BODY)
  req.end()
})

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
const hdr = resp.headers ?? {}
const expectB64 = Buffer.from('ping').toString('base64')
check('@libs/base64 require + setHeader', hdr['x-lib-b64'] === expectB64, `got=${hdr['x-lib-b64']} want=${expectB64}`)
check('@libs/hashes md5', hdr['x-lib-md5'] === '900150983cd24fb0d6963f7d28e17f72', `got=${hdr['x-lib-md5']}`)
check('ctx.request.queries', hdr['x-q-flag'] === 'on', `got=${hdr['x-q-flag']}`)
check('sharedState persists', hdr['x-shared-hits'] === '1', `got=${hdr['x-shared-hits']}`)
check('atob global', hdr['x-atob'] === 'yes', `got=${hdr['x-atob']}`)
check('async hook ran (sleep)', hdr['x-lib-b64'] !== undefined, 'headers missing')
check('Proxyman onRequest 别名生效', hdr['x-pm-alias'] === 'works', `got=${hdr['x-pm-alias']}`)
check('ctx.request.json() 解析成功', hdr['x-json-ok'] === 'yes', `got=${hdr['x-json-ok']}`)
let jsonPatched = false
try {
  jsonPatched = JSON.parse(resp.body ?? '{}').viaScript === true
} catch {
  /* body not json */
}
check('json() 读改写回 body 上游收到', jsonPatched, `body=${(resp.body ?? '').slice(0, 80)}`)

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
