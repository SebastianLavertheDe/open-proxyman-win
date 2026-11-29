import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as net from 'node:net'
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import * as http2 from 'node:http2'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { CertificateAuthority } from '../../src/engine/certs'
import { ProxyServer } from '../../src/engine/proxy-server'
import { connectViaExternalProxy, openUpstreamStream } from '../../src/engine/upstream'
import { RulesEngine } from '../../src/engine/rules'
import { TimedResolver } from '../../src/engine/dns'
import { closeUpstreamConnections } from '../../src/engine/connection-pool'
import { configurePacResolver } from '../../src/engine/pac-resolver'
import { ComposeWebSocket, type ComposeWsEvent } from '../../src/main/ws-compose'
import { createDefaultRules } from '../../src/shared/defaultRules'
import type { ExternalProxyConfig } from '../../src/shared/protocol'

const cleanup: Array<() => void | Promise<void>> = []
let directory: string
let certificate: { certPem: string; keyPem: string }
beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-upstream-regressions-'))
  const ca = new CertificateAuthority()
  ca.initialize(directory)
  certificate = await ca.getHostCertificate('fixture.invalid')
})
afterEach(async () => {
  configurePacResolver(undefined)
  closeUpstreamConnections()
  while (cleanup.length) await cleanup.pop()!()
})
afterAll(() => { fs.rmSync(directory, { recursive: true, force: true }) })

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
  })
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    for (const socket of sockets) socket.destroy()
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as net.AddressInfo).port
}
function own(socket: net.Socket): net.Socket {
  socket.on('error', () => {})
  cleanup.push(() => { socket.destroy() })
  return socket
}
function readUntil(socket: NodeJS.ReadableStream, predicate: (data: Buffer) => boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0)
    const done = () => { socket.off('data', onData); socket.off('error', onError); socket.off('end', onEnd) }
    const onError = (error: Error) => { done(); reject(error) }
    const onEnd = () => onError(new Error('Stream ended before expected data'))
    const onData = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk])
      if (predicate(data)) { done(); resolve(data) }
    }
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('end', onEnd)
    socket.resume()
  })
}
async function body(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString()
}

async function externalProxy(protocol: ExternalProxyConfig['protocol'], targetPort: number) {
  const targets: string[] = []
  const relay = (client: net.Socket, head: Buffer) => {
    const upstream = own(net.connect(targetPort, '127.0.0.1'))
    client.once('close', () => upstream.destroy())
    upstream.once('connect', () => {
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
  }
  let server: net.Server
  if (protocol === 'socks5') {
    server = net.createServer(socket => {
      let stage: 'greet' | 'connect' = 'greet'
      let buffer = Buffer.alloc(0)
      const receive = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        if (stage === 'greet') {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
          buffer = buffer.subarray(2 + buffer[1])
          stage = 'connect'
          socket.write(Buffer.from([5, 0]))
        }
        if (buffer.length < 5 || buffer.length < 7 + buffer[4]) return
        const end = 7 + buffer[4]
        targets.push(`${buffer.subarray(5, 5 + buffer[4]).toString()}:${buffer.readUInt16BE(end - 2)}`)
        socket.off('data', receive)
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]))
        relay(socket, buffer.subarray(end))
      }
      socket.on('data', receive)
    })
  } else {
    const request: http.RequestListener = (req, res) => {
      targets.push(req.url!)
      const upstream = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: new URL(req.url!).pathname, headers: req.headers }, response => {
        res.writeHead(response.statusCode!, response.headers)
        response.pipe(res)
      })
      cleanup.push(() => { upstream.destroy() })
      upstream.on('error', () => res.destroy())
      req.pipe(upstream)
    }
    const proxy = protocol === 'https'
      ? https.createServer({ key: certificate.keyPem, cert: certificate.certPem }, request)
      : http.createServer(request)
    proxy.on('connect', (req, socket, head) => {
      targets.push(req.url!)
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      relay(socket as net.Socket, head)
    })
    server = proxy
  }
  const port = await listen(server)
  return { config: { enabled: true, host: '127.0.0.1', port, protocol } satisfies ExternalProxyConfig, targets }
}

