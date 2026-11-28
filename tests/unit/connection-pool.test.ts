import { afterEach, describe, expect, it, vi } from 'vitest'
import * as http from 'node:http'
import { Readable } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { RulesEngine } from '../../src/engine/rules'
import { TimedResolver } from '../../src/engine/dns'
import { openUpstreamStream } from '../../src/engine/upstream'
import { closeUpstreamConnections } from '../../src/engine/connection-pool'

afterEach(() => closeUpstreamConnections())
describe('upstream HTTP connection ownership', () => {
  it('keeps old-config streams alive until completion or explicit shutdown', async () => {
    let liveResponse: http.ServerResponse | undefined
    const origin = http.createServer((req, res) => {
      if (req.url === '/live') { liveResponse = res; res.write('chunk') }
      else res.end('ok')
    })
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const rules = new RulesEngine()
    const deps = { rules, resolver: new TimedResolver() }
    const request = (urlPath: string) => openUpstreamStream(deps, { method: 'GET', scheme: 'http', host: '127.0.0.1', port: (origin.address() as AddressInfo).port, path: urlPath, headers: [], body: Buffer.alloc(0) }, null)
    try {
      const live = await request('/live')
      live.stream.on('error', () => undefined)
      live.stream.resume()
      rules.setRules({ clientTLSIdentities: [] } as never)
      const next = await request('/next')
      for await (const _ of next.stream) { /* consume response */ }
      expect(liveResponse?.destroyed).toBe(false)
      closeUpstreamConnections()
      await vi.waitFor(() => expect(liveResponse?.destroyed).toBe(true))
    } finally {
      closeUpstreamConnections()
      origin.closeAllConnections()
      await new Promise<void>((resolve) => origin.close(() => resolve()))
    }
  })
  it('keeps streamed uploads intact when an h2c probe falls back to HTTP/1', async () => {
    const expected = Buffer.alloc(512 * 1024, 65)
    let received = Buffer.alloc(0)
    const origin = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => { received = Buffer.concat(chunks); res.end('ok') })
    })
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const rules = new RulesEngine()
    rules.setRules({ h2cUpstream: true, clientTLSIdentities: [] } as never)
    try {
      const response = await openUpstreamStream({ rules, resolver: new TimedResolver() }, {
        method: 'POST', scheme: 'http', host: '127.0.0.1', port: (origin.address() as AddressInfo).port,
        path: '/', headers: [], body: Readable.from([expected])
      }, null)
      for await (const _ of response.stream) { /* consume response */ }
      expect(received).toEqual(expected)
    } finally {
      closeUpstreamConnections()
      origin.closeAllConnections()
      await new Promise<void>((resolve) => origin.close(() => resolve()))
    }
  })
  it('reuses connections and refreshes the pool when configuration changes', async () => {
    let connections = 0
    const origin = http.createServer((_req, res) => res.end('ok'))
    origin.on('connection', () => connections++)
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const rules = new RulesEngine()
    const deps = { rules, resolver: new TimedResolver() }
    const port = (origin.address() as AddressInfo).port
    const request = async (): Promise<void> => {
      const response = await openUpstreamStream(deps, { method: 'GET', scheme: 'http', host: '127.0.0.1', port, path: '/', headers: [], body: Buffer.alloc(0) }, null)
      for await (const _ of response.stream) { /* consume response */ }
    }
    try {
      for (let i = 0; i < 20; i++) await request()
      expect(connections).toBe(1)
      closeUpstreamConnections()
      await request()
      expect(connections).toBe(2)
      rules.setRules({ clientTLSIdentities: [] } as never)
      await request()
      expect(connections).toBe(3)
    } finally {
      closeUpstreamConnections()
      origin.closeAllConnections()
      await new Promise<void>((resolve) => origin.close(() => resolve()))
    }
  })
})
