// breakpoint.ts: rule matching (host/path/method/scope dimensions) and the
// pending-map semantics (create/resolve/waitFor, early results, timeout
// pass-through).
import { describe, it, expect, vi } from 'vitest'
import { BreakpointManager, type BreakpointPatch } from '../../src/engine/breakpoint'
import type { BreakpointRule, PendingBreakpoint } from '@shared/protocol'

const rule = (overrides: Partial<BreakpointRule> = {}): BreakpointRule => ({
  id: 'bp-rule',
  enabled: true,
  url: '*',
  scope: 'both',
  ...overrides
})

const emitted: PendingBreakpoint[] = []
const makeManager = (rules: BreakpointRule[] = []): BreakpointManager => {
  emitted.length = 0
  const mgr = new BreakpointManager((p) => emitted.push(p))
  mgr.setRules(rules)
  return mgr
}

describe('BreakpointManager rule matching', () => {
  it('empty rule list never matches', () => {
    const mgr = makeManager([])
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeUndefined()
    expect(mgr.matchResponse('https://api.com/x', 'GET')).toBeUndefined()
  })

  it('scope=request rules only pause the request direction', () => {
    const mgr = makeManager([rule({ scope: 'request' })])
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeDefined()
    expect(mgr.matchResponse('https://api.com/x', 'GET')).toBeUndefined()
  })

  it('scope=response rules only pause the response direction', () => {
    const mgr = makeManager([rule({ scope: 'response' })])
    expect(mgr.matchResponse('https://api.com/x', 'GET')).toBeDefined()
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeUndefined()
  })

  it('scope=both matches both directions', () => {
    const mgr = makeManager([rule({ scope: 'both' })])
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeDefined()
    expect(mgr.matchResponse('https://api.com/x', 'GET')).toBeDefined()
  })

  it('method filter is case-insensitive; absent method matches any method', () => {
    const mgr = makeManager([rule({ method: 'post' })])
    expect(mgr.matchRequest('https://api.com/x', 'POST')).toBeDefined()
    expect(mgr.matchRequest('https://api.com/x', 'post')).toBeDefined()
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeUndefined()
    const anyMethod = makeManager([rule({ method: '  ' })]) // blank = any
    expect(anyMethod.matchRequest('https://api.com/x', 'DELETE')).toBeDefined()
  })

  it('url wildcard patterns: * matches, exact substring patterns are anchored', () => {
    const mgr = makeManager([rule({ url: 'https://api.com/private*' })])
    expect(mgr.matchRequest('https://api.com/private/users', 'GET')).toBeDefined()
    expect(mgr.matchRequest('https://api.com/public', 'GET')).toBeUndefined()
  })

  it('empty url pattern means * (match everything)', () => {
    const mgr = makeManager([rule({ url: '   ' })])
    expect(mgr.matchRequest('anything://any.host/whatever', 'GET')).toBeDefined()
  })

  it('isRegex rules are anchored to the full URL (trailing $ ends the match)', () => {
    const mgr = makeManager([rule({ url: '^https://safe\\.com/v1/.*', isRegex: true })])
    expect(mgr.matchRequest('https://safe.com/v1/users', 'GET')).toBeDefined()
    expect(mgr.matchRequest('https://safe.com/v2/users', 'GET')).toBeUndefined()
    expect(mgr.matchRequest('xhttps://safe.com/v1/users', 'GET')).toBeUndefined()
    // a pattern without trailing wildcard only matches URLs ending exactly there
    const strict = makeManager([rule({ url: '^https://safe\\.com/v1/', isRegex: true })])
    expect(strict.matchRequest('https://safe.com/v1/', 'GET')).toBeDefined()
    expect(strict.matchRequest('https://safe.com/v1/users', 'GET')).toBeUndefined()
  })

  it('disabled rules never match', () => {
    const mgr = makeManager([rule({ enabled: false })])
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeUndefined()
  })

  it('the enabled=false master switch (CLI `breakpoint off`) disables matching even for enabled rules', () => {
    const mgr = makeManager([rule()])
    mgr.enabled = false
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeUndefined()
    mgr.enabled = undefined
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeDefined()
  })

  it('setRules normalizes non-array input to an empty list', () => {
    const mgr = makeManager([])
    mgr.setRules(undefined as unknown as BreakpointRule[])
    expect(mgr.matchRequest('https://api.com/x', 'GET')).toBeUndefined()
  })

  it('the FIRST matching rule wins', () => {
    const mgr = makeManager([rule({ id: 'first', url: '*' }), rule({ id: 'second', url: 'https://specific.com/*' })])
    expect(mgr.matchRequest('https://specific.com/x', 'GET')?.id).toBe('first')
  })
})

