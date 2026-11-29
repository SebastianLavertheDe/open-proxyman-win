import { afterEach, it, expect, vi } from 'vitest'
import * as net from 'node:net'
import * as http from 'node:http'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { once } from 'node:events'
import { ProxyServer } from '../../src/engine/proxy-server'
import { ReverseProxyManager } from '../../src/engine/reverse-proxy'
import { CaptureStore } from '../../src/engine/capture'
import { TimedResolver } from '../../src/engine/dns'
import { CertificateAuthority } from '../../src/engine/certs'
import { createDefaultRules } from '../../src/shared/defaultRules'
import { encodeFrame, tryParseFrame, unmask } from '../../src/engine/websocket'
import type { Rules, ReverseProxyRule } from '../../src/shared/protocol'

// Vitest loads engine sources directly, where the bundled worker entry does
// not exist. Keep the real scripting core and replace only its worker host so
// these wire-level tests neither fail open nor spawn missing-worker retries.
vi.mock('../../src/engine/scripting-host', async () => {
  const { ScriptRunnerCore } = await import('../../src/engine/scripting')
  return {
    ScriptRunner: class extends ScriptRunnerCore {
      async warmup(): Promise<void> {}
      async dispose(): Promise<void> {}
      createWsScope(url: string, metadata?: import('../../src/engine/scripting').ScriptWsMetadata) {
        const scope = super.createWsScope(url, metadata)
        return scope && Object.assign(scope, { dispose() {} })
      }
    }
  }
})

