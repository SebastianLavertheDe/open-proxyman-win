import { afterEach, describe, expect, it } from 'vitest'
import * as http from 'node:http'
import * as http2 from 'node:http2'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AddressInfo } from 'node:net'
import { CaptureStore } from '../../src/engine/capture'
import { RulesEngine } from '../../src/engine/rules'
import { HttpRelay, type RelayEnv } from '../../src/engine/http-relay'
import { TimedResolver } from '../../src/engine/dns'
import { createH2ServerForConnection } from '../../src/engine/http2'
import { closeUpstreamConnections } from '../../src/engine/connection-pool'
import { validPort, validProxyHost, formatTimestamp } from '../../src/shared/preferences'
import { toCurl } from '../../src/renderer/src/utils/codegen'
import type { Rules, Transaction } from '../../src/shared/protocol'
import { CertificateAuthority } from '../../src/engine/certs'
import { X509Certificate } from 'node:crypto'
import { StateStore } from '../../src/main/state-store'

const cleanups: Array<() => Promise<unknown> | void> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); closeUpstreamConnections() })
const capture = () => new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
const request = { method: 'GET', scheme: 'http' as const, host: 'example.com', path: '/test', httpVersion: '1.1', headers: [], bodySize: 0 }
const configuration = (): Rules => ({ sslProxying: [], sslProxyingWildcard: false, sslBypassHosts: [], bypassHosts: [], mapLocal: [], mapRemote: [], blockAllow: [], noCache: [], dnsOverride: [], reverseProxy: [], latency: [], externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' }, clientTLSIdentities: [], breakpoints: [], scripts: [], rewrite: [], redirect: [], abort: [], environments: [], h2Enabled: false, h2cUpstream: false, h2UpstreamEnabled: false })
async function listen(server: http.Server | http2.Http2Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => { if ('closeAllConnections' in server) server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())) })
  return (server.address() as AddressInfo).port
}

