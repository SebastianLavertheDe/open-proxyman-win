import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ request: vi.fn(), fromPartition: vi.fn() }))
vi.mock('electron', () => ({ net: { request: mocks.request }, session: { fromPartition: mocks.fromPartition } }))
class Request extends EventEmitter {
  abort = vi.fn()
  end = vi.fn()
}
class Response extends EventEmitter { statusCode = 200 }
const proxy = { enabled: true, host: 'proxy.test', port: 3128, protocol: 'http' as const, authentication: true, username: 'user', password: 'secret' }
let outbound: typeof import('../../src/main/outbound-request')['outboundRequest'], requests: Request[], order: string[]
let isolated: { closeAllConnections: ReturnType<typeof vi.fn>; clearAuthCache: ReturnType<typeof vi.fn>; setProxy: ReturnType<typeof vi.fn> }
beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  requests = []; order = []
  isolated = {
    closeAllConnections: vi.fn(async () => { order.push('close') }),
    clearAuthCache: vi.fn(async () => { order.push('clearAuth') }),
    setProxy: vi.fn(async () => { order.push('setProxy') })
  }
  mocks.fromPartition.mockReset().mockReturnValue(isolated)
  mocks.request.mockReset().mockImplementation(() => { order.push('request'); const req = new Request(); requests.push(req); return req })
  outbound = (await import('../../src/main/outbound-request')).outboundRequest
})
afterEach(() => vi.useRealTimers())
async function transport(index = 0): Promise<Request> {
  for (let turn = 0; turn < 20 && !requests[index]; turn++) await Promise.resolve()
  expect(requests[index]).toBeDefined()
  return requests[index]
}
function respond(req: Request, chunks: Buffer[] = [Buffer.from('ok')]): Response {
  const response = new Response()
  req.emit('response', response)
  for (const chunk of chunks) response.emit('data', chunk)
  response.emit('end')
  return response
}

