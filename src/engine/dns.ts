// DNS resolution with override rules + cache + timing.
import * as dns from 'node:dns'
import * as net from 'node:net'
import type { Rules } from '@shared/protocol'

interface CacheEntry {
  addresses: string[]
  expires: number
}

export class TimedResolver {
  private cache = new Map<string, CacheEntry>()
  private overrides: Rules | null = null
  /** shared in-flight system lookups: 5 concurrent resolves of one override
   * target share ONE lookup instead of being misread as an override loop */
  private pendingLookups = new Map<string, Promise<string>>()

  setRules(rules: Rules | null): void {
    this.overrides = rules
    this.cache.clear()
    this.pendingLookups.clear()
  }

  async resolve(host: string, chain?: Set<string>): Promise<{ address: string; cached?: boolean }> {
    if (net_isIp(host)) return { address: host }

    const override = this.overrides?.dnsOverride.find((r) => r.enabled && matchHostSimple(r.host, host))
    if (override) {
      // Proxyman DNS Spoofing semantics: the target may itself be another
      // domain name — resolve it through normal DNS (override rules no longer
      // apply to the target). Loop detection follows the CALL CHAIN, not
      // concurrency: concurrent resolves of the same host are legitimate.
      if (!net_isIp(override.ip)) {
        const visited = chain ?? new Set<string>()
        if (visited.has(host) || visited.has(override.ip)) {
          throw new Error(`DNS override loop detected: ${[...visited, host, '->', override.ip].join(' ')}`)
        }
        visited.add(host)
        return { address: await this.sharedLookup(override.ip) }
      }
      return { address: override.ip }
    }

    const cached = this.cache.get(host)
    const now = Date.now()
    if (cached && cached.expires > now) return { address: cached.addresses[0], cached: true }

    const address = await this.sharedLookup(host)
    this.cache.set(host, { addresses: [address], expires: now + 60_000 })
    return { address }
  }

  /** One systemLookup per host at a time; concurrent callers share the promise. */
  private sharedLookup(host: string): Promise<string> {
    const pending = this.pendingLookups.get(host)
    if (pending) return pending
    const lookup = this.systemLookup(host).finally(() => {
      this.pendingLookups.delete(host)
    })
    this.pendingLookups.set(host, lookup)
    return lookup
  }

  private async systemLookup(host: string): Promise<string> {
    const started = Date.now()
    try {
      const result = (await dns.promises.lookup(host, {
        family: 0,
        verbatim: true,
        all: true
      })) as unknown as { address: string; family: number }[] | { address: string; family: number }
      const addresses = Array.isArray(result) ? result.map((r) => r.address) : [result.address]
      if (addresses.length === 0) throw new Error('no addresses')
      // prefer IPv4 (fake-ip setups and IPv4-only local fixtures)
      const v4 = addresses.find((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a))
      return v4 ?? addresses[0]
    } catch (err) {
      throw new Error(`DNS lookup failed for ${host}: ${(err as Error).message} after ${Date.now() - started}ms`)
    }
  }

  clearCache(): void {
    this.cache.clear()
  }
}

function net_isIp(host: string): boolean {
  // strict literal validation (node:net): each IPv4 octet must be 0-255 with
  // no leading zeros; IPv6 must be structurally valid. Syntactically-invalid
  // strings like 999.1.1.1 fall through to the real DNS lookup path instead
  // of being returned as a bogus "literal" address.
  return net.isIPv4(host) || net.isIPv6(host)
}

function matchHostSimple(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase()
  const h = host.toLowerCase()
  if (!p) return false
  if (p === '*' || p === h) return true
  if (p.startsWith('*.')) {
    const base = p.slice(2)
    return h === base || h.endsWith('.' + base)
  }
  return false
}