describe('BreakpointManager pending map semantics', () => {
  it('createPending stores and emits the pending, ids are bp-1, bp-2, ...', () => {
    const mgr = makeManager()
    const p1 = mgr.createPending('t1', 'request', 'https://a.com/', 'GET', [])
    const p2 = mgr.createPending('t2', 'response', 'https://b.com/', 'GET', [], undefined, 200, 'OK')
    expect(p1.id).toBe('bp-1')
    expect(p2.id).toBe('bp-2')
    expect(emitted).toEqual([p1, p2])
    expect(mgr.getPending('bp-1')).toBe(p1)
    expect(mgr.listPending()).toEqual([p1, p2])
    expect(p2.status).toBe(200)
    expect(p2.statusMessage).toBe('OK')
    expect(p1.status).toBeUndefined()
  })

  it('createPending omits the body when none given', () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    expect('body' in p ? p.body : undefined).toBeUndefined()
    const p2 = mgr.createPending('t1', 'request', 'u', 'GET', [], Buffer.from('abc').toString('base64'))
    expect(p2.body).toBe(Buffer.from('abc').toString('base64'))
  })

  it('resolve() of an unknown pending id returns false', () => {
    const mgr = makeManager()
    expect(mgr.resolve('bp-nope', 'drop')).toBe(false)
  })

  it('resolve(execute) hands the patch to the waiting waitFor', async () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'https://a.com/', 'GET', [])
    const waiter = mgr.waitFor(p.id)
    const ok = mgr.resolve(p.id, 'execute', { status: 418, statusMessage: 'tea', headers: [{ name: 'X', value: 'y' }] })
    expect(ok).toBe(true)
    const patch: BreakpointPatch | null = await waiter
    expect(patch).toEqual({ status: 418, statusMessage: 'tea', headers: [{ name: 'X', value: 'y' }] })
    expect(mgr.getPending(p.id)).toBeUndefined() // removed from the map
  })

  it('resolve(drop) resolves the waiter with null', async () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    const waiter = mgr.waitFor(p.id)
    mgr.resolve(p.id, 'drop')
    await expect(waiter).resolves.toBeNull()
  })

  it('resolve(refuse) produces a refuse patch with 503/"Refused" defaults', async () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    const waiter = mgr.waitFor(p.id)
    mgr.resolve(p.id, 'refuse')
    await expect(waiter).resolves.toEqual({ refuse: true, statusCode: 503, statusMessage: 'Refused' })
  })

  it('resolve(refuse) honors custom statusCode/statusMessage', async () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    const waiter = mgr.waitFor(p.id)
    mgr.resolve(p.id, 'refuse', { statusCode: 429, statusMessage: 'slow down' })
    await expect(waiter).resolves.toEqual({ refuse: true, statusCode: 429, statusMessage: 'slow down' })
  })

  it('a resolve that arrives BEFORE waitFor parks the result (early-result map)', async () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    expect(mgr.resolve(p.id, 'execute', { body: Buffer.from('x') })).toBe(true)
    // the pending is gone from the map, but the result is parked
    expect(mgr.getPending(p.id)).toBeUndefined()
    await expect(mgr.waitFor(p.id)).resolves.toEqual({ body: Buffer.from('x') })
  })

  it('an early drop parks null and waitFor consumes it', async () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    mgr.resolve(p.id, 'drop')
    await expect(mgr.waitFor(p.id)).resolves.toBeNull()
  })

  it('resolve twice for the same id: second call returns false (already deleted)', () => {
    const mgr = makeManager()
    const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
    expect(mgr.resolve(p.id, 'drop')).toBe(true)
    expect(mgr.resolve(p.id, 'drop')).toBe(false)
  })

  it('createPending includes a createdAt timestamp', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1700000000000)
      const mgr = makeManager()
      const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
      expect(p.createdAt).toBe(1700000000000)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('BreakpointManager waitFor timeout', () => {
  it('an abandoned pending times out and passes the ORIGINAL traffic through (empty patch), cleaned from all maps', async () => {
    vi.useFakeTimers()
    try {
      const mgr = makeManager()
      const p = mgr.createPending('t1', 'request', 'https://a.com/', 'GET', [])
      const waiter = mgr.waitFor(p.id, 100)
      expect(mgr.getPending(p.id)).toBe(p) // still pending before the timeout
      vi.advanceTimersByTime(100)
      // empty patch = "execute with no modifications" = pass-through, NOT drop (null)
      await expect(waiter).resolves.toEqual({})
      expect(mgr.getPending(p.id)).toBeUndefined() // pending map cleaned
      expect(mgr.listPending()).toEqual([])
      // a late user resolve is rejected like any unknown id
      expect(mgr.resolve(p.id, 'drop')).toBe(false)
      expect(mgr.resolve(p.id, 'execute', { status: 500 })).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('the timeout is configurable via the manager (default 300s)', async () => {
    vi.useFakeTimers()
    try {
      const mgr = makeManager()
      expect(mgr.timeoutMs).toBe(300_000)
      mgr.timeoutMs = 50
      const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
      const waiter = mgr.waitFor(p.id)
      vi.advanceTimersByTime(49)
      let settled = false
      void waiter.then((v) => {
        settled = true
        expect(v).toEqual({})
      })
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a user resolve CANCELS the timeout (late resolve still wins)', async () => {
    vi.useFakeTimers()
    try {
      const mgr = makeManager()
      const p = mgr.createPending('t1', 'request', 'u', 'GET', [])
      const waiter = mgr.waitFor(p.id, 100)
      mgr.resolve(p.id, 'execute', { status: 200 })
      await expect(waiter).resolves.toEqual({ status: 200 })
      // advancing past the original timeout must not touch anything
      vi.advanceTimersByTime(5000)
      await expect(Promise.resolve()).resolves.toBeUndefined()
      expect(mgr.listPending()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})
