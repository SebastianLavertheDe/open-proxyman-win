import { matchesRequestRule } from './rule-match'
import { formatHost } from '../shared/url'
// Rule matching engine: SSL proxying decisions, map local/remote, block/allow,
// no-cache, DNS override, latency conditions, rewrite/redirect/abort.
import type {
  Rules,
  SSLProxyRule,
  MapLocalRule,
  MapRemoteRule,
  BlockAllowRule,
  LatencyCondition,
  HeaderEntry,
  RedirectRule,
  AbortRule,
  RewriteRule,
  RewriteAction
} from '@shared/protocol'

export function wildcardToRegExp(pattern: string): RegExp {
  // Supports: *.example.com, example.com/path*, *substring*
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') re += '.*'
    else if (c === '?' ) re += '.'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  try {
    return new RegExp('^' + re + '$', 'i')
  } catch {
    return /$a^/
  }
}

/**
 * Pattern cache shared by all matchers. Keyed by pattern+mode; compiled
 * regexes are reused across requests (setRules clears the cache).
 */
const patternCache = new Map<string, RegExp>()

export function urlPatternToRegExp(pattern: string, isRegex?: boolean): RegExp {
  const trimmed = pattern.trim()
  const key = (isRegex ? 're:' : 'wc:') + trimmed
  const cached = patternCache.get(key)
  if (cached) return cached
  let re: RegExp
  if (isRegex) {
    try {
      // Proxyman semantics: the regex must match the whole URL (anchored)
      re = new RegExp('^(?:' + trimmed + ')$', 'i')
    } catch {
      re = /$a^/
    }
  } else {
    re = wildcardToRegExp(trimmed || '*')
  }
  if (patternCache.size > 2000) patternCache.clear()
  patternCache.set(key, re)
  return re
}

/** Clear the compiled-pattern cache (call when rules change). */
export function clearPatternCache(): void {
  patternCache.clear()
}

export function matchHost(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase()
  const h = host.toLowerCase()
  if (!p) return false
  if (p === '*' || p === h) return true
  if (p.startsWith('*.')) {
    const base = p.slice(2)
    return h === base || h.endsWith('.' + base)
  }
  return wildcardToRegExp(p).test(h)
}

export interface UrlMatchInput {
  body?: Uint8Array
  scheme: string
  method: string
  host: string
  port?: number
  path: string
}

export function fullUrl(m: UrlMatchInput): string {
  const portPart = m.port && !isDefaultPort(m.scheme, m.port) ? ':' + m.port : ''
  return `${m.scheme}://${formatHost(m.host)}${portPart}${m.path}`
}

function isDefaultPort(scheme: string, port: number): boolean {
  return (scheme === 'https' || scheme === 'wss') && port === 443 ||
    (scheme === 'http' || scheme === 'ws') && port === 80
}

export interface RewriteRequestResult {
  headers: HeaderEntry[]
  body: Buffer
  /** updated request URL when a query-param action applied */
  url?: string
  changed: boolean
}

export interface RewriteResponseResult {
  status: number
  statusMessage: string
  headers: HeaderEntry[]
  body: Buffer
  changed: boolean
}

export class RulesEngine {
  private rules: Rules | null = null

  setRules(rules: Rules): void {
    this.rules = rules
    clearPatternCache()
  }

  getRules(): Rules | null {
    return this.rules
  }