async function proxy(config: ExternalProxyConfig, intercept = false) {
  const server = new ProxyServer({ port: 0, host: '127.0.0.1', dataDir: directory }, () => {})
  cleanup.push(async () => { await server.stop(); server.getCapture().disposeStorage() })
  if (intercept) server.initialize()
  server.setRules(createDefaultRules({ externalProxy: config, sslProxyingDefaultsVersion: 1, sslProxyingWildcard: intercept }))
  await server.start()
  return server
}

describe('external proxy response framing', () => {
  it.each([false, true])('preserves binary bytes after HTTP CONNECT headers (fragmented=%s)', async fragmented => {
    const payload = Buffer.from([0, 255, 128, 13, 10, 42])
    const port = await listen(net.createServer(socket => socket.once('data', () => {
      if (fragmented) socket.write('HTTP/1.1 200 Connection Established\r\n')
      setImmediate(() => socket.write(Buffer.concat([
        Buffer.from(fragmented ? '\r\n' : 'HTTP/1.1 200 Connection Established\r\n\r\n'), payload
      ])))
    })))
    const socket = own(await connectViaExternalProxy({ enabled: true, host: '127.0.0.1', port, protocol: 'http' }, 'fixture.invalid', 443))
    expect(await readUntil(socket, data => data.length >= payload.length)).toEqual(payload)
  })

  const replies = [
    Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]),
    Buffer.concat([Buffer.from([5, 0, 0, 4]), Buffer.alloc(16), Buffer.from([0, 80])]),
    Buffer.concat([Buffer.from([5, 0, 0, 3, 4]), Buffer.from('host'), Buffer.from([0, 80])])
  ]
  it.each(replies.flatMap(reply => [1, 4, 6, reply.length - 1, reply.length].map(split => ({ reply, split }))))('consumes a complete SOCKS reply before returning its payload (%j)', async ({ reply, split }) => {
    const payload = Buffer.from([0, 255, 128, 13, 10, 42])
    let finish!: () => void
    const port = await listen(net.createServer(socket => socket.once('data', () => {
      socket.write(Buffer.from([5, 0]))
      socket.once('data', () => {
        socket.write(reply.subarray(0, split))
        finish = () => socket.write(Buffer.concat([reply.subarray(split), payload]))
      })
    })))
    const pending = connectViaExternalProxy({ enabled: true, host: '127.0.0.1', port, protocol: 'socks5' }, 'fixture.invalid', 443)
    // Explicitly hold the last part back to verify the promise does not settle
    // when only the first six bytes of a reply have arrived.
    let settled = false
    void pending.then(() => { settled = true })
    while (!finish) await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    if (split < reply.length) expect(settled).toBe(false)
    finish()
    const socket = own(await pending)
    expect(await readUntil(socket, data => data.length >= payload.length)).toEqual(payload)
  })

  it.each(['http', 'socks5'] as const)('rejects a closed %s handshake promptly', async protocol => {
    const port = await listen(net.createServer(socket => socket.once('data', () => socket.end())))
    await expect(connectViaExternalProxy({ enabled: true, host: '127.0.0.1', port, protocol }, 'fixture.invalid', 443)).rejects.toThrow(/closed/)
  })
})

