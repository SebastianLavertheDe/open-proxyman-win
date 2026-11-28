import { describe, expect, it } from 'vitest'
import type { Transaction } from '../../src/shared/protocol'
import { responseDisplay } from '../../src/renderer/src/utils/responseDisplay'

const request = (patch: Partial<Transaction> = {}): Transaction => ({
  id: 'request', seq: 1, startedAt: 1, state: 'complete',
  request: { method: 'GET', scheme: 'https', host: 'example.test', path: '/', httpVersion: '1.1', headers: [], bodySize: 0 }, ...patch
})
describe('response panel states', () => {
  it('identifies CONNECT 200 as a tunnel without claiming SSL proxying is disabled', () => {
    const transaction = request()
    transaction.request.method = 'CONNECT'
    transaction.response = { status: 200, httpVersion: '1.1', headers: [], bodySize: 0 }
    expect(responseDisplay(transaction)).toBe('connection')
  })
  it('displays decrypted content while an HTTPS response is still streaming', () => {
    expect(responseDisplay(request({ state: 'active', response: { status: 200, httpVersion: '1.1', headers: [], body: btoa('event: update\n'), bodySize: 14, incomplete: true } }))).toBe('response')
  })
  it('shows waiting for an HTTPS request that has not received response headers', () => {
    expect(responseDisplay(request({ state: 'active' }))).toBe('waiting')
  })
  it('keeps empty successful responses as normal responses', () => {
    expect(responseDisplay(request({ response: { status: 204, httpVersion: '1.1', headers: [], bodySize: 0 } }))).toBe('response')
  })
  it('distinguishes a failed request from an imported request without a saved response', () => {
    expect(responseDisplay(request({ state: 'failure', error: 'connection reset' }))).toBe('failed')
    expect(responseDisplay(request())).toBe('unavailable')
  })
})