  /**
   * Should we MITM this CONNECT target?
   * `clientProcess` is accepted for parity with the relay call sites but no
   * longer widens matching: client-tagged rules (`client` = provenance from
   * the "enable SSL" quick action) are scoped by their host/port like every
   * other rule. A real "all domains" rule is expressed as host '*'.
   */
  shouldIntercept(host: string, port: number, clientProcess?: string): boolean {
    const r = this.rules
    if (!r) return false
    if (r.sslProxyingEnabled === false || r.toolToggles?.sslProxying === false) return false
    if (clientProcess && r.sslBypassApps?.some(app => !r.sslBypassDisabledApps?.includes(app) && app.toLowerCase() === clientProcess.toLowerCase())) return false
    const bypass = r.sslBypassHosts.some((h) => !r.sslBypassDisabledHosts?.includes(h) && matchHost(h, host))
    if (bypass) return false
    if (clientProcess && r.sslProxyingApps?.some((app) => app.toLowerCase() === clientProcess.toLowerCase())) return true
    // Explicit rules take precedence (client tag is metadata, not a wildcard:
    // the old matchHost('*', host) fallback ignored the rule's host dimension
    // and silently decrypted every host the client connected to)
    const matching = r.sslProxying.find((x) => x.enabled && matchHost(x.host, host) && (x.port === undefined || x.port === port))
    if (matching) return true
    if (r.sslProxyingWildcard) return true
    return false
  }

  findMapLocal(m: UrlMatchInput): MapLocalRule | undefined {
    if (this.rules?.toolToggles?.mapLocal === false) return undefined
    return this.rules?.mapLocal.find((x) => x.enabled && matchesRequestRule(x, fullUrl(m), m.method, m.body))
  }

  findMapRemote(m: UrlMatchInput): MapRemoteRule | undefined {
    if (this.rules?.toolToggles?.mapRemote === false) return undefined
    return this.rules?.mapRemote.find((x) => x.enabled && matchesRequestRule(x, fullUrl(m), m.method, m.body))
  }

  findRedirect(m: UrlMatchInput): RedirectRule | undefined {
    return this.rules?.redirect?.find((x) => x.enabled && urlPatternToRegExp(x.url, x.isRegex).test(fullUrl(m)))
  }

  findAbort(m: UrlMatchInput): AbortRule | undefined {
    return this.rules?.abort?.find((x) => x.enabled && urlPatternToRegExp(x.url, x.isRegex).test(fullUrl(m)))
  }

  /** All enabled rewrite rules whose URL pattern matches (first match wins per Proxyman order). */
  findRewriteRules(m: UrlMatchInput): RewriteRule[] {
    return (this.rules?.rewrite ?? []).filter((x) => x.enabled && urlPatternToRegExp(x.url, x.isRegex).test(fullUrl(m)))
  }

  /** True when the response must be fully buffered before write-back. */
  needsResponseBuffering(m: UrlMatchInput): boolean {
    const rules = this.findRewriteRules(m)
    for (const r of rules) {
      if (r.actions.some((a) => a.type.startsWith('response-'))) return true
    }
    return false
  }

  /**
   * True only when a response-direction rewrite action touches the BODY
   * (the only actions that genuinely require full buffering). Header/status
   * rewrites can be applied to the response head while the body streams
   * through — buffering a 500 MiB download just to set one header truncated
   * it at the capture cap.
   */
  needsResponseBodyBuffering(m: UrlMatchInput): boolean {
    const rules = this.findRewriteRules(m)
    for (const r of rules) {
      if (r.actions.some((a) => a.type.startsWith('response-body-'))) return true
    }
    return false
  }

  /** True when response rewrite rules exist but none of them touch the body. */
  hasHeaderOnlyResponseRewrite(m: UrlMatchInput): boolean {
    return !this.needsResponseBodyBuffering(m) && this.findRewriteRules(m).some((r) => r.actions.some((a) => a.type.startsWith('response-')))
  }

  /** True when the request must be fully buffered (any request-direction rewrite action). */
  needsRequestBuffering(m: UrlMatchInput): boolean {
    const rules = this.findRewriteRules(m)
    for (const r of rules) {
      if (r.actions.some((a) => a.type.startsWith('request-'))) return true
    }
    return false
  }

  needsOperationBuffering(m: UrlMatchInput): boolean {
    const rules = this.rules
    if (!rules) return false
    const entries = [...rules.mapLocal, ...rules.mapRemote, ...rules.blockAllow, ...rules.noCache, ...rules.scripts, ...rules.breakpoints]
    return entries.some(x => x.enabled && x.graphqlQueryName && matchesRequestRule(x, fullUrl(m), m.method, undefined, true))
  }