describe('core preferences', () => {
  it('flushes pending preferences on shutdown without waiting for the debounce', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-state-test-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const store = new StateStore(dir)
    store.update({ settings: { stayOnTop: true, mapLocalDelayMs: 200 } })
    store.flush()
    expect(new StateStore(dir).load().settings).toEqual({ stayOnTop: true, mapLocalDelayMs: 200 })
  })
  it('regenerates CA material with a backup and rejects stale in-flight leaf cache entries', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-ca-test-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const ca = new CertificateAuthority()
    const original = ca.initialize(dir)
    const pending = ca.getHostCertificate('fixture.invalid')
    const regenerated = ca.regenerate(dir)
    await pending
    const leaf = await ca.getHostCertificate('fixture.invalid')
    expect(new X509Certificate(leaf.certPem).verify(new X509Certificate(regenerated).publicKey)).toBe(true)
    expect(new X509Certificate(leaf.certPem).verify(new X509Certificate(original.caCertPem).publicKey)).toBe(false)
    expect(fs.readdirSync(path.join(dir, 'ca')).filter((name) => name.includes('.backup-'))).toHaveLength(2)
    expect(fs.readFileSync(path.join(dir, 'ca/root.pem'), 'utf8')).toBe(regenerated)
    ca.setLeafValidityDays(30)
    const shortLeaf = new X509Certificate((await ca.getHostCertificate('short.fixture.invalid')).certPem)
    expect(Math.abs(Date.parse(shortLeaf.validTo) - Date.now() - 30 * 86400000)).toBeLessThan(5000)
  })
  it('rejects host paths, URLs and invalid ports while accepting DNS, IPv4 and IPv6 hosts', () => {
    for (const host of ['proxy.example.com', '127.0.0.1', '[::1]']) expect(validProxyHost(host)).toBe(true)
    for (const host of ['', 'https://example.com', 'example.com/path', 'name@host', 'host:3128', 'a b']) expect(validProxyHost(host)).toBe(false)
    for (const port of [0, -1, 65536, 1.5, NaN]) expect(validPort(port)).toBe(false)
    expect(validPort(65535)).toBe(true)
  })
  it('produces executable PowerShell cURL quoting and the configured proxy port', () => {
    const t = { request: { ...request, path: "/it's?a=$value", headers: [{ name: 'X-Name', value: "O'Brien" }], body: Buffer.from("it's $ok").toString('base64') } } as Transaction
    const ps = toCurl(t, { curlShell: 'powershell', curlIncludeProxy: true, listenPort: 9123 })
    expect(ps).toContain('curl.exe -X GET')
    expect(ps).toContain("http://127.0.0.1:9123")
    expect(ps).toContain("O''Brien")
    expect(ps).toContain("it''s $ok")
    expect(ps).toContain(' `\n')
    expect(toCurl(t)).toContain("O'\\''Brien")
    expect(toCurl(t)).not.toContain('--proxy')
  })
  it('formats full timestamps with a date and changes the hour cycle', () => {
    const ts = new Date(2026, 10, 22, 15, 4, 5).getTime()
    expect(formatTimestamp(ts, { use24HourTime: true })).toContain('15:04:05')
    expect(formatTimestamp(ts, { use24HourTime: false })).not.toContain('15:04:05')
    expect(formatTimestamp(ts, { displayFullTime: true })).toContain('2026')
  })
  it('evicts half the eligible completed rows while preserving active and user-marked rows', () => {
    const store = capture()
    const ids = Array.from({ length: 8 }, () => store.createTransaction({ request, scheme: 'http' }).id)
    for (const id of ids.slice(0, 7)) store.setState(id, 'complete')
    store.update(ids[0], { pinned: true }); store.update(ids[1], { saved: true }); store.update(ids[2], { comment: 'keep' })
    expect(store.cleanupCompleted()).toBe(2)
    expect(store.get(ids[3])).toBeUndefined(); expect(store.get(ids[4])).toBeUndefined()
    for (const id of [ids[0], ids[1], ids[2], ids[7]]) expect(store.get(id)).toBeDefined()
  })
  it.each(['http1', 'http2'] as const)('applies Map Local delay and header toggle to real %s responses', async (protocol) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-pref-test-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const filePath = path.join(dir, 'mock.json'); fs.writeFileSync(filePath, '{"ok":true}')
    const rules = new RulesEngine(); rules.setRules({ ...configuration(), mapLocal: [{ id: 'local', enabled: true, url: 'http://fixture.invalid*', filePath }] })
    const env: RelayEnv = { rules, capture: capture(), resolver: new TimedResolver(), ws: null, hooks: {}, settings: { mapLocalDelayMs: 65, appendToolHeaders: false } }
    const relay = new HttpRelay(env)
    const server = protocol === 'http1' ? http.createServer((req, res) => { void relay.handleRequest(req, res, { scheme: 'http' }) }) : createH2ServerForConnection(env, {})
    const port = await listen(server)
    let client: http2.ClientHttp2Session | undefined
    if (protocol === 'http2') { client = http2.connect(`http://127.0.0.1:${port}`); cleanups.push(() => client!.destroy()) }
    const get = (): Promise<{ body: string; headers: http.IncomingHttpHeaders }> => new Promise((resolve, reject) => {
      let body = ''; let headers: http.IncomingHttpHeaders = {}
      if (client) {
        const req = client.request({ ':authority': 'fixture.invalid:80', ':scheme': 'http', ':path': '/test' })
        req.on('response', (h) => { headers = h }); req.on('data', (b) => { body += b }); req.on('error', reject); req.on('end', () => resolve({ body, headers })); req.end()
      } else {
        http.get({ host: '127.0.0.1', port, path: 'http://fixture.invalid/test', headers: { host: 'fixture.invalid' } }, (res) => {
          res.on('data', (b) => { body += b }); res.on('end', () => resolve({ body, headers: res.headers })); res.on('error', reject)
        }).on('error', reject)
      }
    })
    const start = performance.now(); const response = await get()
    expect(performance.now() - start).toBeGreaterThanOrEqual(55)
    expect(response.body).toBe('{"ok":true}'); expect(response.headers['x-openproxyman-map-local']).toBeUndefined()
    env.settings = { appendToolHeaders: true, mapLocalDelayMs: 0 }
    expect((await get()).headers['x-openproxyman-map-local']).toBe(filePath)
  })
  it('aborts an upstream Compose request when its timeout expires and releases its socket', async () => {
    let closed = false
    const origin = http.createServer((req) => { req.on('close', () => { closed = true }) })
    const port = await listen(origin)
    const rules = new RulesEngine(); rules.setRules(configuration())
    const relay = new HttpRelay({ rules, capture: capture(), resolver: new TimedResolver(), ws: null, hooks: {} })
    const { transaction } = await relay.executeStandalone({ method: 'GET', url: `http://127.0.0.1:${port}/`, headers: [], timeoutMs: 40 })
    expect(transaction.state).toBe('failure'); expect(transaction.error).toContain('timeout after 40ms')
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(closed).toBe(true)
  })
})
