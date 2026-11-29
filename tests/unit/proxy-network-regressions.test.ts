import { afterEach, describe, expect, it } from 'vitest'
import * as net from 'node:net'
import * as http from 'node:http'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { once } from 'node:events'
import { duplexPair, pipeline } from 'node:stream'
import { ProxyServer } from '../../src/engine/proxy-server'
import { ReverseProxyManager } from '../../src/engine/reverse-proxy'
import { CertificateAuthority } from '../../src/engine/certs'
import { CaptureStore } from '../../src/engine/capture'
import { TimedResolver } from '../../src/engine/dns'
import { createDefaultRules } from '../../src/shared/defaultRules'
import type { ExternalProxyConfig, Rules } from '../../src/shared/protocol'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {}) })
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); for (const socket of sockets) socket.destroy() }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as net.AddressInfo).port
}

async function connect(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  cleanup.push(() => { socket.destroy() })
  await once(socket, 'connect')
  return socket
}

function readUntil(socket: NodeJS.ReadableStream, predicate: (data: Buffer) => boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0)
    const done = () => { socket.off('data', onData); socket.off('error', onError); socket.off('end', onEnd) }
    const onError = (error: Error) => { done(); reject(error) }
    const onEnd = () => onError(new Error('Stream ended before expected response'))
    const onData = (chunk: Buffer) => { data = Buffer.concat([data, chunk]); if (predicate(data)) { done(); resolve(data) } }
    socket.on('data', onData); socket.once('error', onError); socket.once('end', onEnd)
  })
}

async function proxy(patch: Partial<Rules> = {}, initialize = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-network-regression-'))
  cleanup.push(() => { fs.rmSync(directory, { recursive: true, force: true }) })
  const server = new ProxyServer({port: 0, host: '127.0.0.1', dataDir: directory}, () => {})
  cleanup.push(async () => { await server.stop(); server.getCapture().disposeStorage() })
  if (initialize) server.initialize()
  server.setRules(createDefaultRules({sslProxyingDefaultsVersion: 1, sslProxyingWildcard: false, ...patch}))
  await server.start()
  return { server, port: server.listenerPort }
}

const connectHeader = (host: string, port: number) => Buffer.from(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)

async function externalProxy(expected: Buffer) {
  const targets: string[] = []
  let payload = Buffer.alloc(0)
  const server = http.createServer()
  server.on('connect', (req, socket, head) => {
    targets.push(req.url!)
    const receive = (bytes: Buffer) => {
      payload = Buffer.concat([payload, bytes])
      if (payload.length >= expected.length) socket.write('TUNNEL-OK')
    }
    socket.on('data', receive)
    if (head.length) receive(head)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  })
  const port = await listen(server)
  const config: ExternalProxyConfig = {enabled: true, host: '127.0.0.1', port, protocol: 'http'}
  return { config, targets, payload: () => payload }
}

