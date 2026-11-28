// dns.ts TimedResolver: matchHostSimple override patterns, 60s cache TTL,
// IP-literal short-circuit, override loop guard. node:dns is mocked so no
// real lookups happen. The resolver keeps its cache per instance — every test
// constructs a fresh TimedResolver (plus setRules clears the cache).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { TimedResolver } from '../../src/engine/dns'
import type { Rules } from '@shared/protocol'

const mocks = vi.hoisted(() => ({ lookup: vi.fn() }))

vi.mock('node:dns', () => ({
  promises: { lookup: mocks.lookup }
}))

const lookup = mocks.lookup as ReturnType<typeof vi.fn>

const rulesWith = (dnsOverride: { host: string; ip: string }[]): Rules =>
  ({
    dnsOverride: dnsOverride.map((o, i) => ({ id: 'd' + i, enabled: true, ...o }))
  }) as unknown as Rules

const emptyRules = () => ({ dnsOverride: [] }) as unknown as Rules

describe('TimedResolver', () => {
  beforeEach(() => {
    lookup.mockReset()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000_000)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('short-circuits IPv4 literals without any DNS call', async () => {
    const r = new TimedResolver()
    const out = await r.resolve('127.0.0.1')
    expect(out).toEqual({ address: '127.0.0.1' })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('treats anything containing ":" as a literal too (IPv6)', async () => {
    const r = new TimedResolver()
    const out = await r.resolve('::1')
    expect(out.address).toBe('::1')
    expect(lookup).not.toHaveBeenCalled()
  })

  it('ip-literal validation is STRICT: 999.1.1.1 is not a literal and goes through DNS (fixed)', async () => {
    // FIXED: the old /^\d{1,3}(\.\d{1,3}){3}$/ check accepted any 1-3 digit
    // octets, so 999.1.1.1 was returned as a bogus "literal" without a lookup.
    // node:net's validators enforce 0-255 per octet and reject leading zeros.
    lookup.mockResolvedValue([{ address: '10.9.9.9', family: 4 }])
    const r = new TimedResolver()
    const out = await r.resolve('999.1.1.1')
    expect(out.address).toBe('10.9.9.9')
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup.mock.calls[0][0]).toBe('999.1.1.1')
    // same for out-of-range and zero-padded octets
    lookup.mockClear()
    lookup.mockResolvedValue([{ address: '10.9.9.10', family: 4 }])
    expect((await r.resolve('256.1.1.1')).address).toBe('10.9.9.10')
    expect((await r.resolve('1.2.3.04')).address).toBe('10.9.9.10')
    expect(lookup).toHaveBeenCalledTimes(2) // cached after the first lookup
  })

  it('well-formed IPv6 literals still short-circuit without any DNS call', async () => {
    const r = new TimedResolver()
    const out = await r.resolve('fe80::1')
    expect(out.address).toBe('fe80::1')
    expect(lookup).not.toHaveBeenCalled()
  })

  it('IP-valued overrides use the same strict validation', async () => {
    // an invalid override ip like 999.1.1.1 is treated as a domain name and
    // resolved through the system lookup instead of returned as an address
    lookup.mockResolvedValue([{ address: '10.9.9.11', family: 4 }])
    const r = new TimedResolver()
    r.setRules(rulesWith([{ host: 'spoofed.test', ip: '999.1.1.1' }]))
    const out = await r.resolve('spoofed.test')
    expect(out.address).toBe('10.9.9.11')
    expect(lookup.mock.calls[0][0]).toBe('999.1.1.1')
  })

  it('performs a system lookup, prefers IPv4 results and caches them', async () => {
    lookup.mockResolvedValue([{ address: 'fd00::1', family: 6 }, { address: '9.9.9.9', family: 4 }])
    const r = new TimedResolver()
    const first = await r.resolve('example.test')
    expect(first).toEqual({ address: '9.9.9.9' })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup.mock.calls[0][0]).toBe('example.test')
    const second = await r.resolve('example.test')
    expect(second).toEqual({ address: '9.9.9.9', cached: true })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('caches for 60s: cached at +59s, expired at exactly +60s (strict >)', async () => {
    lookup.mockResolvedValue([{ address: '10.1.2.3', family: 4 }])
    const r = new TimedResolver()
    await r.resolve('ttl.test')
    vi.setSystemTime(1_000_000 + 59_000)
    const fresh = await r.resolve('ttl.test')
    expect(fresh.cached).toBe(true)
    expect(lookup).toHaveBeenCalledTimes(1)
    vi.setSystemTime(1_000_000 + 60_000)
    const stale = await r.resolve('ttl.test')
    expect(stale.cached).toBeUndefined()
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('setRules clears the cache', async () => {
    lookup.mockResolvedValue([{ address: '10.0.0.1', family: 4 }])
    const r = new TimedResolver()
    await r.resolve('x.test')
    r.setRules(emptyRules())
    await r.resolve('x.test')
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('clearCache clears the cache', async () => {
    lookup.mockResolvedValue([{ address: '10.0.0.2', family: 4 }])
    const r = new TimedResolver()
    await r.resolve('y.test')
    r.clearCache()
    await r.resolve('y.test')
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('disabled or non-matching override entries are ignored', async () => {
    lookup.mockResolvedValue([{ address: '10.0.0.3', family: 4 }])
    const r = new TimedResolver()
    r.setRules({
      dnsOverride: [
        { id: 'a', enabled: false, host: 'example.test', ip: '1.1.1.1' },
        { id: 'b', enabled: true, host: 'other.test', ip: '2.2.2.2' }
      ]
    } as unknown as Rules)
    const out = await r.resolve('example.test')
    expect(out.address).toBe('10.0.0.3')
    expect(lookup).toHaveBeenCalled()
  })

  it('matchHostSimple via overrides: exact + case-insensitive + *.wildcard, but NOT ? or regex', async () => {
    lookup.mockResolvedValue([{ address: '10.0.0.4', family: 4 }])
    const r = new TimedResolver()
    r.setRules(
      rulesWith([
        { host: 'exact.test', ip: '1.2.3.4' },
        { host: 'CASE.test', ip: '5.6.7.8' },
        { host: '*.wild.test', ip: '9.10.11.12' }
      ])
    )
    expect((await r.resolve('exact.test')).address).toBe('1.2.3.4')
    expect((await r.resolve('case.test')).address).toBe('5.6.7.8')
    expect((await r.resolve('a.wild.test')).address).toBe('9.10.11.12')
    expect((await r.resolve('wild.test')).address).toBe('9.10.11.12') // base matches too
    // matchHostSimple has no '?' fallback (unlike rules.matchHost): abc.test stays DNS
    expect((await r.resolve('abc.test')).address).toBe('10.0.0.4')
  })

  it('host:port override patterns do NOT match the bare host (no port on DNS names)', async () => {
    lookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }])
    const r = new TimedResolver()
    r.setRules(rulesWith([{ host: 'example.test:8080', ip: '1.1.1.1' }]))
    const out = await r.resolve('example.test')
    expect(out.address).toBe('10.0.0.5') // not overridden
  })

  it('IP-valued overrides return immediately without DNS', async () => {
    const r = new TimedResolver()
    r.setRules(rulesWith([{ host: 'spoofed.test', ip: '192.0.2.7' }]))
    const out = await r.resolve('spoofed.test')
    expect(out).toEqual({ address: '192.0.2.7' })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('domain-valued overrides resolve the TARGET through normal DNS (overrides no longer apply to the target)', async () => {
    lookup.mockResolvedValue([{ address: '203.0.113.5', family: 4 }])
    const r = new TimedResolver()
    r.setRules(
      rulesWith([
        { host: 'alias.test', ip: 'target.test' },
        // would loop if overrides applied to the target: target.test -> alias.test
        { host: 'target.test', ip: 'alias.test' }
      ])
    )
    const out = await r.resolve('alias.test')
    expect(out.address).toBe('203.0.113.5')
    expect(lookup.mock.calls[0][0]).toBe('target.test') // systemLookup on the target name
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  // ROUND 11 (shared in-flight lookups): concurrent resolves of the same
  // override host are legitimate traffic, not a loop — they now share ONE
  // systemLookup promise and all succeed (the old inFlight Set misread the
  // second caller as re-entrancy and threw "loop detected", so only 1 of 5
  // concurrent resolves survived).
  it('coalesces concurrent override resolutions: 5 parallel resolves share one lookup, all succeed', async () => {
    // node:dns.promises.lookup is the mocked surface: resolve a PROMISE
    // (the callback-style mock never resolved, failing the shared lookup)
    lookup.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([{ address: '2.2.2.2', family: 4 }]), 20)
        })
    )
    const r = new TimedResolver()
    r.setRules(rulesWith([{ host: 'slow.test', ip: 'pivot.test' }]))
    const five = Promise.all([r.resolve('slow.test'), r.resolve('slow.test'), r.resolve('slow.test'), r.resolve('slow.test'), r.resolve('slow.test')])
    // fake timers: the 20ms lookup delay must actually elapse
    await vi.advanceTimersByTimeAsync(50)
    const results = await five
    expect(results).toHaveLength(5)
    expect(results.every((x) => x.address === '2.2.2.2')).toBe(true)
    // ONE shared systemLookup for 5 concurrent callers
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('throws a descriptive error when the system lookup fails', async () => {
    lookup.mockRejectedValue(new Error('EAI_AGAIN'))
    const r = new TimedResolver()
    await expect(r.resolve('dead.test')).rejects.toThrow(/^DNS lookup failed for dead\.test: EAI_AGAIN after \d+ms$/)
  })
})
