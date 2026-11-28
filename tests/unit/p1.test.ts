import { afterEach, describe, expect, it, vi } from 'vitest'
import * as http from 'node:http'
import * as http2 from 'node:http2'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { X509Certificate } from 'node:crypto'
import * as forge from 'node-forge'
import type { AddressInfo } from 'node:net'
import type { Rules, TrafficRow } from '../../src/shared/protocol'
import { RulesEngine } from '../../src/engine/rules'
import { BreakpointManager } from '../../src/engine/breakpoint'
import { CaptureStore } from '../../src/engine/capture'
import { HttpRelay } from '../../src/engine/http-relay'
import type { RelayEnv } from '../../src/engine/http-relay'
import { createH2ServerForConnection } from '../../src/engine/http2'
import { TimedResolver } from '../../src/engine/dns'
import { ScriptRunnerCore } from '../../src/engine/scripting'
import { closeUpstreamConnections } from '../../src/engine/connection-pool'
import { configurePacResolver, parsePacResult } from '../../src/engine/pac-resolver'
import { buildUpstreamHeaderObject, resolveExternalProxyFor } from '../../src/engine/upstream'
import { parseHttpResponse, mapLocalResponse } from '../../src/engine/map-local'
import { mapRemoteDestination } from '../../src/shared/mapping'
import { filterExpression } from '../../src/shared/filter-rules'
import { compileFilter, evalFilter } from '../../src/renderer/src/utils/filter'
import { sortTraffic } from '../../src/renderer/src/utils/tableState'
import { CertificateAuthority } from '../../src/engine/certs'
import { importClientIdentity } from '../../src/main/client-identity'
import { encodeProxymanLogV2, proxymanLogToTransactions } from '../../src/main/proxymanlogv2'
import { trafficStore } from '../../src/renderer/src/store/traffic'
import { base64ToBytes, utf8ToBase64, base64ToText } from '../../src/renderer/src/utils/bodyText'

