// access-control.ts: IP normalization, loopback detection, verdict decision table.
import { describe, it, expect } from 'vitest'
import { normalizeIp, isLoopbackAddress, sameIp, accessControlVerdict } from '../../src/engine/access-control'
import type { AccessControlConfig } from '@shared/protocol'

const cfg = (mode: AccessControlConfig['mode'], entries: AccessControlConfig['entries'] = []): AccessControlConfig => ({
  mode,
  entries
})

describe('normalizeIp', () => {
  it('keeps plain IPv4 as-is (lowercased, trimmed)', () => {
    expect(normalizeIp('192.168.1.10')).toBe('192.168.1.10')
    expect(normalizeIp(' 10.0.0.1 ')).toBe('10.0.0.1')
    expect(normalizeIp('FE80::1')).toBe('fe80::1')
  })

  it('strips IPv6 brackets (and the mapped prefix after them)', () => {
    expect(normalizeIp('[::1]')).toBe('::1')
    expect(normalizeIp('[::ffff:10.0.0.9]')).toBe('10.0.0.9')
  })

  it('strips the zone index (%eth0)', () => {
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1')
    expect(normalizeIp('fe80::1%12')).toBe('fe80::1')
  })

  it('strips the ::ffff: IPv4-mapped prefix', () => {
    expect(normalizeIp('::ffff:192.168.0.1')).toBe('192.168.0.1')
    expect(normalizeIp('::FFFF:192.168.0.1')).toBe('192.168.0.1')
  })

  it('combines brackets + zone + mapped prefix', () => {
    expect(normalizeIp('[::ffff:10.1.2.3%eth0]')).toBe('10.1.2.3')
  })

  it('never throws: undefined/null become empty string', () => {
    expect(normalizeIp(undefined as unknown as string)).toBe('')
    expect(normalizeIp(null as unknown as string)).toBe('')
    expect(normalizeIp('')).toBe('')
  })
})

describe('isLoopbackAddress', () => {
  it('accepts 127.0.0.0/8', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('127.255.0.9')).toBe(true)
    expect(isLoopbackAddress('127.1')).toBe(true) // startsWith('127.') — documented lenient match
  })

  it('accepts ::1, [::1], localhost (any case)', () => {
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('[::1]')).toBe(true)
    expect(isLoopbackAddress('localhost')).toBe(true)
    expect(isLoopbackAddress('LocalHost')).toBe(true)
  })

  it('accepts IPv4-mapped loopback after normalization', () => {
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
  })

  it('rejects non-loopback addresses', () => {
    expect(isLoopbackAddress('192.168.1.5')).toBe(false)
    expect(isLoopbackAddress('::2')).toBe(false)
    expect(isLoopbackAddress('0.0.0.0')).toBe(false)
    expect(isLoopbackAddress('example.com')).toBe(false)
    expect(isLoopbackAddress('')).toBe(false)
  })
})

describe('sameIp', () => {
  it('compares after normalization on both sides', () => {
    expect(sameIp('::ffff:10.0.0.1', '10.0.0.1')).toBe(true)
    expect(sameIp('[::1]', '::1')).toBe(true)
    expect(sameIp('10.0.0.1', '10.0.0.2')).toBe(false)
  })
})

describe('accessControlVerdict (decision table)', () => {
  it('undefined config defaults to allowAll', () => {
    expect(accessControlVerdict(undefined, '8.8.8.8')).toBe('allow')
  })

  it('allowAll allows everything, including remote IPs', () => {
    expect(accessControlVerdict(cfg('allowAll'), '203.0.113.9')).toBe('allow')
    expect(accessControlVerdict(cfg('allowAll'), '127.0.0.1')).toBe('allow')
  })

  it('disallowAll denies remote but ALWAYS allows loopback', () => {
    expect(accessControlVerdict(cfg('disallowAll'), '10.9.8.7')).toBe('deny')
    expect(accessControlVerdict(cfg('disallowAll'), '127.0.0.1')).toBe('allow')
    expect(accessControlVerdict(cfg('disallowAll'), 'localhost')).toBe('allow')
    expect(accessControlVerdict(cfg('disallowAll'), '::1')).toBe('allow')
  })

  it('allowList: enabled + normalized-match entry allows', () => {
    const c = cfg('allowList', [
      { id: 'e1', ip: '::ffff:10.1.1.1', enabled: true },
      { id: 'e2', ip: '192.168.1.20', enabled: true }
    ])
    expect(accessControlVerdict(c, '10.1.1.1')).toBe('allow') // mapped-prefix normalized
    expect(accessControlVerdict(c, '[192.168.1.20]')).toBe('allow')
    expect(accessControlVerdict(c, '10.1.1.2')).toBe('deny')
  })

  it('allowList: disabled entries do not count', () => {
    const c = cfg('allowList', [{ id: 'e1', ip: '10.0.0.5', enabled: false }])
    expect(accessControlVerdict(c, '10.0.0.5')).toBe('deny')
  })

  it('allowList: loopback bypasses the list entirely', () => {
    const c = cfg('allowList', [{ id: 'e1', ip: '10.0.0.5', enabled: true }])
    expect(accessControlVerdict(c, '127.0.0.1')).toBe('allow')
  })

  it('allowList with non-array entries denies all remotes (defensive default)', () => {
    const bad = { mode: 'allowList', entries: undefined } as unknown as AccessControlConfig
    expect(accessControlVerdict(bad, '10.0.0.9')).toBe('deny')
  })

  it('prompt mode: loopback allowed, remote yields prompt', () => {
    expect(accessControlVerdict(cfg('prompt'), '10.0.0.3')).toBe('prompt')
    expect(accessControlVerdict(cfg('prompt'), 'localhost')).toBe('allow')
  })

  it('unknown mode falls through to prompt for remote hosts', () => {
    const weird = { mode: 'banana', entries: [] } as unknown as AccessControlConfig
    expect(accessControlVerdict(weird, '1.2.3.4')).toBe('prompt')
    expect(accessControlVerdict(weird, '127.0.0.1')).toBe('allow')
  })
})