describe('application outbound request boundaries', () => {
  it('never gives proxy credentials to an origin authentication challenge', async () => {
    const pending = outbound('https://example.test/', proxy), req = await transport()
    const origin = vi.fn(), challenge = vi.fn()
    req.emit('login', { isProxy: false }, origin)
    req.emit('login', { isProxy: true }, challenge)
    expect(origin).toHaveBeenCalledWith()
    expect(challenge).toHaveBeenCalledWith('user', 'secret')
    respond(req); await pending
  })
  it('supplies credentials only once per request even if the proxy repeatedly challenges', async () => {
    const first = outbound('http://example.test/', proxy), req = await transport()
    const challenge = vi.fn()
    req.emit('login', { isProxy: true }, challenge); req.emit('login', { isProxy: true }, challenge)
    expect(challenge.mock.calls).toEqual([['user', 'secret'], []])
    respond(req); await first
    const second = outbound('http://example.test/', proxy), next = await transport(1), retry = vi.fn()
    next.emit('login', { isProxy: true }, retry)
    expect(retry).toHaveBeenCalledWith('user', 'secret')
    respond(next); await second
  })
  it.each([{ ...proxy, authentication: false }, { ...proxy, enabled: false }, undefined])('does not provide credentials when proxy authentication is disabled: %j', async config => {
    const pending = outbound('http://example.test/', config), req = await transport(), challenge = vi.fn()
    req.emit('login', { isProxy: true }, challenge)
    expect(challenge).toHaveBeenCalledWith()
    respond(req); await pending
  })
  it('aborts after thirty seconds and permits a later request to reuse the pool', async () => {
    const pending = outbound('http://example.test/', proxy), failed = expect(pending).rejects.toThrow('Request timeout'), req = await transport()
    await vi.advanceTimersByTimeAsync(29_999)
    expect(req.abort).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1); await failed
    expect(req.abort).toHaveBeenCalledTimes(1)
    const next = outbound('http://example.test/', proxy), nextReq = await transport(1)
    respond(nextReq); await expect(next).resolves.toEqual({ status: 200, body: 'ok' })
    expect(vi.getTimerCount()).toBe(0)
  })
  it('clears the deadline on success and retains request method, headers, body and response status', async () => {
    const options = { method: 'POST' as const, headers: { 'x-test': 'yes' }, body: 'payload' }
    const pending = outbound('http://example.test/', proxy, options), req = await transport()
    expect(mocks.request).toHaveBeenCalledWith({ url: 'http://example.test/', session: isolated, redirect: 'follow', method: 'POST', headers: options.headers })
    expect(req.end).toHaveBeenCalledWith('payload')
    const response = new Response(); response.statusCode = 201; req.emit('response', response)
    response.emit('data', Buffer.from('你')); response.emit('data', Buffer.from('好')); response.emit('end')
    await expect(pending).resolves.toEqual({ status: 201, body: '你好' })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(req.abort).not.toHaveBeenCalled()
  })
  it.each(['request', 'response'])('clears timers and releases the pool after a %s error', async source => {
    const pending = outbound('http://example.test/', proxy), failed = expect(pending).rejects.toThrow('stream failed'), req = await transport()
    const response = new Response(); req.emit('response', response)
    ;(source === 'request' ? req : response).emit('error', new Error('stream failed'))
    await failed
    expect(vi.getTimerCount()).toBe(0)
    const next = outbound('http://example.test/', { ...proxy, port: 3129 }), nextReq = await transport(1)
    respond(nextReq); await expect(next).resolves.toEqual({ status: 200, body: 'ok' })
  })
  it('accepts exactly eight MiB across chunks', async () => {
    const pending = outbound('http://example.test/'), req = await transport()
    respond(req, [Buffer.alloc(4 * 1024 * 1024, 97), Buffer.alloc(4 * 1024 * 1024, 98)])
    const result = await pending
    expect(result.body.length).toBe(8 * 1024 * 1024)
    expect(result.body[0]).toBe('a'); expect(result.body.at(-1)).toBe('b')
    expect(req.abort).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('rejects and aborts eight MiB plus one byte, ignores late data and end, and serves the next request', async () => {
    const pending = outbound('http://example.test/', proxy), failed = expect(pending).rejects.toThrow('Response too large'), req = await transport()
    const response = new Response(); req.emit('response', response)
    response.emit('data', Buffer.alloc(8 * 1024 * 1024))
    response.emit('data', Buffer.from('x'))
    response.emit('data', Buffer.from('late')); response.emit('end')
    await failed
    expect(req.abort).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    const next = outbound('http://example.test/', proxy), nextReq = await transport(1)
    respond(nextReq); await expect(next).resolves.toEqual({ status: 200, body: 'ok' })
  })
  it('closes old connections and clears cached credentials before applying a changed proxy configuration', async () => {
    const first = outbound('http://example.test/', proxy), req = await transport()
    expect(order).toEqual(['close', 'clearAuth', 'setProxy', 'request'])
    expect(isolated.setProxy).toHaveBeenLastCalledWith({ mode: 'fixed_servers', proxyRules: 'http://proxy.test:3128', proxyBypassRules: '<-loopback>' })
    respond(req); await first
    order.length = 0
    const second = outbound('http://example.test/', { ...proxy, enabled: false }), next = await transport(1)
    expect(order).toEqual(['close', 'clearAuth', 'setProxy', 'request'])
    expect(isolated.setProxy).toHaveBeenLastCalledWith({ mode: 'direct' })
    respond(next); await second
  })
  it('rejects invalid schemes and proxy settings before creating sessions or opening a request', async () => {
    await expect(outbound('file:///secret.txt')).rejects.toThrow('Only HTTP/HTTPS')
    await expect(outbound('http://example.test/', { ...proxy, port: 0 })).rejects.toThrow('Invalid outbound proxy')
    await expect(outbound('http://example.test/', { ...proxy, host: 'https://proxy.test' })).rejects.toThrow('Invalid outbound proxy')
    expect(mocks.fromPartition).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })
  it('clears its timer if sending the request body throws synchronously', async () => {
    mocks.request.mockImplementationOnce(() => {
      const req = new Request(); requests.push(req)
      req.end.mockImplementationOnce(() => { throw new Error('send failed') })
      return req
    })
    await expect(outbound('http://example.test/', proxy)).rejects.toThrow('send failed')
    expect(vi.getTimerCount()).toBe(0)
    expect(requests[0].abort).toHaveBeenCalledTimes(1)
    const next = outbound('http://example.test/', proxy), req = await transport(1)
    respond(req); await expect(next).resolves.toEqual({ status: 200, body: 'ok' })
  })
})
