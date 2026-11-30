import { afterEach, describe, expect, it } from 'vitest'
import * as http2 from 'node:http2'
import * as http from 'node:http'
import { gzipSync } from 'node:zlib'
import type { AddressInfo } from 'node:net'
import { createH2ServerForConnection } from '../../src/engine/http2'
import { CaptureStore } from '../../src/engine/capture'
import { RulesEngine } from '../../src/engine/rules'
import { TimedResolver } from '../../src/engine/dns'
import type { Rules } from '../../src/shared/protocol'
import { closeUpstreamConnections } from '../../src/engine/connection-pool'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('HTTP/2 lifecycle regression timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function fixture(onStream: (stream: http2.ServerHttp2Stream) => void, settings?: http2.Settings) {
  const origin = http2.createServer({ settings })
  const originSessions = new Set<http2.ServerHttp2Session>()
  origin.on('session', (session) => {
    originSessions.add(session)
    session.on('error', () => undefined)
    session.once('close', () => originSessions.delete(session))
  })
  origin.on('stream', (stream) => { stream.on('error', () => undefined); stream.resume(); onStream(stream) })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
  const originPort = (origin.address() as AddressInfo).port
  const rules = new RulesEngine()
  const config = {
    sslProxying: [], sslProxyingWildcard: false, sslBypassHosts: [], bypassHosts: [],
    mapLocal: [], mapRemote: [], blockAllow: [], noCache: [], dnsOverride: [], reverseProxy: [], latency: [],
    externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
    clientTLSIdentities: [], breakpoints: [], scripts: [], rewrite: [], redirect: [], abort: [], h2cUpstream: true
  } satisfies Rules
  rules.setRules(config)
  const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
  const proxy = createH2ServerForConnection({ capture, rules, resolver: new TimedResolver(), ws: null, hooks: {} }, {})
  const proxySessions = new Set<http2.ServerHttp2Session>()
  proxy.on('session', (session) => {
    proxySessions.add(session)
    session.on('error', () => undefined)
    session.once('close', () => proxySessions.delete(session))
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const client = http2.connect(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`)
  client.on('error', () => undefined)
  cleanups.push(async () => {
    client.destroy()
    for (const session of proxySessions) session.destroy()
    for (const session of originSessions) session.destroy()
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => origin.close(() => resolve()))
    ])
  })
  const request = (path = '/', grpc = false, upload = false) => {
    const req = client.request({ ':method': grpc || upload ? 'POST' : 'GET', ':path': path, ':scheme': 'http', ':authority': `127.0.0.1:${originPort}`, ...(grpc ? { 'content-type': 'application/grpc' } : {}) })
    req.on('error', () => undefined)
    return req
  }
  return { request, originSessions, capture, rules, config }
}

describe('HTTP/2 upstream ownership and gRPC termination', () => {
  it('cancelling one shared-session stream preserves its sibling', async () => {
    const streams: http2.ServerHttp2Stream[] = []
    const f = await fixture((stream) => {
      streams.push(stream)
      stream.respond({ ':status': 200 })
      stream.write('chunk')
    })
    const first = f.request('/first')
    first.resume()
    first.end()
    await waitUntil(() => streams.length === 1)
    const second = f.request('/second')
    second.resume()
    let finished = false
    second.once('end', () => { finished = true })
    second.end()
    await waitUntil(() => streams.length === 2)
    expect(f.originSessions.size).toBe(1)
    first.close(http2.constants.NGHTTP2_CANCEL)
    await waitUntil(() => streams[0].destroyed)
    expect(streams[1].destroyed).toBe(false)
    streams[1].end('complete')
    await waitUntil(() => finished)
    expect(f.capture.list().find((t) => t.request.path === '/second')?.state).toBe('complete')
  })
  it('respects a small advertised stream concurrency limit', async () => {
    let received = 0
    const f = await fixture((stream) => {
      received++
      stream.respond({ ':status': 200 })
      setTimeout(() => stream.end('ok'), 20)
    }, { maxConcurrentStreams: 1 })
    const finished = Array.from({ length: 4 }, (_, i) => new Promise<void>((resolve, reject) => {
      const req = f.request('/concurrent-' + i)
      req.resume()
      req.once('end', resolve)
      req.once('error', reject)
      req.end()
    }))
    await Promise.all(finished)
    expect(received).toBe(4)
  })
  it('forwards gRPC error trailers and ends the downstream response', async () => {
    const f = await fixture((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '7', 'grpc-message': 'fixture-denied', 'x-metadata': ['one', 'two'] }))
      stream.end(Buffer.from([0, 0, 0, 0, 2, 79, 75]))
    })
    const req = f.request('/grpc', true)
    const chunks: Buffer[] = []
    let trailers: http2.IncomingHttpHeaders = {}
    let ended = false
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('trailers', (headers) => { trailers = headers })
    req.once('end', () => { ended = true })
    req.end(Buffer.from([0, 0, 0, 0, 1, 65]))
    await waitUntil(() => ended)
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 0, 0, 0, 2, 79, 75]))
    expect(trailers['grpc-status']).toBe('7')
    expect(trailers['grpc-message']).toBe('fixture-denied')
    expect(trailers['x-metadata']).toBe('one, two')
    expect(f.originSessions.size).toBe(1)
  })

  it.each([false, true])('forwards oversized gRPC messages intact while skipping only their inspection (gzip=%s)', async compressed => {
    const large = Buffer.alloc(16 * 1024 * 1024 + 1, 65)
    const payload = compressed ? gzipSync(large) : large
    const header = Buffer.alloc(5)
    header[0] = compressed ? 1 : 0
    header.writeUInt32BE(payload.length, 1)
    const next = Buffer.from([0, 0, 0, 0, 2, 79, 75])
    const wire = Buffer.concat([header, payload, next])
    const f = await fixture(stream => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' })
      stream.end(wire)
    })
    const req = f.request('/large-grpc', true)
    const chunks: Buffer[] = []
    const complete = new Promise<void>((resolve, reject) => {
      req.on('data', chunk => chunks.push(chunk))
      req.once('end', resolve)
      req.once('error', reject)
    })
    req.end(Buffer.from([0, 0, 0, 0, 1, 65]))
    await complete
    expect(Buffer.concat(chunks).equals(wire)).toBe(true)
    const captured = f.capture.list()[0]
    expect(captured.state).toBe('complete')
    expect(captured.grpcMessages?.filter(message => message.direction === 'receive').map(message => message.data)).toEqual([Buffer.from('OK').toString('base64')])
    expect(captured.notes).toContain(compressed ? 'gRPC decoded message exceeds 16 MiB inspection limit' : 'gRPC message exceeds 16 MiB inspection limit')
  })

  it('forwards an oversized gRPC upload intact and resumes send-message inspection after it', async () => {
    const large = Buffer.alloc(16 * 1024 * 1024 + 1, 66)
    const header = Buffer.alloc(5)
    header.writeUInt32BE(large.length, 1)
    const wire = Buffer.concat([header, large, Buffer.from([0, 0, 0, 0, 2, 79, 75])])
    const uploaded: Buffer[] = []
    const f = await fixture(stream => {
      stream.on('data', chunk => uploaded.push(chunk))
      stream.once('end', () => { stream.respond({ ':status': 200, 'content-type': 'application/grpc' }); stream.end() })
    })
    const req = f.request('/large-grpc-upload', true)
    req.resume()
    const complete = new Promise<void>((resolve, reject) => { req.once('end', resolve); req.once('error', reject) })
    req.end(wire)
    await complete
    expect(Buffer.concat(uploaded).equals(wire)).toBe(true)
    const captured = f.capture.list()[0]
    expect(captured.state).toBe('complete')
    expect(captured.grpcMessages?.filter(message => message.direction === 'send').map(message => message.data)).toEqual([Buffer.from('OK').toString('base64')])
    expect(captured.notes).toContain('gRPC message exceeds 16 MiB inspection limit')
  })

  it('reuses successful upstream sessions and releases them on shutdown', async () => {
    const f = await fixture((stream) => { stream.respond({ ':status': 200 }); stream.end('ok') })
    for (let i = 0; i < 5; i++) {
      const req = f.request()
      let ended = false
      req.resume()
      req.once('end', () => { ended = true })
      req.end()
      await waitUntil(() => ended)
    }
    expect(f.originSessions.size).toBe(1)
    closeUpstreamConnections()
    await waitUntil(() => f.originSessions.size === 0)
    expect(f.capture.list().filter((t) => t.state === 'complete')).toHaveLength(5)
  })

  it('forwards ordinary uploads before END_STREAM and charges capture while receiving', async () => {
    let received = 0
    const f = await fixture((stream) => {
      stream.on('data', (chunk) => { received += chunk.length })
      stream.once('end', () => { stream.respond({ ':status': 200 }); stream.end('ok') })
    })
    const req = f.request('/upload', false, true)
    req.resume()
    req.write(Buffer.alloc(64 * 1024, 65))
    await waitUntil(() => received === 64 * 1024)
    expect(f.capture.list()[0].request.bodySize).toBe(64 * 1024)
    const store = f.capture as unknown as { rawBudget: number }
    expect(store.rawBudget).toBeGreaterThanOrEqual(64 * 1024)
    req.end()
    await waitUntil(() => f.capture.list()[0].state === 'complete')
    expect(Buffer.from(f.capture.list()[0].request.body!, 'base64')).toEqual(Buffer.alloc(64 * 1024, 65))
  })

  it.each([false, true])('cancels the upstream when a client abandons a live stream (grpc=%s)', async (grpc) => {
    let originStream: http2.ServerHttp2Stream | undefined
    const f = await fixture((stream) => {
      originStream = stream
      stream.respond({ ':status': 200, 'content-type': grpc ? 'application/grpc' : 'text/plain' })
      stream.write(grpc ? Buffer.from([0, 0, 0, 0, 1, 65]) : 'chunk')
    })
    const req = f.request('/cancel', grpc)
    let received = false
    req.once('data', () => { received = true; req.close(http2.constants.NGHTTP2_CANCEL) })
    if (grpc) req.write(Buffer.from([0, 0, 0, 0, 1, 66]))
    else req.end()
    await waitUntil(() => received && !!originStream?.destroyed && f.originSessions.size === 0)
    expect(f.capture.list()[0].state).toBe('failure')
  })

  it('cancels requests while still waiting for upstream response headers', async () => {
    let originStream: http2.ServerHttp2Stream | undefined
    const f = await fixture((stream) => { originStream = stream })
    const req = f.request('/waiting')
    req.end()
    await waitUntil(() => !!originStream)
    req.close(http2.constants.NGHTTP2_CANCEL)
    await waitUntil(() => !!originStream?.destroyed && f.originSessions.size === 0)
    expect(f.capture.list()[0].state).toBe('failure')
  })

  it('also cancels an HTTP/1 upstream selected by the h2 relay', async () => {
    let response: http.ServerResponse | undefined
    const origin = http.createServer((_req, res) => { response = res; res.write('chunk') })
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => { origin.closeAllConnections(); origin.close(() => resolve()) }))
    const f = await fixture(() => undefined)
    f.rules.setRules({ ...f.config, h2cUpstream: false, mapRemote: [{ id: 'http1', enabled: true, url: '*', targetUrl: `http://127.0.0.1:${(origin.address() as AddressInfo).port}` }] })
    const req = f.request('/http1')
    req.once('data', () => req.close(http2.constants.NGHTTP2_CANCEL))
    req.end()
    await waitUntil(() => !!response?.destroyed)
    expect(f.capture.list()[0].state).toBe('failure')
  })
})
