import { describe, expect, it } from 'vitest'
import { parseRawRequest, serializeRawRequest } from '../../src/renderer/src/utils/composeRaw'

describe('Compose raw request', () => {
  it('round-trips a request without headers and preserves body whitespace', () => {
    const request = { method: 'POST', url: 'https://example.test/path', headers: [], body: '\nfirst\r\nsecond' }
    expect(parseRawRequest(serializeRawRequest(request))).toEqual(request)
  })

  it('accepts edited LF headers and values containing colons', () => {
    expect(parseRawRequest('GET https://example.test HTTP/1.1\nX-URL: https://other.test\n\n')).toEqual({
      method: 'GET', url: 'https://example.test', headers: [{ name: 'X-URL', value: 'https://other.test' }], body: ''
    })
  })

  it('rejects malformed headers rather than silently changing the request', () => {
    expect(parseRawRequest('GET https://example.test HTTP/1.1\ninvalid\n\n')).toBeNull()
  })
})