const cleanup: Array<() => any> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})
async function listen(server: net.Server) {
  const sockets = new Set<net.Socket>()
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('error', () => {})
    s.once('close', () => sockets.delete(s))
  })
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r())
        for (const s of sockets) s.destroy()
      })
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as net.AddressInfo).port
}
function own<T extends net.Socket>(s: T): T {
  s.on('error', () => {})
  cleanup.push(() => s.destroy())
  return s
}
async function connect(port: number) {
  const s = own(net.connect(port, '127.0.0.1'))
  await once(s, 'connect')
  return s
}
function readUntil(s: net.Socket, predicate: (b: Buffer) => boolean) {
  return new Promise<Buffer>((resolve, reject) => {
    let b = Buffer.alloc(0)
    const done = () => {
      s.off('data', data)
      s.off('error', fail)
      s.off('end', end)
    }
    const data = (c: Buffer) => {
      b = Buffer.concat([b, c])
      if (predicate(b)) {
        done()
        resolve(b)
      }
    }
    const fail = (e: Error) => {
      done()
      reject(e)
    }
    const end = () => {
      done()
      resolve(b)
    }
    s.on('data', data)
    s.once('error', fail)
    s.once('end', end)
    s.resume()
  })
}
async function proxy(patch: Partial<Rules> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-review-network-'))
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  const server = new ProxyServer({ port: 0, host: '127.0.0.1', dataDir: dir }, () => {})
  cleanup.push(async () => {
    await server.stop()
    server.getCapture().disposeStorage()
  })
  server.setRules(createDefaultRules({ sslProxyingDefaultsVersion: 1, sslProxyingWildcard: false, ...patch }))
  await server.start()
  return server
}
async function reverse(targetPort: number, extra: Partial<ReverseProxyRule> = {}) {
  const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
  cleanup.push(() => {
    capture.clear(false)
    capture.disposeStorage()
  })
  const ca = new CertificateAuthority()
  if (extra.listenTls) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-review-reverse-'))
    cleanup.push(() => fs.rmSync(d, { recursive: true, force: true }))
    ca.initialize(d)
  }
  const manager = new ReverseProxyManager(capture, new TimedResolver(), ca, null)
  cleanup.push(() => manager.stopAll())
  await manager.syncRules([
    {
      id: 'x',
      enabled: true,
      listenHost: '127.0.0.1',
      listenPort: 0,
      targetHost: '127.0.0.1',
      targetPort,
      tls: false,
      ...extra
    }
  ])
  const entries = (manager as any).listeners
  return { manager, capture, port: (entries.values().next().value.server.address() as net.AddressInfo).port }
}
const upgrade = (host: string, port: number) =>
  `GET http://${host}:${port}/ws HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
it('IPv6 CONNECT retains address and target port', async () => {
  const server = await proxy()
  const client = await connect(server.listenerPort)
  client.write('CONNECT [::1]:9876 HTTP/1.1\r\nHost: [::1]:9876\r\n\r\n')
  await readUntil(client, (b) => b.includes('\r\n\r\n'))
  const tx = server.getCapture().list()[0]
  expect(tx.request.host).toBe('::1')
  expect(tx.request.port).toBe(9876)
})
it('WebSocket observes a universal block rule', async () => {
  let hits = 0
  const target = http.createServer()
  target.on('upgrade', (_, s) => {
    hits++
    s.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  })
  const port = await listen(target)
  const server = await proxy({ blockAllow: [{ id: 'block', enabled: true, kind: 'block', url: '*' }] })
  const client = await connect(server.listenerPort)
  const response = readUntil(client, (b) => b.includes('\r\n\r\n'))
  client.write(upgrade('127.0.0.1', port))
  expect((await response).toString()).toContain('403')
  expect(hits).toBe(0)
})
it('WebSocket script rules match a URL with non-default port end to end', async () => {
  const target = http.createServer()
  target.on('upgrade', (_, s) => {
    s.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    s.on('data', (b) => {
      const f = tryParseFrame(b)
      if (f) s.write(encodeFrame(f.opcode, unmask(f.payload, f.mask), false))
    })
  })
  const port = await listen(target)
  const server = await proxy({
    scripts: [
      {
        id: 'ws',
        enabled: true,
        name: 'ws',
        url: `ws://127.0.0.1:${port}/ws`,
        code: 'function onWebSocketMessage(ctx){ctx.setPayload("patched") }'
      }
    ]
  })
  const client = await connect(server.listenerPort)
  const response = readUntil(client, (b) => b.includes('\r\n\r\n'))
  client.write(upgrade('127.0.0.1', port))
  await response
  const frame = readUntil(client, (b) => !!tryParseFrame(b))
  client.write(encodeFrame(1, Buffer.from('hello'), true))
  expect(tryParseFrame(await frame)?.payload.toString()).toBe('patched')
})
it('a non-101 WebSocket response forwards a body arriving after headers', async () => {
  const target = http.createServer()
  target.on('upgrade', (_, s) => {
    s.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\nConnection: close\r\n\r\n')
    setTimeout(() => s.end('DENIED'), 30)
  })
  const port = await listen(target)
  const server = await proxy()
  const client = await connect(server.listenerPort)
  const response = readUntil(client, (b) => b.includes('DENIED'))
  client.write(upgrade('127.0.0.1', port))
  expect((await response).toString()).toContain('DENIED')
})
it('reverse proxy aborts its origin response after downstream disconnect', async () => {
  let response: http.ServerResponse | undefined
  const origin = http.createServer((_, res) => {
    response = res
    res.write('first')
  })
  const port = await listen(origin)
  const rev = await reverse(port)
  const client = await connect(rev.port)
  const first = readUntil(client, (b) => b.includes('first'))
  client.write('GET / HTTP/1.1\r\nHost: fixture\r\n\r\n')
  await first
  client.destroy()
  await vi.waitFor(() => expect(response?.destroyed).toBe(true))
})
it('reverse proxy TLS listener supports clients using an IP without SNI', async () => {
  const port = await listen(http.createServer((_, res) => res.end('ok')))
  const rev = await reverse(port, { listenTls: true })
  const socket = own(tls.connect({ port: rev.port, host: '127.0.0.1', rejectUnauthorized: false }))
  await expect(once(socket, 'secureConnect')).resolves.toBeDefined()
})
it('changing unrelated rules while stopped does not reopen reverse listeners', async () => {
  const target = await listen(http.createServer((_, res) => res.end('ok')))
  const server = await proxy()
  await server.stop()
  server.setRules(
    createDefaultRules({
      reverseProxy: [
        {
          id: 'x',
          enabled: true,
          listenHost: '127.0.0.1',
          listenPort: 0,
          targetHost: '127.0.0.1',
          targetPort: target,
          tls: false
        }
      ]
    })
  )
  const manager = (server as any).reverseProxy
  await manager.operations
  try {
    expect(manager.listeners.size).toBe(0)
  } finally {
    await manager.stopAll()
  }
})
it('reverse proxy fully exports request bodies larger than the former 8 MiB cap', async () => {
  const origin = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => res.end('ok'))
  })
  const port = await listen(origin)
  const rev = await reverse(port)
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-review-upload-'))
  cleanup.push(() => fs.rmSync(disk, { recursive: true, force: true }))
  cleanup.push(() => rev.capture.disposeStorage())
  rev.capture.configureStorage({ directory: disk })
  await new Promise<void>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: rev.port, method: 'POST' }, (res) => {
      res.resume()
      res.on('end', resolve)
    })
    r.on('error', reject)
    r.end(Buffer.alloc(9 * 1024 * 1024, 65))
  })
  await delay(20)
  const full = await rev.capture.getDetailForExport(rev.capture.list()[0].id)
  expect(Buffer.from(full!.request.body!, 'base64').length).toBe(9 * 1024 * 1024)
})
