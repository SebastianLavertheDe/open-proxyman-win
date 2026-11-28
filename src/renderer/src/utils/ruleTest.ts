// Client-side rule matching for the "Test rules" affordance: mirrors the
// engine semantics (wildcard over the full URL, anchored regex).
import type { Rules } from '@shared/protocol'

export function wildcardToRegExp(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  try {
    return new RegExp('^' + re + '$', 'i')
  } catch {
    return /$a^/
  }
}

export function patternToRegExp(pattern: string, isRegex?: boolean): RegExp {
  const trimmed = pattern.trim()
  if (!trimmed) return wildcardToRegExp('*')
  if (isRegex) {
    try {
      return new RegExp('^(?:' + trimmed + ')$', 'i')
    } catch {
      return /$a^/
    }
  }
  return wildcardToRegExp(trimmed)
}

export function hostMatches(pattern: string, host: string, isRegex?: boolean): boolean {
  const p = pattern.trim()
  if (!p) return true
  if (isRegex) return patternToRegExp(p, true).test(host)
  const lp = p.toLowerCase()
  const lh = host.toLowerCase()
  if (lp === '*' || lp === lh) return true
  if (lp.startsWith('*.')) {
    const base = lp.slice(2)
    return lh === base || lh.endsWith('.' + base)
  }
  return wildcardToRegExp(lp).test(lh)
}

export interface RuleTestResult {
  matched: number
  total: number
  /** per-rule index hit flags, aligned with the editor's list order */
  hits: boolean[]
}

/** Evaluate which rules of the given target would fire for the test URL. */
export function testRules(
  target: string,
  rules: Rules,
  testUrl: string
): RuleTestResult {
  const request = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(https?:\/\/.*)$/i.exec(testUrl.trim())
  const method = request?.[1].toUpperCase() ?? 'GET'
  const url = request?.[2] ?? testUrl.trim()
  const scheme = /^(\w+):\/\//.exec(url)?.[1] ?? 'http'
  const host = /^(\w+):\/\/([^/:]+)(?::(\d+))?/.exec(url)?.[2] ?? ''
  const hits: boolean[] = []
  let matched = 0
  const hit = (v: boolean): void => {
    hits.push(v)
    if (v) matched++
  }

  const matchUrl = (pattern: string, isRegex?: boolean): boolean => patternToRegExp(pattern, isRegex).test(url)

  switch (target) {
    case 'sslProxyingList': {
      const list = rules.sslProxying
      list.forEach((r, i) => {
        const v = r.enabled && hostMatches(r.host, host) && (r.port === undefined || String(r.port) === (/:(\d+)/.exec(url)?.[1] ?? ''))
        hit(v)
        void i
      })
      break
    }
    case 'mapLocal':
      rules.mapLocal.forEach((r) => hit(r.enabled && (!r.method || r.method === '*' || r.method.toUpperCase() === method) && matchUrl(r.url, r.isRegex)))
      break
    case 'mapRemote':
      rules.mapRemote.forEach((r) => hit(r.enabled && matchUrl(r.url, r.isRegex)))
      break
    case 'blockList':
    case 'allowList':
      rules.blockAllow.filter((r) => r.kind === (target === 'blockList' ? 'block' : 'allow')).forEach((r) => hit(r.enabled && matchUrl(r.url, r.isRegex)))
      break
    case 'noCaching':
      rules.noCache.forEach((r) => hit(r.enabled && matchUrl(r.url, r.isRegex)))
      break
    case 'breakpoint':
      rules.breakpoints.forEach((r) => hit(r.enabled && matchUrl(r.url || '*', r.isRegex) && (!r.method || r.method.toUpperCase() === (/^(\w+)/.exec(url)?.[1] ?? '').toUpperCase())))
      break
    case 'networkConditions':
      rules.latency.forEach((r) => hit(r.enabled && hostMatches(r.host ?? '', host, r.hostIsRegex)))
      break
    case 'dnsOverride':
      rules.dnsOverride.forEach((r) => hit(r.enabled && hostMatches(r.host, host)))
      break
    case 'rewrite':
      rules.rewrite.forEach((r) => hit(r.enabled && matchUrl(r.url, r.isRegex)))
      break
    case 'redirect':
      rules.redirect.forEach((r) => hit(r.enabled && matchUrl(r.url, r.isRegex)))
      break
    case 'abort':
      rules.abort.forEach((r) => hit(r.enabled && matchUrl(r.url, r.isRegex)))
      break
    case 'clientTLS':
      rules.clientTLSIdentities.forEach((r) => hit(hostMatches(r.host, host)))
      break
    case 'reverseProxy':
    case 'externalProxy':
      return { matched: 0, total: 0, hits: [] }
  }
  return { matched, total: hits.length, hits }
}