  isBlocked(m: UrlMatchInput): BlockAllowRule | undefined {
    const list = this.rules?.blockAllow ?? []
    const blockHit = this.rules?.toolToggles?.blockList === false ? undefined : list.find((x) => x.enabled && x.kind === 'block' && x.action !== 'hideOnly' && matchesRequestRule(x, fullUrl(m), m.method, m.body))
    if (blockHit) return blockHit
    const anyAllow = this.rules?.toolToggles?.allowList !== false && list.some((x) => x.enabled && x.kind === 'allow')
    if (anyAllow) {
      const allowHit = list.find((x) => x.enabled && x.kind === 'allow' && matchesRequestRule(x, fullUrl(m), m.method, m.body))
      if (!allowHit) {
        // default-deny when an allow list is active and request not matched
        return { id: 'allow-default-deny', enabled: true, kind: 'block', url: '*', statusCode: 403 }
      }
    }
    return undefined
  }

  isNoCache(m: UrlMatchInput): boolean {
    if (this.rules?.toolToggles?.noCaching === false) return false
    return (this.rules?.noCache ?? []).some((x) => x.enabled && matchesRequestRule(x, fullUrl(m), m.method, m.body))
  }

  isHidden(m: UrlMatchInput): boolean {
    if (this.rules?.toolToggles?.blockList === false) return false
    return !!this.rules?.blockAllow.find((x) => x.enabled && x.kind === 'block' && (x.action === 'hide' || x.action === 'hideOnly') && matchesRequestRule(x, fullUrl(m), m.method, m.body))
  }

  findLatency(host: string, port?: number): LatencyCondition | undefined {
    if (this.rules?.toolToggles?.networkConditions === false) return undefined
    return (this.rules?.latency ?? []).find((x) => {
      if (!x.enabled) return false
      if (x.applySystemWide) return true
      if (x.applySystemWide === false && !x.host?.trim()) return false
      if (!x.host || !x.host.trim()) return true
      if (x.hostIsRegex) return urlPatternToRegExp(x.host, true).test(host)
      return matchHost(x.host, x.host.includes(':') && port ? `${host}:${port}` : host)
    })
  }

  dnsOverride(host: string): string | undefined {
    return (this.rules?.dnsOverride ?? []).find((x) => x.enabled && matchHost(x.host, host))?.ip
  }