const configuration = (): Rules => ({ sslProxying: [], sslProxyingWildcard: false, sslBypassHosts: [], bypassHosts: [], mapLocal: [], mapRemote: [], blockAllow: [], noCache: [], dnsOverride: [], reverseProxy: [], latency: [], externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' }, clientTLSIdentities: [], breakpoints: [], scripts: [], rewrite: [], redirect: [], abort: [], environments: [], h2Enabled: false, h2cUpstream: false, h2UpstreamEnabled: false })
const cleanup: Array<() => unknown> = []
afterEach(async () => { closeUpstreamConnections(); configurePacResolver(undefined); while (cleanup.length) await cleanup.pop()!() })
const capture = (sink: Partial<ConstructorParameters<typeof CaptureStore>[0]> = {}) => new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {}, ...sink })
const request = { method: 'GET', scheme: 'http' as const, host: 'example.com', port: 80, path: '/a', httpVersion: '1.1', headers: [], bodySize: 0 }
async function listen(server: http.Server | http2.Http2Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => { if ('closeAllConnections' in server) server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())) })
  return (server.address() as AddressInfo).port
}
function relay(): HttpRelay { const rules = new RulesEngine(); rules.setRules(configuration()); return new HttpRelay({ rules, capture: capture(), resolver: new TimedResolver(rules) }) }
function temp(): string { const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-p1-')); cleanup.push(() => fs.rmSync(folder, { recursive: true, force: true })); return folder }

describe('P1 engine behavior', () => {
  it.each(['http1', 'http2'] as const)('applies new rule fields to real %s responses', async protocol => {
    let originHits = 0
    const originPort = await listen(http.createServer((req, res) => { originHits++; res.end(JSON.stringify({ host: req.headers.host, path: req.url })) }))
    const cfg = configuration(), rules = new RulesEngine(), store = capture(), core = new ScriptRunnerCore()
    rules.setRules(cfg)
    const scripts = Object.assign(core, { runMockResponse: async (input: Parameters<typeof core.runBeforeResponse>[0]) => { if (!cfg.scripts.some(s => s.mockApi)) return null; return core.runBeforeResponse({ ...input, mockOnly: true }) } })
    const env: RelayEnv = { rules, capture: store, resolver: new TimedResolver(rules), ws: null, hooks: {}, scripts: scripts as unknown as RelayEnv['scripts'] }
    const handler = new HttpRelay(env), server = protocol === 'http1' ? http.createServer((req, res) => { void handler.handleRequest(req, res, { scheme: 'http' }) }) : createH2ServerForConnection(env, {})
    const port = await listen(server)
    let client: http2.ClientHttp2Session | undefined
    if (protocol === 'http2') { client = http2.connect(`http://127.0.0.1:${port}`); cleanup.push(() => client!.destroy()) }
    const get = (body = '') => new Promise<{ status: number; body: string }>((resolve, reject) => {
      let text = '', status = 0
      if (client) {
        const req = client.request({ ':method': body ? 'POST' : 'GET', ':authority': `127.0.0.1:${originPort}`, ':scheme': 'http', ':path': '/test' })
        req.on('response', headers => { status = Number(headers[':status']) }); req.on('data', bytes => { text += bytes }); req.on('error', reject); req.on('end', () => resolve({ status, body: text })); if (body) req.end(body); else req.end()
      } else {
        const req = http.request({ host: '127.0.0.1', port, path: `http://127.0.0.1:${originPort}/test`, method: body ? 'POST' : 'GET', headers: { Host: `127.0.0.1:${originPort}` } }, res => { status = res.statusCode!; res.on('data', bytes => { text += bytes }); res.on('error', reject); res.on('end', () => resolve({ status, body: text })) }); req.on('error', reject); req.end(body)
      }
    })
    cfg.mapLocal = [{ id: 'local', enabled: true, url: '*', filePath: '', responseMessage: 'HTTP/1.1 202 Accepted\r\n\r\nlocal' }]; rules.setRules(cfg)
    expect(await get()).toEqual({ status: 202, body: 'local' }); expect(originHits).toBe(0)
    cfg.mapLocal = []; cfg.mapRemote = [{ id: 'remote', enabled: true, url: '*', targetUrl: '', preserveHostHeader: true, target: { path: '/mapped', query: 'x=2' } }]; rules.setRules(cfg)
    const mapped = JSON.parse((await get()).body)
    expect(mapped.path).toBe('/mapped?x=2'); expect(mapped.host).toBe(`127.0.0.1:${originPort}`)
    cfg.mapRemote = []; cfg.scripts = [{ id: 'mock', name: 'mock', enabled: true, url: '*', mockApi: true, runOnRequest: false, code: 'function onResponse(c,u,r,s){s.statusCode=201;s.body=r.body+"-mock"}' }]; core.setScripts(cfg.scripts); rules.setRules(cfg)
    expect(await get('input')).toEqual({ status: 201, body: 'input-mock' }); expect(originHits).toBe(1)
  })
  it('keeps blank Map Remote components and rewrites selected components', () => {
    const rule = { id: '1', enabled: true, url: '*', targetUrl: '', target: { host: 'other.test', path: '/new', query: 'id=2' } }
    expect(mapRemoteDestination(rule, 'https://old.test:8443/old?q=1')).toEqual({ scheme: 'https', host: 'other.test', port: 8443, path: '/new?id=2' })
    expect(mapRemoteDestination({ ...rule, target: { query: '' } }, 'http://old.test/a?q=1').path).toBe('/a')
    expect(mapRemoteDestination({ ...rule, target: undefined, targetUrl: 'https://other.test' }, 'http://old.test/a?q=1').path).toBe('/a?q=1')
  })
  it('preserves Host only when requested', () => {
    const req = { method: 'GET', scheme: 'http' as const, host: 'mapped.test', port: 8080, path: '/', headers: [{ name: 'Host', value: 'original.test' }], body: Buffer.alloc(0) }
    expect(buildUpstreamHeaderObject(req).Host).toBe('mapped.test:8080')
    expect(buildUpstreamHeaderObject({ ...req, preserveHostHeader: true }).Host).toBe('original.test')
  })
  it('parses whole Map Local HTTP messages and FILE_URL bodies', () => {
    const file = path.join(temp(), 'binary.bin'); fs.writeFileSync(file, Buffer.from([0, 255, 12]))
    const parsed = parseHttpResponse(`HTTP/1.1 201 Created\r\nContent-Type: application/octet-stream\r\nContent-Length: 999\r\n\r\n<FILE_URL="${file}">`)
    expect(parsed.status).toBe(201); expect(parsed.data).toEqual(Buffer.from([0, 255, 12])); expect(parsed.headers.at(-1)?.value).toBe('3')
    expect(() => parseHttpResponse('HTTP/1.1 200 OK\nno blank line')).toThrow('blank line')
    expect(mapLocalResponse({ id: '1', enabled: true, url: '*', filePath: '', responseMessage: 'bad' }, '/', () => { throw Error('unexpected file read') }).ok).toBe(false)
  })
  it('separates block-and-display, block-and-hide, and hide-only', () => {
    const rules = new RulesEngine(), cfg = configuration(), match = { scheme: 'http' as const, host: 'example.com', port: 80, path: '/a' }
    for (const action of ['display', 'hide', 'hideOnly'] as const) {
      cfg.blockAllow = [{ id: '1', enabled: true, kind: 'block', url: '*', action }]; rules.setRules(cfg)
      expect(!!rules.isBlocked(match)).toBe(action !== 'hideOnly'); expect(rules.isHidden(match)).toBe(action !== 'display')
    }
    cfg.toolToggles = { blockList: false }; rules.setRules(cfg); expect(rules.isHidden(match)).toBe(false)
  })
  it('never pushes hidden transactions after queued or streamed updates', async () => {
    const batches: TrafficRow[] = [], store = capture({ rowsBatch: rows => batches.push(...rows) })
    const row = store.createTransaction({ request }); store.setHidden(row.id); store.setState(row.id, 'complete'); store.setRequestBody(row.id, 'eA==', 1)
    await new Promise(resolve => setTimeout(resolve, 70)); expect(batches).toEqual([]); expect(store.get(row.id)?.hidden).toBe(true)
  })
  it('matches per-app SSL with bypass and master switch precedence', () => {
    const rules = new RulesEngine(), cfg = { ...configuration(), sslProxyingApps: ['Chrome'], sslBypassHosts: ['private.test'] }; rules.setRules(cfg)
    expect(rules.shouldIntercept('api.test', 443, 'chrome')).toBe(true); expect(rules.shouldIntercept('private.test', 443, 'Chrome')).toBe(false); expect(rules.shouldIntercept('api.test', 443, 'Edge')).toBe(false)
    rules.setRules({ ...cfg, toolToggles: { sslProxying: false } }); expect(rules.shouldIntercept('api.test', 443, 'Chrome')).toBe(false)
  })
  it('limits network conditions to Host:Port and respects the master switch', () => {
    const rules = new RulesEngine(), cfg = configuration(); cfg.latency = [{ id: '1', enabled: true, latencyMs: 5, host: 'api.test:8443', applySystemWide: false }]; rules.setRules(cfg)
    expect(rules.findLatency('api.test', 443)).toBeUndefined(); expect(rules.findLatency('api.test', 8443)?.latencyMs).toBe(5)
    rules.setRules({ ...cfg, toolToggles: { networkConditions: false } }); expect(rules.findLatency('api.test', 8443)).toBeUndefined()
  })
  it('matches advanced breakpoint subpaths, GraphQL name and partial regex', () => {
    const manager = new BreakpointManager(() => {}); manager.setRules([{ id: '1', enabled: true, url: 'http://api.test/v1', includeSubpaths: true, scope: 'request', graphqlQueryName: 'GetUser' }])
    expect(manager.matchRequest('http://api.test/v1/users', 'POST', Buffer.from('{"operationName":"GetUser"}'))).toBeDefined()
    expect(manager.matchRequest('http://api.test/v1/users', 'POST', Buffer.from('{"operationName":"Other"}'))).toBeUndefined()
    manager.setRules([{ id: '2', enabled: true, url: 'api\\.test', isRegex: true, fullMatchingRegex: false, scope: 'response' }]); expect(manager.matchResponse('https://api.test/path', 'GET')).toBeDefined()
  })
  it('runs only enabled script phases and keeps mock execution separate', async () => {
    const runner = new ScriptRunnerCore(); runner.setScripts([{ id: '1', name: 'mock', enabled: true, url: '*', mockApi: true, runOnRequest: false, runOnResponse: false, code: 'function onRequest(c,u,r){r.body="wrong"} function onResponse(c,u,r,s){s.statusCode=201;s.body=r.body+"-mock"}' }])
    const input = { method: 'POST', url: 'http://api.test/', headers: [], body: Buffer.alloc(0), status: 200, statusMessage: 'OK', requestBody: Buffer.from('input') }
    expect(runner.hookCounts().request).toBe(true)
    expect((await runner.runBeforeRequest({ ...input, body: Buffer.from('input') })).body.toString()).toBe('input')
    expect((await runner.runBeforeResponse(input)).ran).toBe(false)
    const mock = await runner.runBeforeResponse({ ...input, mockOnly: true }); expect(mock.errors).toEqual([]); expect(mock.status).toBe(201); expect(mock.body.toString()).toBe('input-mock')
    runner.setScripts([{ id: 'off', name: 'disabled phases', enabled: true, runOnRequest: false, runOnResponse: false, code: 'function onRequest(){} function onResponse(){}' }])
    expect(runner.getCompileErrors()).toEqual([]); expect(runner.hasScripts()).toBe(false)
  })
  it('parses PAC proxy lists and passes the full URL to the resolver', async () => {
    const cfg = { enabled: true, host: '', port: 0, protocol: 'http' as const, pacUrl: 'https://pac.test/proxy.pac' }
    expect(parsePacResult('PROXY proxy.test:8080; HTTPS secure.test:443; SOCKS5 socks.test:1080; DIRECT', cfg).map(p => p?.protocol ?? 'direct')).toEqual(['http', 'https', 'socks5', 'direct'])
    let received = ''; configurePacResolver(async (_pac, url) => { received = url; return url.includes('/direct') ? 'DIRECT' : 'PROXY proxy.test:8080' })
    const deps = { rules: new RulesEngine(), resolver: {} as TimedResolver, externalProxy: cfg }
    expect((await resolveExternalProxyFor(deps, 'api.test', 80, 'http://api.test/path?q=1'))?.host).toBe('proxy.test'); expect(received).toBe('http://api.test/path?q=1')
    expect(await resolveExternalProxyFor(deps, 'api.test', 80, 'http://api.test/direct')).toBeNull()
  })
  it('follows relative redirects, rewrites POST on 303 and can keep 3xx', async () => {
    const port = await listen(http.createServer((req, res) => { if (req.url === '/start') { res.writeHead(303, { Location: './end' }); res.end() } else { res.end(req.method) } }))
    const client = relay(), url = `http://127.0.0.1:${port}/start`
    expect((await client.executeStandalone({ method: 'POST', url, headers: [], body: 'body', followRedirects: false })).transaction.response?.status).toBe(303)
    const result = (await client.executeStandalone({ method: 'POST', url, headers: [], body: 'body', followRedirects: true })).transaction
    expect(result.request.path).toBe('/end'); expect(Buffer.from(result.response!.body!, 'base64').toString()).toBe('GET'); expect(result.request.bodySize).toBe(0)
  })
  it('strips credentials across origins and preserves POST on 307', async () => {
    let got: http.IncomingMessage | undefined
    const endPort = await listen(http.createServer((req, res) => { got = req; req.resume(); req.on('end', () => res.end(req.method)) }))
    const startPort = await listen(http.createServer((_req, res) => { res.writeHead(307, { Location: `http://127.0.0.1:${endPort}/end` }); res.end() }))
    const result = (await relay().executeStandalone({ method: 'POST', url: `http://127.0.0.1:${startPort}/`, headers: [{ name: 'Authorization', value: 'secret' }, { name: 'Cookie', value: 'token=secret' }], body: 'body', followRedirects: true })).transaction
    expect(got?.method).toBe('POST'); expect(got?.headers.authorization).toBeUndefined(); expect(got?.headers.cookie).toBeUndefined(); expect(result.request.bodySize).toBe(4)
  })
  it('stops redirect loops and cancels an active Compose socket', async () => {
    let closed = false
    const port = await listen(http.createServer((req, res) => { if (req.url === '/loop') { res.writeHead(302, { Location: '/loop' }); res.end() } else req.on('close', () => { closed = true }) }))
    const client = relay(); expect((await client.executeStandalone({ method: 'GET', url: `http://127.0.0.1:${port}/loop`, headers: [], followRedirects: true })).transaction.error).toContain('Too many redirects')
    const controller = new AbortController(); const result = client.executeStandalone({ method: 'GET', url: `http://127.0.0.1:${port}/slow`, headers: [], signal: controller.signal }); setTimeout(() => controller.abort(new Error('Request stopped')), 50)
    expect((await result).transaction.error).toBe('Request stopped'); await new Promise(resolve => setTimeout(resolve, 20)); expect(closed).toBe(true)
  })
  it('imports encrypted P12 and DER identities and rejects wrong passwords and mismatched keys', async () => {
    const directory = temp(), ca = new CertificateAuthority(), material = ca.initialize(directory)
    const f = forge as any, cert = f.pki.certificateFromPem(material.caCertPem), key = f.pki.privateKeyFromPem(material.caKeyPem)
    const p12 = f.asn1.toDer(f.pkcs12.toPkcs12Asn1(key, [cert], 'fixture-password')).getBytes(), p12Path = path.join(directory, 'client.p12')
    fs.writeFileSync(p12Path, Buffer.from(p12, 'binary'))
    const input = { host: '*.test', port: 443, mode: 'p12' as const, certPath: p12Path, passphrase: 'fixture-password' }
    const identity = await importClientIdentity(directory, input); expect(new X509Certificate(fs.readFileSync(identity.certPath)).subject).toContain('OpenProxyman')
    await expect(importClientIdentity(directory, { ...input, passphrase: 'wrong' })).rejects.toThrow()
    const der = path.join(directory, 'client.der'), privateKey = path.join(directory, 'key.pem'); fs.writeFileSync(der, new X509Certificate(material.caCertPem).raw); fs.writeFileSync(privateKey, material.caKeyPem)
    expect((await importClientIdentity(directory, { host: 'api.test', port: 8443, mode: 'pemder', certPath: der, keyPath: privateKey })).port).toBe(8443)
    const other = new CertificateAuthority().initialize(path.join(directory, 'other')); fs.writeFileSync(privateKey, other.caKeyPem)
    await expect(importClientIdentity(directory, { host: 'api.test', port: 443, mode: 'pemder', certPath: der, keyPath: privateKey })).rejects.toThrow('do not match')
  })
})

describe('P1 renderer data behavior', () => {
  it('encodes Unicode request bodies without a Node Buffer global', () => {
    const original = globalThis.Buffer
    try {
      vi.stubGlobal('Buffer', undefined)
      expect(base64ToText(utf8ToBase64('请求体 😀'))).toBe('请求体 😀')
      expect([...base64ToBytes('AP8M')]).toEqual([0, 255, 12])
    } finally { vi.stubGlobal('Buffer', original) }
  })
  it('imports script assets and native tool envelopes without changing other tools', async () => {
    vi.stubGlobal('window', { proxy: {} })
    try {
      const { patchFromPayload } = await import('../../src/renderer/src/utils/rulesConfig')
      expect(patchFromPayload('scripting', { scripts: [], scriptFolders: [], scriptAssets: { 'fixture.json': 'e30=' } })).toEqual({ scripts: [], scriptFolders: [], scriptAssets: { 'fixture.json': 'e30=' } })
      const imported = patchFromPayload('mapLocal', { rules: { mapLocal: { isEnabled: false, nodes: [{ id: 'local', isEnabled: true, url: '*', filePath: 'response.txt' }] }, mapRemote: [] } })
      expect(imported?.mapLocal?.[0].enabled).toBe(true); expect(imported?.toolToggles?.mapLocal).toBe(false); expect(imported?.mapRemote).toBeUndefined()
    } finally { vi.unstubAllGlobals() }
  })
  it('selects the latest visible row after filters change and preserves manual selection when off', async () => {
    trafficStore.reset(); trafficStore.setFilter({ text: '', tab: 'all', domain: null, app: null }); trafficStore.setAutoSelect(true)
    const rows = ['first.test', 'last.test'].map((host, index) => ({ id: 'p1-' + index, seq: index + 1, state: 'complete' as const, startedAt: index, request: { ...request, host } }))
    trafficStore.applyRows(rows); await new Promise(resolve => setTimeout(resolve, 70))
    expect(trafficStore.state.selectedId).toBe('p1-1'); trafficStore.setFilter({ text: 'first.test' }); expect(trafficStore.state.selectedId).toBe('p1-0')
    trafficStore.setFilter({ text: 'absent' }); expect(trafficStore.state.selectedId).toBeNull()
    trafficStore.setFilter({ text: '' }); trafficStore.setAutoSelect(false); trafficStore.select('p1-0'); trafficStore.setFilter({ text: 'last.test' }); expect(trafficStore.state.selectedId).toBe('p1-0')
    trafficStore.reset(); trafficStore.setFilter({ text: '' })
  })
  it('imports native Proxyman archives with binary bodies and unique IDs', () => {
    const store = capture(), row = store.createTransaction({ request: { ...request, body: Buffer.from([0, 255, 12]).toString('base64'), bodySize: 3 }, comment: 'comment' })
    store.update(row.id, { comment: 'comment', response: { status: 201, statusMessage: 'Created', httpVersion: '1.1', headers: [{ name: 'Content-Type', value: 'text/plain' }], body: Buffer.from('response').toString('base64'), bodySize: 8 } }); store.setState(row.id, 'complete')
    const archive = encodeProxymanLogV2(store.list()), imported = proxymanLogToTransactions(archive)
    expect(imported[0].request.body).toBe(row.request.body); expect(imported[0].response?.status).toBe(201); expect(imported[0].comment).toBe('comment')
    expect(proxymanLogToTransactions(archive)[0].id).not.toBe(imported[0].id)
  })
  it('builds AND/OR filters with escaped literal, wildcard, size and disabled rows', () => {
    const base = { id: '1', enabled: true, field: 'host', matching: 'Start With', value: 'api.test' }
    const predicate = compileFilter(filterExpression([base], 'AND'))
    const row = { method: 'GET', host: 'api.test', path: '/', scheme: 'https', status: 200, size: 0 }
    expect(evalFilter(predicate, row)).toBe(true); expect(evalFilter(predicate, { ...row, host: 'apix-test' })).toBe(false)
    const sizes = filterExpression([{ ...base, field: 'requestsize', matching: 'Equal', value: '2' }, { ...base, enabled: false, field: 'host', value: 'no' }], 'AND')
    expect(evalFilter(compileFilter(sizes), { ...row, requestSize: 2048 })).toBe(true)
    expect(evalFilter(compileFilter(filterExpression([{ ...base, matching: 'Match Wildcard', value: '*.test' }], 'OR')), row)).toBe(true)
    expect(evalFilter(compileFilter(filterExpression([{ ...base, field: 'comment', matching: 'Contains', value: 'a="b"' }], 'AND')), { ...row, comment: 'value a="b" here' })).toBe(true)
  })
  it('searches request and response body/header independently', async () => {
    const store = capture(), row = store.createTransaction({ request: { ...request, headers: [{ name: 'X-Req', value: 'request-secret' }], body: Buffer.from('request-secret').toString('base64') } })
    store.update(row.id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [{ name: 'X-Res', value: 'response-secret' }], body: Buffer.from('response-secret').toString('base64'), bodySize: 15 } })
    for (const [field, value, hit] of [['requestbody', 'request-secret', true], ['responsebody', 'request-secret', false], ['responseheaders', 'response-secret', true], ['requestheaders', 'response-secret', false]] as const) {
      expect((await store.filterSearch([{ field, op: 'contains', value }]))[0].ids.includes(row.id)).toBe(hit)
    }
  })
  it('sorts numerically and keeps stable row order for equal keys', () => {
    const rows = [10, 2, 2].map((seq, index) => ({ id: String(index), seq, state: 'complete', startedAt: 0, request } as TrafficRow))
    expect(sortTraffic(rows, { field: 'id', direction: 'asc' }).map(row => row.id)).toEqual(['1', '2', '0']); expect(rows.map(row => row.id)).toEqual(['0', '1', '2'])
    rows[0].request = { ...request, headers: [{ name: 'X-Order', value: '10' }] }; rows[1].request = { ...request, headers: [{ name: 'X-Order', value: '2' }] }
    expect(sortTraffic(rows.slice(0, 2), { field: 'reqH:x-order', direction: 'asc' }).map(row => row.id)).toEqual(['1', '0'])
  })
})
