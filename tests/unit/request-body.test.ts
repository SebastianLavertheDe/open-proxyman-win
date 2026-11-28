import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { CaptureStore } from '../../src/engine/capture'
import { captureRequestStream, readRequestForTools } from '../../src/engine/request-body'

const fixture = () => {
  const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} })
  const transaction = capture.createTransaction({ scheme: 'http', request: { method: 'POST', path: '/', host: 'fixture.invalid', scheme: 'http', httpVersion: '1.1', headers: [], bodySize: 0 } })
  return { capture, transaction }
}
describe('request-body resource bounds', () => {
  it('releases the tee and drains the client when the upstream closes early', async () => {
    const { capture, transaction } = fixture()
    const source = new PassThrough()
    const output = captureRequestStream(source, capture, transaction.id)
    source.write('captured')
    const closed = once(output, 'close')
    output.destroy()
    await closed
    const ended = once(source, 'end')
    source.end('remaining upload')
    await ended
    expect(Buffer.from(transaction.request.body!, 'base64').toString()).toBe('captured')
  })
  it('forwards large bodies completely while keeping a charged capture prefix', async () => {
    const { capture, transaction } = fixture()
    const source = new PassThrough()
    const output = captureRequestStream(source, capture, transaction.id)
    let received = 0
    const done = (async () => { for await (const chunk of output) received += chunk.length })()
    source.end(Buffer.alloc(10 * 1024 * 1024, 65))
    await done
    expect(received).toBe(10 * 1024 * 1024)
    expect(transaction.request.bodySize).toBe(received)
    expect(Buffer.from(transaction.request.body!, 'base64')).toHaveLength(received)
  })
  it('rejects oversized body-tool buffers and can serve the next request', async () => {
    const { capture, transaction } = fixture()
    const source = new PassThrough()
    const lifetime = new EventEmitter()
    const pending = readRequestForTools(source, capture, transaction.id, lifetime)
    source.end(Buffer.alloc(33 * 1024 * 1024))
    await expect(pending).rejects.toThrow('buffer limit')
    lifetime.emit('close')
    const next = new PassThrough()
    const read = readRequestForTools(next, capture, transaction.id, lifetime)
    next.end('ok')
    expect((await read).toString()).toBe('ok')
    lifetime.emit('close')
  })
})
