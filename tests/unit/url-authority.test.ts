import { describe, expect, it } from 'vitest'
import { formatHost, parseAuthority } from '../../src/shared/url'

describe('proxy authority parsing', () => {
  it.each([
    ['example.test', 443, 'example.test', 443],
    ['example.test:80', 443, 'example.test', 80],
    ['example.test:443', 80, 'example.test', 443],
    ['127.0.0.1:8080', 443, '127.0.0.1', 8080],
    ['[::1]:80', 443, '::1', 80],
    ['[::1]:443', 80, '::1', 443],
    ['[2001:db8::42]:9876', 443, '2001:db8::42', 9876],
    ['[::1]', 443, '::1', 443],
    ['::1', 443, '::1', 443]
  ])('parses %s with fallback port %s', (authority, fallback, host, port) => {
    expect(parseAuthority(authority as string, fallback as number)).toEqual({ host, port })
  })

  it.each([
    '',
    'user@example.test',
    'example.test/path',
    'example.test?q=1',
    'example.test:65536',
    'example.test:0',
    'bad host'
  ])('rejects invalid authority %j', (authority) => {
    expect(() => parseAuthority(authority, 443)).toThrow()
  })

  it.each([
    ['::1', '[::1]'],
    ['2001:db8::42', '[2001:db8::42]'],
    ['[::1]', '[::1]'],
    ['example.test', 'example.test']
  ])('formats host %s as %s', (host, expected) => {
    expect(formatHost(host)).toBe(expected)
  })
})
