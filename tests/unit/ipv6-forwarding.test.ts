import { afterEach, expect, it, vi } from 'vitest'
import * as http from 'node:http'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { once } from 'node:events'
import { ProxyServer } from '../../src/engine/proxy-server'
import { createDefaultRules } from '../../src/shared/defaultRules'
import type { Rules } from '../../src/shared/protocol'

const cleanup: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

async function origin() {
  const server = http.createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host, path: req.url })))
  server.listen(0, '::1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  return (server.address() as net.AddressInfo).port
}

async function proxy(rules: Partial<Rules> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-ipv6-forward-'))
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }))
  const server = new ProxyServer({ port: 0, host: '127.0.0.1', dataDir: directory }, () => {})
  cleanup.push(async () => { await server.stop(); server.getCapture().disposeStorage() })
  server.setRules(createDefaultRules(rules))
  await server.start()
  return server
}

async function get(port: number, target: string) {
  return new Promise<{ host: string; path: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: target }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.once('end', () => { try { expect(res.statusCode).toBe(200); resolve(JSON.parse(body)) } catch (error) { reject(error) } })
    }).once('error', reject)
  })
}

it('forwards an IPv6 absolute request with a bracketed Host header', async () => {
  const targetPort = await origin()
  const server = await proxy()
  expect(await get(server.listenerPort, `http://[::1]:${targetPort}/path?q=1`)).toEqual({ host: `[::1]:${targetPort}`, path: '/path?q=1' })
})

it('Map Remote reaches an IPv6 destination and preserves its path and query', async () => {
  const targetPort = await origin()
  const server = await proxy({ mapRemote: [{ id: 'ipv6', enabled: true, url: 'http://source.invalid/*', targetUrl: `http://[::1]:${targetPort}/mapped?q=2` }] })
  expect(await get(server.listenerPort, 'http://source.invalid/original')).toEqual({ host: `[::1]:${targetPort}`, path: '/mapped?q=2' })
})

it('Compose reaches an IPv6 destination while live recording is paused', async () => {
  const targetPort = await origin()
  const server = await proxy()
  server.getCapture().setRecording(false)
  const result = await server.getRelay().executeStandalone({ method: 'GET', url: `http://[::1]:${targetPort}/compose`, headers: [] })
  expect(result.transaction.response?.status).toBe(200)
  expect(JSON.parse(Buffer.from(result.transaction.response?.body ?? '', 'base64').toString())).toEqual({ host: `[::1]:${targetPort}`, path: '/compose' })
})

it('does not reopen reverse listeners when rules change during shutdown', async () => {
  const server = await proxy({ reverseProxy: [{ id: 'reverse', enabled: true, listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: 80, tls: false }] })
  const manager = (server as unknown as { reverseProxy: { stopAll(): Promise<void>; listeners: Map<string, unknown>; operations: Promise<void> } }).reverseProxy
  const stopAll = manager.stopAll.bind(manager)
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const stopping = vi.spyOn(manager, 'stopAll').mockImplementationOnce(async () => { await barrier; await stopAll() })
  const stopped = server.stop()
  await vi.waitFor(() => expect(stopping).toHaveBeenCalled())
  server.setRules(createDefaultRules({ reverseProxy: [{ id: 'reverse', enabled: true, listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: 81, tls: false }] }))
  release()
  await stopped
  // Drain any configure operation queued by that rules change.
  await manager.operations
  expect(manager.listeners.size).toBe(0)
})