describe('HTTP requests over external proxies', () => {
  it.each((['http', 'https', 'socks5'] as const).flatMap(protocol => (['http', 'https'] as const).map(scheme => ({ protocol, scheme }))))('forwards $scheme through a $protocol proxy', async ({ protocol, scheme }) => {
    const expected = 'request body preserved'
    const requests: string[] = []
    const handler: http.RequestListener = async (req, res) => {
      requests.push(await body(req))
      res.setHeader('Set-Cookie', ['a=1', 'b=2'])
      res.end('origin response')
    }
    const origin = scheme === 'https' ? https.createServer({ key: certificate.keyPem, cert: certificate.certPem }, handler) : http.createServer(handler)
    const targetPort = await listen(origin)
    const ep = await externalProxy(protocol, targetPort)
    const rules = new RulesEngine()
    rules.setRules(createDefaultRules())
    const response = await openUpstreamStream({ rules, resolver: new TimedResolver(), externalProxy: ep.config }, {
      method: 'POST', scheme, host: 'fixture.invalid', port: targetPort, path: '/test', headers: [], body: Buffer.from(expected)
    }, null)
    expect(await body(response.stream)).toBe('origin response')
    expect(requests).toEqual([expected])
    expect(response.head.headers.filter(h => h.name.toLowerCase() === 'set-cookie').map(h => h.value)).toEqual(['a=1', 'b=2'])
    expect(ep.targets).toEqual([scheme === 'http' && protocol !== 'socks5' ? `http://fixture.invalid:${targetPort}/test` : `fixture.invalid:${targetPort}`])
  })
})

