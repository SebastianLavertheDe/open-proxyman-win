import { expect, it } from 'vitest'
import { redactMcpValue } from '../../src/main/mcp-tools'

it('redacts nested name/value payloads without bypassing object recursion', () => {
  const result = redactMcpValue({ headers: [{ name: 'Authorization', value: 'fixture-secret', metadata: { token: 'fixture-token' } }], values: [{ name: 'profile', value: { accessToken: 'fixture-token', public: 'keep' } }] })
  expect(JSON.stringify(result)).not.toContain('fixture-')
  expect(result).toMatchObject({ values: [{ value: { public: 'keep', accessToken: '[REDACTED]' } }] })
})

it('redacts websocket JSON and form credential aliases while retaining public fields', () => {
  const result = redactMcpValue({ url: 'wss://fixture.test/socket?accessToken=fixture-token&channel=1', frames: [{ data: Buffer.from('[{"name":"profile","value":{"password":"fixture-secret","public":"keep"}}]').toString('base64') }], body: Buffer.from('refreshToken=fixture-token&apiKey=fixture-key&channel=1').toString('base64') }) as any
  expect(result.url).toContain('wss://fixture.test/socket?')
  expect(result.url).not.toContain('fixture-token')
  const json = Buffer.from(result.frames[0].data, 'base64').toString()
  expect(json).not.toContain('fixture-secret')
  expect(json).toContain('keep')
  const form = new URLSearchParams(Buffer.from(result.body, 'base64').toString())
  expect(form.get('refreshToken')).toBe('[REDACTED]')
  expect(form.get('apiKey')).toBe('[REDACTED]')
  expect(form.get('channel')).toBe('1')
})
