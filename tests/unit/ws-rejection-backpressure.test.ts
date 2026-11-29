import { afterEach, expect, it } from 'vitest'
import * as http from 'node:http'
import * as net from 'node:net'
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

const cleanup: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

async function rejectionOrigin(body: Buffer) {
  const server = http.createServer()
  const sockets = new Set<net.Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)) })
  server.on('upgrade', (_req, socket) => {
    socket.write(`HTTP/1.1 401 Unauthorized\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`)
    socket.end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()) }))
  return (server.address() as net.AddressInfo).port
}

async function slowUpgrade(port: number, target: string): Promise<Buffer> {
  const socket = net.connect(port, '127.0.0.1')
  cleanup.push(() => socket.destroy())
  await once(socket, 'connect')
  socket.pause()
  const received = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    socket.on('data', chunk => {
      chunks.push(chunk)
      socket.pause()
      setTimeout(() => socket.resume(), 4)
    })
    socket.once('error', reject)
    socket.once('end', () => resolve(Buffer.concat(chunks)))
    socket.once('close', () => resolve(Buffer.concat(chunks)))
  })
  socket.write(`GET ${target} HTTP/1.1\r\nHost: fixture.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
  setTimeout(() => socket.resume(), 100)
  return received
}

it.each(['forward', 'reverse'] as const)('%s WebSocket rejection flushes a 4 MiB body to a slow downstream', async mode => {
  const body = Buffer.alloc(4 * 1024 * 1024, 120)
  body.write('FINAL-REJECTION-BYTES', body.length - 21)
  const originPort = await rejectionOrigin(body)
  let port: number
  if (mode === 'forward') {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-ws-rejection-'))
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }))
    const server = new ProxyServer({ port: 0, host: '127.0.0.1', dataDir: directory }, () => {})
    cleanup.push(async () => { await server.stop(); server.getCapture().disposeStorage() })
    server.setRules(createDefaultRules())
    await server.start()
    port = server.listenerPort
  } else {
    const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
    const manager = new ReverseProxyManager(capture, new TimedResolver(), new CertificateAuthority(), null)
    cleanup.push(async () => { await manager.stopAll(); capture.clear(false) })
    await manager.syncRules([{ id: 'reverse', enabled: true, listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: originPort, tls: false }])
    const entry = (manager as unknown as { listeners: Map<string, { server: http.Server }> }).listeners.values().next().value!
    port = (entry.server.address() as net.AddressInfo).port
  }
  const response = await slowUpgrade(port, mode === 'forward' ? `http://127.0.0.1:${originPort}/ws` : '/ws')
  const split = response.indexOf('\r\n\r\n')
  expect(response.subarray(0, split).toString()).toContain('401 Unauthorized')
  expect(response.subarray(split + 4)).toEqual(body)
}, 10_000)