describe('WebSocket external proxy routing', () => {
  it.each((['http', 'https', 'socks5'] as const).flatMap(protocol => (['ws', 'wss'] as const).map(scheme => ({ protocol, scheme }))))('routes $scheme through $protocol and keeps the live pipe', async ({ protocol, scheme }) => {
    const origin = scheme === 'wss' ? https.createServer({ key: certificate.keyPem, cert: certificate.certPem }) : http.createServer()
    origin.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
      // A small unmasked binary frame sent after the upgrade must survive.
      socket.on('data', () => socket.write(Buffer.from([0x82, 2, 79, 75])))
    })
    const targetPort = await listen(origin)
    const ep = await externalProxy(protocol, targetPort)
    const server = await proxy(ep.config, scheme === 'wss')
    const rawClient = own(net.connect(server.listenerPort, '127.0.0.1'))
    await once(rawClient, 'connect')
    let client = rawClient
    if (scheme === 'wss') {
      const connected = readUntil(rawClient, bytes => bytes.includes('\r\n\r\n'))
      rawClient.write(`CONNECT fixture.invalid:${targetPort} HTTP/1.1\r\nHost: fixture.invalid:${targetPort}\r\n\r\n`)
      expect((await connected).toString()).toContain('200')
      const secure = tls.connect({ socket: rawClient, servername: 'fixture.invalid', ca: server.getCaPem() })
      own(secure)
      await once(secure, 'secureConnect')
      client = secure
    }
    const upgrade = readUntil(client, bytes => bytes.includes('\r\n\r\n'))
    const requestPath = scheme === 'ws' ? `http://fixture.invalid:${targetPort}/ws` : '/ws'
    client.write(`GET ${requestPath} HTTP/1.1\r\nHost: fixture.invalid:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
    expect((await upgrade).toString()).toContain('101 Switching Protocols')
    const frame = readUntil(client, bytes => bytes.includes(Buffer.from([0x82, 2, 79, 75])))
    client.write(Buffer.from([0x82, 0x82, 0, 0, 0, 0, 72, 73]))
    await frame
    expect(ep.targets).toEqual([`fixture.invalid:${targetPort}`])
  })

  it.each([{ bypassList: ['127.0.0.1'] }, { includeList: ['*.corp.test'] }, { alwaysBypassLocalhost: true }])('honors routing exclusions: %j', async routing => {
    const origin = http.createServer()
    origin.on('upgrade', (_req, socket) => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'))
    const targetPort = await listen(origin)
    const ep = await externalProxy('http', targetPort)
    const server = await proxy({ ...ep.config, ...routing })
    const client = own(net.connect(server.listenerPort, '127.0.0.1'))
    await once(client, 'connect')
    const upgraded = readUntil(client, bytes => bytes.includes('\r\n\r\n'))
    client.write(`GET http://127.0.0.1:${targetPort}/ws HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
    expect((await upgraded).toString()).toContain('101')
    expect(ep.targets).toEqual([])
  })

  it('uses the WebSocket path and scheme for PAC and fails over to the next proxy', async () => {
    const origin = http.createServer()
    origin.on('upgrade', (_req, socket) => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'))
    const targetPort = await listen(origin)
    const ep = await externalProxy('http', targetPort)
    const refused = http.createServer()
    refused.on('connect', (_req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    const refusedPort = await listen(refused)
    const urls: string[] = []
    configurePacResolver(async (_pac, url) => {
      urls.push(url)
      return `PROXY 127.0.0.1:${refusedPort}; PROXY 127.0.0.1:${ep.config.port}`
    })
    const server = await proxy({ ...ep.config, pacUrl: 'http://fixture.invalid/proxy.pac' })
    const client = own(net.connect(server.listenerPort, '127.0.0.1'))
    await once(client, 'connect')
    const upgraded = readUntil(client, bytes => bytes.includes('\r\n\r\n'))
    client.write(`GET http://fixture.invalid:${targetPort}/routed?x=1 HTTP/1.1\r\nHost: fixture.invalid:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
    expect((await upgraded).toString()).toContain('101')
    expect(urls).toEqual([`http://fixture.invalid:${targetPort}/routed?x=1`])
    expect(ep.targets).toEqual([`fixture.invalid:${targetPort}`])
  })
})

describe('WebSocket composer with paused external tunnels', () => {
  it.each((['http', 'https', 'socks5'] as const).flatMap(protocol => (['ws', 'wss'] as const).map(scheme => ({ protocol, scheme }))))('opens and receives $scheme through $protocol', async ({ protocol, scheme }) => {
    const origin = scheme === 'wss' ? https.createServer({ key: certificate.keyPem, cert: certificate.certPem }) : http.createServer()
    origin.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      socket.on('data', () => socket.write(Buffer.from([0x82, 2, 79, 75])))
    })
    const targetPort = await listen(origin)
    const ep = await externalProxy(protocol, targetPort)
    let received!: (event: ComposeWsEvent) => void
    const receivedFrame = new Promise<ComposeWsEvent>(resolve => { received = resolve })
    const events: ComposeWsEvent[] = []
    const compose = new ComposeWebSocket('regression', event => {
      events.push(event)
      if (event.type === 'received') received(event)
    })
    cleanup.push(() => compose.close())
    await compose.open(`${scheme}://fixture.invalid:${targetPort}/ws`, [], ep.config)
    expect(events.some(event => event.type === 'open')).toBe(true)
    compose.send(Buffer.from('HI').toString('base64'), 2)
    expect((await receivedFrame).data).toBe(Buffer.from('OK').toString('base64'))
    expect(ep.targets).toEqual([`fixture.invalid:${targetPort}`])
  })
})

describe('HTTP/2 fallback request safety', () => {
  it.each([false, true])('does not resend a committed POST after an h2 reset (streamed=%s)', async streamed => {
    const expected = 'a committed mutation'
    const h2Bodies: string[] = []
    let http1Requests = 0
    const origin = http2.createSecureServer({ key: certificate.keyPem, cert: certificate.certPem, allowHTTP1: true })
    origin.on('session', session => { session.on('error', () => {}); cleanup.push(() => { session.destroy() }) })
    origin.on('stream', stream => {
      stream.on('error', () => {})
      void body(stream).then(received => { h2Bodies.push(received); stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR) })
    })
    origin.on('request', (req, res) => {
      if (req.httpVersionMajor === 1) { http1Requests++; req.resume(); req.once('end', () => res.end('replayed')) }
    })
    const port = await listen(origin)
    const rules = new RulesEngine()
    rules.setRules(createDefaultRules({ h2UpstreamEnabled: true }))
    await expect(openUpstreamStream({ rules, resolver: new TimedResolver() }, {
      method: 'POST', scheme: 'https', host: '127.0.0.1', port, path: '/mutation', headers: [],
      body: streamed ? Readable.from([expected]) : Buffer.from(expected)
    }, null)).rejects.toThrow()
    expect(h2Bodies).toEqual([expected])
    expect(http1Requests).toBe(0)
  })
})