describe('proxy tunnel network regressions', () => {
  it.each([false, true])('forwards the initial bytes exactly once through an external proxy (TLS fallback=%s)', async fallback => {
    const initial = fallback ? Buffer.alloc(8193, 65) : Buffer.from('first tunneled packet')
    const external = await externalProxy(initial)
    const {port} = await proxy({externalProxy: external.config, sslProxyingWildcard: fallback})
    const client = await connect(port)
    const received = readUntil(client, bytes => bytes.includes('TUNNEL-OK'))
    client.write(Buffer.concat([connectHeader('fixture.invalid', 443), initial]))
    await received
    expect(external.targets).toEqual(['fixture.invalid:443'])
    expect(external.payload()).toEqual(initial)
  })

  it.each([
    {bypassList: ['127.0.0.1']},
    {includeList: ['*.corp.test']},
    {alwaysBypassLocalhost: true}
  ])('applies external proxy routing to CONNECT: %j', async routing => {
    const external = await externalProxy(Buffer.from('hello'))
    const target = net.createServer(socket => socket.on('data', bytes => socket.write(bytes)))
    const targetPort = await listen(target)
    const {port} = await proxy({externalProxy: {...external.config, ...routing}})
    const client = await connect(port)
    const response = readUntil(client, bytes => bytes.includes('hello'))
    client.write(Buffer.concat([connectHeader('127.0.0.1', targetPort), Buffer.from('hello')]))
    await response
    expect(external.targets).toEqual([])
  })

  it('applies bypass rules when TLS sniffing falls back to a raw tunnel', async () => {
    const initial = Buffer.alloc(8193, 66)
    const external = await externalProxy(initial)
    const targetPort = await listen(net.createServer(socket => socket.on('data', bytes => socket.write(bytes))))
    const {port} = await proxy({externalProxy: {...external.config, bypassList: ['127.0.0.1']}, sslProxyingWildcard: true})
    const client = await connect(port)
    const received = readUntil(client, bytes => bytes.includes(initial))
    client.write(Buffer.concat([connectHeader('127.0.0.1', targetPort), initial]))
    await received
    expect(external.targets).toEqual([])
  })

  it('keeps the initial prefix before later client bytes while DNS is pending', async () => {
    const expected = Buffer.from('prefix-tail')
    let received = Buffer.alloc(0)
    const targetPort = await listen(net.createServer(socket => socket.on('data', bytes => {
      received = Buffer.concat([received, bytes])
      if (received.length >= expected.length) socket.write('ORDER-OK')
    })))
    const {server, port} = await proxy()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    server.getRelay().env.resolver.resolve = async () => { await pending; return {address: '127.0.0.1', family: 4, ttl: 0} }
    const client = await connect(port)
    const head = readUntil(client, bytes => bytes.includes('\r\n\r\n'))
    client.write(Buffer.concat([connectHeader('fixture.invalid', targetPort), Buffer.from('prefix-')]))
    await head
    client.write('tail')
    const response = readUntil(client, bytes => bytes.includes('ORDER-OK'))
    release()
    await response
    expect(received).toEqual(expected)
  })

  it('completes TLS when ClientHello arrives in the same write as CONNECT', async () => {
    const {server, port} = await proxy({sslProxyingWildcard: true}, true)
    const client = await connect(port)
    const [transport, encrypted] = duplexPair()
    const secure = tls.connect({socket: encrypted, servername: 'fixture.invalid', ca: server.getCaPem()})
    secure.on('error', () => {})
    cleanup.push(() => { secure.destroy(); transport.destroy(); encrypted.destroy() })
    const [hello] = await once(transport, 'data') as [Buffer]
    transport.pause()
    const response = readUntil(client, bytes => bytes.includes('\r\n\r\n'))
    client.write(Buffer.concat([connectHeader('fixture.invalid', 443), hello]))
    const head = await response
    const end = head.indexOf('\r\n\r\n') + 4
    const secured = once(secure, 'secureConnect')
    // Separate the HTTP response from any TLS bytes coalesced with it.
    if (head.length > end) transport.write(head.subarray(end))
    pipeline(client, transport, client, () => { client.destroy(); transport.destroy() })
    await secured
    expect(secure.authorized).toBe(true)
  })
})

async function reverseProxy(targetPort: number) {
  const capture = new CaptureStore({rowsBatch() {}, removed() {}, reset() {}, breakpoint() {}})
  cleanup.push(() => { capture.clear(false) })
  const manager = new ReverseProxyManager(capture, new TimedResolver(), new CertificateAuthority(), null)
  cleanup.push(() => manager.stopAll())
  // A zero port lets the OS reserve a free listener without a probe/rebind race.
  await manager.syncRules([{id: 'regression', enabled: true, listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort, tls: false}])
  const entries = (manager as unknown as {listeners: Map<string, {server: net.Server}>}).listeners
  const port = (entries.values().next().value!.server.address() as net.AddressInfo).port
  return {manager, port}
}

describe('reverse proxy network regressions', () => {
  it('preserves all Set-Cookie headers in their original order', async () => {
    const cookies = ['session=a; Path=/; HttpOnly', 'csrf=b; Path=/', 'prefs=c; Path=/']
    const targetPort = await listen(http.createServer((_req, res) => { res.setHeader('Set-Cookie', cookies); res.end('ok') }))
    const {port} = await reverseProxy(targetPort)
    const response = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, res => { res.resume(); res.once('end', () => resolve(res.headers)) }).once('error', reject)
    })
    expect(response['set-cookie']).toEqual(cookies)
  })

  it.each(['stop', 'remove'] as const)('closes both sides of a live WebSocket on %s and releases the listen port', async action => {
    let upstreamClosed!: Promise<unknown>
    const origin = http.createServer()
    origin.on('upgrade', (_req, socket) => {
      upstreamClosed = once(socket, 'close')
      socket.resume()
      socket.once('end', () => socket.end())
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    })
    const {manager, port} = await reverseProxy(await listen(origin))
    const client = await connect(port)
    const response = readUntil(client, bytes => bytes.includes('\r\n\r\n'))
    client.write('GET / HTTP/1.1\r\nHost: fixture\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    expect((await response).toString()).toContain('101')
    const clientClosed = once(client, 'close')
    if (action === 'stop') await manager.stopAll()
    else await manager.syncRules([])
    await Promise.all([clientClosed, upstreamClosed])
    const replacement = net.createServer()
    cleanup.push(() => new Promise<void>(resolve => replacement.close(() => resolve())))
    replacement.listen(port, '127.0.0.1')
    await once(replacement, 'listening')
  })
})