  /** Strip caching headers when No Caching matches. */
  applyNoCache(headers: HeaderEntry[], direction: 'request' | 'response'): HeaderEntry[] {
    const dropRequest = new Set(['if-modified-since', 'if-none-match', 'if-unmodified-since', 'if-match', 'if-range', 'etag'])
    const dropResponse = new Set(['etag', 'expires', 'last-modified', 'date'])
    const set = direction === 'request' ? dropRequest : dropResponse
    const out = headers.filter((h) => !set.has(h.name.toLowerCase()))
    if (direction === 'request') {
      out.push({ name: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' })
      out.push({ name: 'Pragma', value: 'no-cache' })
    } else {
      out.push({ name: 'Cache-Control', value: 'no-store' })
    }
    return out
  }

  /**
   * Apply all matching rewrite rules' request-direction actions.
   * Literal body replace operates on raw bytes (search/replacement as UTF-8
   * byte sequences, everything else untouched); regex replace runs over UTF-8
   * text when the body is valid UTF-8 and over a byte-preserving latin1 view
   * otherwise. Regex search uses the 'g' flag so every occurrence is replaced.
   * Query-param actions return the rewritten URL via `url`.
   */
  applyRewriteRequest(url: string, headers: HeaderEntry[], body: Buffer): RewriteRequestResult {
    const rules = this.findRewriteRules(this.parseUrl(url))
    return this.applyRewrite('request', rules, headers, body, 200, '', url).request
  }

  /**
   * Apply all matching rewrite rules' response-direction actions.
   */
  applyRewriteResponse(
    url: string,
    status: number,
    statusMessage: string,
    headers: HeaderEntry[],
    body: Buffer
  ): RewriteResponseResult {
    const rules = this.findRewriteRules(this.parseUrl(url))
    const out = this.applyRewrite('response', rules, headers, body, status, statusMessage, url)
    return out.response
  }

  /**
   * Apply only the header/status response-direction rewrite actions (no body
   * buffering). Used by the streaming paths so header-only rewrites keep the
   * body streaming instead of forcing it into memory.
   */
  applyRewriteResponseHead(
    url: string,
    status: number,
    statusMessage: string,
    headers: HeaderEntry[]
  ): { status: number; statusMessage: string; headers: HeaderEntry[]; changed: boolean } {
    const rules = this.findRewriteRules(this.parseUrl(url))
    let outHeaders = headers
    let outStatus = status
    let outMessage = statusMessage
    let changed = false
    for (const rule of rules) {
      for (const action of rule.actions) {
        if (!action.type.startsWith('response-') || action.type.startsWith('response-body-')) continue
        const applied = applyRewriteAction(action, outHeaders, Buffer.alloc(0), outStatus, outMessage, url)
        if (applied) {
          outHeaders = applied.headers
          outStatus = applied.status
          outMessage = applied.message
          changed = true
        }
      }
    }
    return { status: outStatus, statusMessage: outMessage, headers: outHeaders, changed }
  }

  private parseUrl(url: string): UrlMatchInput {
    const m = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(url)
    if (!m) return { scheme: 'http', method: '', host: url, path: '/' }
    return {
      scheme: m[1],
      method: '',
      host: m[2],
      port: m[3] ? parseInt(m[3], 10) : undefined,
      path: m[4] || '/'
    }
  }

  private applyRewrite(
    direction: 'request' | 'response',
    rules: RewriteRule[],
    headers: HeaderEntry[],
    body: Buffer,
    status: number,
    statusMessage: string,
    url: string
  ): { request: RewriteRequestResult; response: RewriteResponseResult } {
    let outHeaders = headers
    let outBody = body
    let outStatus = status
    let outMessage = statusMessage
    let outUrl = url
    let changed = false
    const prefix = direction === 'request' ? 'request' : 'response'
    for (const rule of rules) {
      for (const action of rule.actions) {
        if (!action.type.startsWith(prefix + '-')) continue
        const applied = applyRewriteAction(action, outHeaders, outBody, outStatus, outMessage, outUrl)
        if (applied) {
          outHeaders = applied.headers
          outBody = applied.body
          outStatus = applied.status
          outMessage = applied.message
          if (applied.url) outUrl = applied.url
          changed = true
        }
      }
    }
    if (direction === 'request') {
      return {
        request: { headers: outHeaders, body: outBody, url: outUrl !== url ? outUrl : undefined, changed },
        response: { status, statusMessage, headers, body, changed: false }
      }
    }
    return {
      request: { headers, body, changed: false },
      response: { status: outStatus, statusMessage: outMessage, headers: outHeaders, body: outBody, changed }
    }
  }
}

function applyRewriteAction(
  action: RewriteAction,
  headers: HeaderEntry[],
  body: Buffer,
  status: number,
  message: string,
  url: string
): { headers: HeaderEntry[]; body: Buffer; status: number; message: string; url?: string } | null {
  switch (action.type) {
    case 'request-header-set':
    case 'response-header-set': {
      if (!action.headerName) return null
      const name = action.headerName
      const value = action.headerValue ?? ''
      const without = headers.filter((h) => h.name.toLowerCase() !== name.toLowerCase())
      if (value !== '') without.push({ name, value })
      return { headers: without, body, status, message }
    }
    case 'request-header-add':
    case 'response-header-add': {
      if (!action.headerName) return null
      // Add appends a second header, keeping any existing ones (RFC semantics)
      const next = [...headers, { name: action.headerName, value: action.headerValue ?? '' }]
      return { headers: next, body, status, message }
    }
    case 'request-header-remove':
    case 'response-header-remove': {
      if (!action.headerName) return null
      const lower = action.headerName.toLowerCase()
      const next = headers.filter((h) => h.name.toLowerCase() !== lower)
      if (next.length === headers.length) return null
      return { headers: next, body, status, message }
    }
    case 'request-query-set':
    case 'request-query-remove': {
      if (!action.queryName) return null
      const nextUrl = rebuildUrlQuery(url, action.queryName, action.type === 'request-query-set' ? action.queryValue ?? '' : null)
      if (nextUrl === url) return null
      return { headers, body, status, message, url: nextUrl }
    }
    case 'request-body-replace':
    case 'response-body-replace': {
      if (!action.search) return null
      try {
        if (action.regex) {
          const flags = 'g' + (action.caseSensitive ? '' : 'i')
          const re = new RegExp(action.search, flags)
          // Proxyman-conventional replacement semantics: $1..$9 expand to
          // capture groups, $$ escapes a literal $, $& is the whole match;
          // $0 and out-of-range group refs stay literal text (JS semantics).
          const replacement = action.replace ?? ''
          const utf8Lossless = body.equals(Buffer.from(body.toString('utf8'), 'utf8'))
          if (utf8Lossless) {
            const text = body.toString('utf8')
            const next = text.replace(re, replacement)
            if (next === text) return null
            return { headers, body: Buffer.from(next, 'utf8'), status, message }
          }
          // binary body: regex over a byte-preserving latin1 view so untouched
          // bytes survive verbatim (ASCII patterns behave identically)
          const raw = body.toString('latin1')
          const next = raw.replace(re, replacement)
          if (next === raw) return null
          return { headers, body: Buffer.from(next, 'latin1'), status, message }
        }
        // literal replace: byte-level find/replace (search/replacement as UTF-8
        // byte sequences) so binary bodies are never transcoded through text
        const pattern = Buffer.from(action.search, 'utf8')
        const replacement = Buffer.from(action.replace ?? '', 'utf8')
        if (pattern.length === 0) return null
        const haystack = action.caseSensitive ? body : foldAscii(body)
        const needle = action.caseSensitive ? pattern : foldAscii(pattern)
        const parts: Buffer[] = []
        let from = 0
        for (;;) {
          const at = haystack.indexOf(needle, from)
          if (at < 0) break
          parts.push(body.subarray(from, at), replacement)
          from = at + needle.length
        }
        parts.push(body.subarray(from))
        const next = Buffer.concat(parts)
        if (next.equals(body)) return null
        return { headers, body: next, status, message }
      } catch {
        return null
      }
    }
    case 'response-status': {
      const s = action.status ?? status
      return { headers, body, status: s, message: action.statusMessage ?? message }
    }
    default:
      return null
  }
}

/**
 * ASCII-case-fold a buffer for byte-level case-insensitive matching. Only
 * 0x41-0x5A fold; UTF-8 continuation bytes (>= 0x80) are untouched, so a
 * folded match never splits a multi-byte sequence.
 */
function foldAscii(b: Buffer): Buffer {
  const out = Buffer.from(b) // copy
  for (let i = 0; i < out.length; i++) {
    const c = out[i]
    if (c >= 0x41 && c <= 0x5a) out[i] = c + 0x20
  }
  return out
}

/** Set (value !== null) or remove a query parameter on an absolute URL. */
function rebuildUrlQuery(url: string, name: string, value: string | null): string {
  const qIdx = url.indexOf('?')
  const base = qIdx >= 0 ? url.slice(0, qIdx) : url
  const query = qIdx >= 0 ? url.slice(qIdx + 1) : ''
  const hashIdx = query.indexOf('#')
  const hash = hashIdx >= 0 ? query.slice(hashIdx) : ''
  const qs = hashIdx >= 0 ? query.slice(0, hashIdx) : query
  const pairs = qs.split('&').filter((p) => p.length > 0)
  const kept = pairs.filter((p) => decodeQueryKey(p) !== name)
  if (value !== null) kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
  return base + (kept.length > 0 ? '?' + kept.join('&') : '') + hash
}

function decodeQueryKey(pair: string): string {
  const eq = pair.indexOf('=')
  const key = eq >= 0 ? pair.slice(0, eq) : pair
  try {
    return decodeURIComponent(key)
  } catch {
    return key
  }
}
