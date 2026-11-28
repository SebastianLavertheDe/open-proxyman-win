// P1 rules through the built proxy and its real scripting worker.
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitFor } from './test-helpers.mjs'
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()
await import(pathToFileURL(path.resolve('out/main/engine.js')).href)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-p1-engine-')), proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir }); sendToEngine({ type: 'start' }); await waitForProxyListening({ waitForMessage })
let originHits = 0, passed = 0, failed = 0
const origin = http.createServer((req, res) => { originHits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ host: req.headers.host, path: req.url })) })
const originPort = await listenOnRandomPort(origin)
const base = { sslProxying: [], sslProxyingWildcard: false, sslBypassHosts: [], bypassHosts: [], mapLocal: [], mapRemote: [], blockAllow: [], noCache: [], dnsOverride: [], reverseProxy: [], latency: [], externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' }, clientTLSIdentities: [], breakpoints: [], scripts: [], rewrite: [], redirect: [], abort: [], environments: [], h2Enabled: false, h2cUpstream: false, h2UpstreamEnabled: false }
const apply = rules => sendToEngine({ type: 'rules', rules: { ...base, ...rules } })
const check = (name, condition, extra) => { if (condition) { passed++; console.log('PASS ' + name) } else { failed++; console.error('FAIL ' + name, extra ?? '') } }
const get = (pathname, method = 'GET', body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: proxyPort, method, path: `http://127.0.0.1:${originPort}${pathname}`, headers: { Host: 'original.test', ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
    const chunks = []; res.on('data', bytes => chunks.push(bytes)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() })); res.on('error', reject)
  }); req.on('error', reject); req.setTimeout(5000, () => req.destroy(new Error('request timeout'))); req.end(body)
})
try {
  apply({ mapLocal: [{ id: 'local', enabled: true, url: '*', filePath: '', responseMessage: 'HTTP/1.1 202 Accepted\r\nContent-Type: text/plain\r\nX-Fixture: message\r\n\r\nlocal-response' }] })
  const local = await get('/local'); check('Map Local full HTTP response', local.status === 202 && local.body === 'local-response' && local.headers['x-fixture'] === 'message'); check('Map Local never reaches origin', originHits === 0)
  apply({ mapRemote: [{ id: 'remote', enabled: true, url: '*', targetUrl: '', target: { path: '/mapped', query: 'x=2' }, preserveHostHeader: true }] })
  const remote = JSON.parse((await get('/original?x=1')).body); check('Map Remote partial path/query', remote.path === '/mapped?x=2'); check('Map Remote preserves original Host', remote.host === 'original.test')
  apply({ mapRemote: [{ id: 'remote', enabled: true, url: '*', targetUrl: '', target: { path: '/mapped' } }] })
  check('Map Remote updates Host by default', JSON.parse((await get('/default')).body).host === `127.0.0.1:${originPort}`)
  const start = engineMessages.length, before = originHits
  apply({ blockAllow: [{ id: 'hide', enabled: true, kind: 'block', url: '*', action: 'hideOnly' }] })
  check('Hide only still forwards requests', (await get('/hidden-only')).status === 200 && originHits === before + 1)
  await new Promise(resolve => setTimeout(resolve, 100)); check('Hidden transaction never appears in row batches', !engineMessages.slice(start).filter(message => message.type === 'rows').flatMap(message => message.rows).some(row => row.request.path === '/hidden-only'))
  apply({ blockAllow: [{ id: 'hide', enabled: true, kind: 'block', url: '*', action: 'hide', statusCode: 451 }] })
  check('Block and hide refuses origin', (await get('/blocked-hidden')).status === 451 && originHits === before + 1)
  const script = { id: 'mock', name: 'P1 mock', enabled: true, url: '*', mockApi: true, runOnRequest: false, runOnResponse: false, code: 'function onRequest(c,u,r){r.body="wrong"} function onResponse(c,u,r,s){s.statusCode=201;s.headers["Content-Type"]="text/plain";s.body=r.body+"-mock"}' }
  apply({ scripts: [script] }); await new Promise(resolve => setTimeout(resolve, 120))
  const mock = await get('/mock', 'POST', 'input'); check('Mock API runs the response hook through the worker', mock.status === 201 && mock.body === 'input-mock', mock); check('Mock API does not reach origin', originHits === before + 1)
  apply({ scripts: [script], toolToggles: { scripting: false } }); await new Promise(resolve => setTimeout(resolve, 50)); check('Scripting master switch restores origin routing', (await get('/no-mock')).status === 200)
  const file = path.join(dataDir, 'binary.bin'); fs.writeFileSync(file, Buffer.from([0, 255, 12]))
  apply({ mapLocal: [{ id: 'local', enabled: true, url: '*', filePath: '', responseMessage: `HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n<FILE_URL="${file}">` }] })
  const bytes = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: proxyPort, path: `http://127.0.0.1:${originPort}/binary` }, res => { const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => resolve(Buffer.concat(chunks))) }).on('error', reject))
  check('FILE_URL keeps binary bytes', bytes.equals(Buffer.from([0, 255, 12])))
  apply({ breakpoints: [{ id: 'pause', enabled: true, url: '*', scope: 'request' }] })
  const requests = [get('/pause/a'), get('/pause/b')]
  await waitFor('two pending breakpoints', () => engineMessages.filter(message => message.type === 'breakpoint' && message.pending.url.includes('/pause/')).length === 2)
  const pending = engineMessages.filter(message => message.type === 'breakpoint' && message.pending.url.includes('/pause/')).map(message => message.pending)
  pending.forEach((entry, index) => sendToEngine({ type: 'breakpointResolve', pendingId: entry.id, action: 'refuse', statusCode: index ? 503 : 429 }))
  const refused = await Promise.all(requests); check('Pending breakpoints return the selected 429/503 statuses', refused[0].status === 429 && refused[1].status === 503)
} catch (error) { failed++; console.error(error) }
finally { sendToEngine({ type: 'rules', rules: base }); sendToEngine({ type: 'stop' }); origin.closeAllConnections(); origin.close() }
console.log(`汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed ? 1 : 0)
