// rules.ts: wildcard matching, shouldIntercept decision table, block/allow
// default-deny, rewrite actions, query rebuild, no-cache header stripping.
import { describe, it, expect } from 'vitest'
import {
  matchHost,
  wildcardToRegExp,
  urlPatternToRegExp,
  clearPatternCache,
  fullUrl,
  RulesEngine
} from '../../src/engine/rules'
import type {
  Rules,
  SSLProxyRule,
  BlockAllowRule,
  RewriteRule,
  RewriteAction,
  HeaderEntry
} from '@shared/protocol'

const emptyRules = (): Rules => ({
  sslProxying: [],
  sslProxyingWildcard: false,
  sslBypassHosts: [],
  bypassHosts: [],
  mapLocal: [],
  mapRemote: [],
  blockAllow: [],
  noCache: [],
  dnsOverride: [],
  reverseProxy: [],
  latency: [],
  externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
  clientTLSIdentities: [],
  breakpoints: [],
  scripts: [],
  rewrite: [],
  redirect: [],
  abort: [],
  environments: [],
  h2Enabled: false,
  h2cUpstream: false,
  h2UpstreamEnabled: false
})

const url = (u: string) => {
  const m = /^(\w+):\/\/([^/:]+)(?::(\d+))?((?:\/.*)?)$/.exec(u)!
  return { scheme: m[1], method: 'GET', host: m[2], port: m[3] ? parseInt(m[3], 10) : undefined, path: m[4] || '/' }
}

describe('Map Local HTTP method restriction', () => {
  it('uses the first enabled matching method without changing legacy wildcard rules', () => {
    const rules = emptyRules()
    rules.mapLocal = [
      { id: 'post', enabled: true, method: 'POST', url: 'https://api.example.com/*', filePath: 'post.json', folder: 'Mocks' },
      { id: 'legacy', enabled: true, url: 'https://api.example.com/*', filePath: 'all.json' }
    ]
    const engine = new RulesEngine()
    engine.setRules(rules)
    expect(engine.findMapLocal({ ...url('https://api.example.com/users'), method: 'POST' })?.id).toBe('post')
    expect(engine.findMapLocal(url('https://api.example.com/users'))?.id).toBe('legacy')
    rules.toolToggles = { mapLocal: false }
    expect(engine.findMapLocal({ ...url('https://api.example.com/users'), method: 'POST' })).toBeUndefined()
  })
})

describe('matchHost', () => {
  it('matches exact hosts case-insensitively', () => {
    expect(matchHost('example.com', 'example.com')).toBe(true)
    expect(matchHost('EXAMPLE.com', 'example.COM')).toBe(true)
    expect(matchHost('example.com', 'other.com')).toBe(false)
  })

  it('treats * as match-all for any host', () => {
    expect(matchHost('*', 'anything.net')).toBe(true)
    expect(matchHost('*', '')).toBe(true)
  })

  it('*.example.com matches the bare base and nested subdomains', () => {
    // current behavior: h === base is accepted, and multi-level
    // a.b.example.com also ends with '.example.com'
    expect(matchHost('*.example.com', 'api.example.com')).toBe(true)
    expect(matchHost('*.example.com', 'example.com')).toBe(true)
    expect(matchHost('*.example.com', 'a.b.example.com')).toBe(true)
  })

  it('*.example.com does not match other domains or suffix collisions', () => {
    expect(matchHost('*.example.com', 'example.org')).toBe(false)
    expect(matchHost('*.example.com', 'notexample.com')).toBe(false)
    expect(matchHost('*.example.com', 'example.com.evil.io')).toBe(false)
  })

  it('supports ? single-char wildcard and escaped regex specials', () => {
    expect(matchHost('a?c.example.com', 'abc.example.com')).toBe(true)
    expect(matchHost('a?c.example.com', 'abbc.example.com')).toBe(false)
    expect(matchHost('a+b.example.com', 'a+b.example.com')).toBe(true)
    expect(matchHost('a+b.example.com', 'aab.example.com')).toBe(false)
  })

  it('handles port-carrying patterns: ports must match literally', () => {
    expect(matchHost('example.com:8080', 'example.com')).toBe(false)
    expect(matchHost('example.com', 'example.com:8080')).toBe(false)
  })

  it('empty pattern matches nothing (even empty host)', () => {
    expect(matchHost('', 'example.com')).toBe(false)
    expect(matchHost('  ', 'example.com')).toBe(false)
  })
})

describe('wildcardToRegExp / urlPatternToRegExp', () => {
  it('anchors the pattern and lowercases via the i flag', () => {
    const re = wildcardToRegExp('*.foo.com')
    expect(re.test('a.foo.com')).toBe(true)
    expect(re.test('A.FOO.COM')).toBe(true)
    expect(re.test('xfoo.com')).toBe(false)
  })

  it('compiles regex mode anchored to the whole URL (Proxyman semantics)', () => {
    const re = urlPatternToRegExp('^https://api\\.example\\.com/v[12]/.*', true)
    expect(re.test('https://api.example.com/v1/users')).toBe(true)
    expect(re.test('https://api.example.com/v3/users')).toBe(false)
    expect(re.test('xhttps://api.example.com/v1/users')).toBe(false)
    // the trailing $ requires the URL to end where the pattern ends
    const strict = urlPatternToRegExp('^https://api\\.example\\.com/v[12]/', true)
    expect(strict.test('https://api.example.com/v1/users')).toBe(false) // URL continues past the pattern
    expect(strict.test('https://api.example.com/v1/')).toBe(true)
  })

  it('caches compiled patterns by pattern+mode until cleared', () => {
    clearPatternCache()
    const a = urlPatternToRegExp('*.cache-probe.com')
    const b = urlPatternToRegExp('*.cache-probe.com')
    expect(b).toBe(a) // same RegExp instance from cache
    clearPatternCache()
    const c = urlPatternToRegExp('*.cache-probe.com')
    expect(c).not.toBe(a)
    expect(c.source).toBe(a.source)
  })

  it('falls back to a never-matching regex for invalid regex patterns', () => {
    const re = urlPatternToRegExp('([unclosed', true)
    expect(re.test('anything')).toBe(false)
  })
})

describe('fullUrl', () => {
  it('omits default ports and includes custom ones', () => {
    expect(fullUrl({ scheme: 'https', method: 'GET', host: 'a.com', port: 443, path: '/x' })).toBe('https://a.com/x')
    expect(fullUrl({ scheme: 'http', method: 'GET', host: 'a.com', port: 80, path: '/x' })).toBe('http://a.com/x')
    expect(fullUrl({ scheme: 'https', method: 'GET', host: 'a.com', port: 8443, path: '/x' })).toBe('https://a.com:8443/x')
    expect(fullUrl({ scheme: 'http', method: 'GET', host: 'a.com', path: '/' })).toBe('http://a.com/')
  })
})

describe('RulesEngine.shouldIntercept', () => {
  const rule = (host: string, extra: Partial<SSLProxyRule> = {}): SSLProxyRule => ({
    id: 'r-' + host,
    host,
    enabled: true,
    ...extra
  })

  it('denies everything when no rules are set', () => {
    expect(new RulesEngine().shouldIntercept('example.com', 443)).toBe(false)
  })

  it('master switch sslProxyingEnabled=false disables even explicit matching rules', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), sslProxyingEnabled: false, sslProxying: [rule('example.com')] })
    expect(eng.shouldIntercept('example.com', 443)).toBe(false)
  })

  it('explicit matching rule intercepts; port must match when the rule carries one', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), sslProxying: [rule('*.example.com', { port: 8443 })] })
    expect(eng.shouldIntercept('api.example.com', 8443)).toBe(true)
    expect(eng.shouldIntercept('api.example.com', 443)).toBe(false)
    expect(eng.shouldIntercept('other.com', 8443)).toBe(false)
  })

  it('bypass list wins over an explicit matching rule', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), sslProxying: [rule('example.com')], sslBypassHosts: ['example.com'] })
    expect(eng.shouldIntercept('example.com', 443)).toBe(false)
  })

  it('sslProxyingWildcard intercepts anything that no explicit rule matched', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), sslProxying: [rule('exact.only')], sslProxyingWildcard: true })
    expect(eng.shouldIntercept('exact.only', 443)).toBe(true)
    expect(eng.shouldIntercept('random.host', 1)).toBe(true)
  })

  it('client-tagged rules are scoped by their host: the tag is provenance, not a wildcard (fixed)', () => {
    // FIXED: the old fromClient fallback tested the host with
    // matchHost('*', host), which is unconditionally true — one client-tagged
    // rule silently decrypted EVERY host that client connected to. The host
    // dimension always participates now; a true "all domains" rule is
    // expressed as host '*' (and then matches through the primary find).
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), sslProxying: [rule('specific.only', { client: 'chrome.exe' })] })
    expect(eng.shouldIntercept('specific.only', 443, 'chrome.exe')).toBe(true)
    expect(eng.shouldIntercept('totally-unrelated.dev', 443, 'chrome.exe')).toBe(false)
    expect(eng.shouldIntercept('totally-unrelated.dev', 443)).toBe(false) // no clientProcess given
    const eng2 = new RulesEngine()
    eng2.setRules({ ...emptyRules(), sslProxying: [rule('*', { client: 'chrome.exe' })] })
    expect(eng2.shouldIntercept('anything.net', 443, 'chrome.exe')).toBe(true)
    expect(eng2.shouldIntercept('anything.net', 443, 'firefox.exe')).toBe(true) // host '*' matches regardless of the tag
    expect(eng2.shouldIntercept('anything.net', 443)).toBe(true) // and regardless of a client at all
  })

  it('disabled rules never match', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), sslProxying: [rule('example.com', { enabled: false })] })
    expect(eng.shouldIntercept('example.com', 443)).toBe(false)
  })

  it('setRules stores rules and getRules returns them', () => {
    const eng = new RulesEngine()
    const r = { ...emptyRules() }
    eng.setRules(r)
    expect(eng.getRules()).toBe(r)
  })
})

describe('RulesEngine.isBlocked (block/allow default-deny)', () => {
  const blockAllow = (kind: 'block' | 'allow', url_: string, extra: Partial<BlockAllowRule> = {}): BlockAllowRule => ({
    id: kind + '-' + url_,
    enabled: true,
    kind,
    url: url_,
    ...extra
  })

  it('returns undefined with no rules', () => {
    expect(new RulesEngine().isBlocked(url('http://a.com/'))).toBeUndefined()
  })

  it('a matching block rule wins even when an allow rule also matches', () => {
    const eng = new RulesEngine()
    eng.setRules({
      ...emptyRules(),
      blockAllow: [blockAllow('allow', '*'), blockAllow('block', 'http://bad.com/*', { statusCode: 418 })]
    })
    const hit = eng.isBlocked(url('http://bad.com/x'))
    expect(hit?.kind).toBe('block')
    expect(hit?.statusCode).toBe(418)
  })

  it('a matching block rule returns the rule itself', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), blockAllow: [blockAllow('block', 'http://bad.com/*')] })
    expect(eng.isBlocked(url('http://bad.com/x'))).toBeDefined()
    expect(eng.isBlocked(url('http://good.com/x'))).toBeUndefined()
  })

  it('allow list active + request matches an allow entry -> not blocked', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), blockAllow: [blockAllow('allow', 'http://good.com/*')] })
    expect(eng.isBlocked(url('http://good.com/x'))).toBeUndefined()
  })

  it('allow list active + no match -> synthetic default-deny 403 block rule', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), blockAllow: [blockAllow('allow', 'http://good.com/*')] })
    const hit = eng.isBlocked(url('http://other.com/x'))
    expect(hit).toEqual({ id: 'allow-default-deny', enabled: true, kind: 'block', url: '*', statusCode: 403 })
  })

  it('disabled allow rules do not activate the default-deny', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), blockAllow: [blockAllow('allow', '*', { enabled: false })] })
    expect(eng.isBlocked(url('http://any.com/x'))).toBeUndefined()
  })
})

describe('RulesEngine rewrite application', () => {
  const engineWith = (actions: RewriteAction[], urlPattern = 'http://api.com/*'): RulesEngine => {
    const eng = new RulesEngine()
    const rule: RewriteRule = { id: 'rw1', enabled: true, url: urlPattern, actions }
    eng.setRules({ ...emptyRules(), rewrite: [rule] })
    return eng
  }
  const hdr = (name: string, value: string): HeaderEntry => ({ name, value })

  it('request-header-set adds a new header and reports changed', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-header-set', headerName: 'X-Auth', headerValue: 'tok' }])
    const out = eng.applyRewriteRequest('http://api.com/x', [hdr('A', '1')], Buffer.alloc(0))
    expect(out.changed).toBe(true)
    expect(out.headers).toEqual([{ name: 'A', value: '1' }, { name: 'X-Auth', value: 'tok' }])
  })

  it('request-header-set with empty value removes the header (case-insensitive)', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-header-set', headerName: 'cookie', headerValue: '' }])
    const out = eng.applyRewriteRequest('http://api.com/x', [hdr('COOKIE', 'a=b'), hdr('Keep', 'y')], Buffer.alloc(0))
    expect(out.headers).toEqual([{ name: 'Keep', value: 'y' }])
  })

  it('header-add appends a second header keeping existing ones', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-header-add', headerName: 'X-Multi', headerValue: '2nd' }])
    const out = eng.applyRewriteRequest('http://api.com/x', [hdr('X-Multi', '1st')], Buffer.alloc(0))
    expect(out.headers).toEqual([{ name: 'X-Multi', value: '1st' }, { name: 'X-Multi', value: '2nd' }])
  })

  it('header-remove of an absent header is a no-op (changed=false, url undefined)', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-header-remove', headerName: 'X-Gone' }])
    const out = eng.applyRewriteRequest('http://api.com/x', [hdr('A', '1')], Buffer.alloc(0))
    expect(out.changed).toBe(false)
    expect(out.url).toBeUndefined()
    expect(out.headers).toEqual([hdr('A', '1')])
  })

  it('request-query-set rewrites the URL (reported via result.url)', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-query-set', queryName: 'debug', queryValue: 'true' }])
    const out = eng.applyRewriteRequest('http://api.com/p?a=1', [], Buffer.alloc(0))
    expect(out.changed).toBe(true)
    expect(out.url).toBe('http://api.com/p?a=1&debug=true')
  })

  it('request-query-set replaces an existing param and preserves the fragment', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-query-set', queryName: 'a', queryValue: '9' }])
    const out = eng.applyRewriteRequest('http://api.com/p?a=1&b=2#frag', [], Buffer.alloc(0))
    expect(out.url).toBe('http://api.com/p?b=2&a=9#frag')
  })

  it('request-query-remove deletes the param; removing an absent one is a no-op', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-query-remove', queryName: 'b' }])
    expect(eng.applyRewriteRequest('http://api.com/p?a=1&b=2', [], Buffer.alloc(0)).url).toBe('http://api.com/p?a=1')
    expect(eng.applyRewriteRequest('http://api.com/p?a=1', [], Buffer.alloc(0)).url).toBeUndefined()
  })

  it('setting a query param to the value it already has is a no-op (url unchanged -> changed=false)', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-query-set', queryName: 'a', queryValue: '1' }])
    const out = eng.applyRewriteRequest('http://api.com/p?a=1', [], Buffer.alloc(0))
    expect(out.changed).toBe(false)
    expect(out.url).toBeUndefined()
  })

  it('query param keys are re-encoded and decoded for comparison (encodeURIComponent)', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-query-set', queryName: 'q x', queryValue: 'a b' }])
    const out = eng.applyRewriteRequest('http://api.com/p', [], Buffer.alloc(0))
    expect(out.url).toBe('http://api.com/p?q%20x=a%20b')
  })

  it('body-replace is case-insensitive by default and global', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-body-replace', search: 'foo', replace: 'bar' }])
    const out = eng.applyRewriteRequest('http://api.com/x', [], Buffer.from('FOO foo FoO', 'utf8'))
    expect(out.body.toString('utf8')).toBe('bar bar bar')
  })

  it('body-replace with caseSensitive does literal case-sensitive replacement', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-body-replace', search: 'foo', replace: 'bar', caseSensitive: true }])
    const out = eng.applyRewriteRequest('http://api.com/x', [], Buffer.from('foo FOO', 'utf8'))
    expect(out.body.toString('utf8')).toBe('bar FOO')
  })

  it('body-replace with regex=true is global and expands $1..$9 capture groups (fixed)', () => {
    // FIXED: the replacer used to be the function `() => action.replace`, which
    // kept '$1' literal. Regex replacements now expand group references with
    // conventional JS semantics: $1..$9 -> capture groups (missing group ->
    // empty), $$ -> literal $, $& -> whole match, $0 / out-of-range -> literal.
    const eng = engineWith([
      { id: 'a1', type: 'request-body-replace', search: 'id=(\\d+)', replace: 'id=[$1]', regex: true }
    ])
    const out = eng.applyRewriteRequest('http://api.com/x', [], Buffer.from('id=42 id=43', 'utf8'))
    expect(out.body.toString('utf8')).toBe('id=[42] id=[43]')
  })

  it('regex replacement handles $$ escapes, $& and missing/out-of-range groups', () => {
    const eng = engineWith([
      { id: 'a1', type: 'response-body-replace', search: '(a)(b)?', replace: '[$1|$2|$$|$0|$&]', regex: true }
    ])
    const out = eng.applyRewriteResponse('http://api.com/x', 200, 'OK', [], Buffer.from('ab a', 'utf8'))
    // match 1 'ab' -> groups a,b; match 2 'a' -> group 2 did not participate -> empty
    expect(out.body.toString('utf8')).toBe('[a|b|$|$0|ab] [a||$|$0|a]')
  })

  it('body-replace with invalid regex returns null (no change)', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-body-replace', search: '([bad', replace: 'x', regex: true }])
    const out = eng.applyRewriteRequest('http://api.com/x', [], Buffer.from('abc', 'utf8'))
    expect(out.changed).toBe(false)
    expect(out.body.toString('utf8')).toBe('abc')
  })

  it('body-replace is binary-safe: untouched bytes survive verbatim (fixed)', () => {
    // FIXED: literal replacement now happens at the byte level (search and
    // replacement as UTF-8 byte sequences), so binary bodies are no longer
    // transcoded through UTF-8 text (0xFF used to become EF BF BD).
    const eng = engineWith([{ id: 'a1', type: 'response-body-replace', search: 'world', replace: 'planet' }])
    const binary = Buffer.concat([Buffer.from('hello '), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(' world')])
    const out = eng.applyRewriteResponse('http://api.com/x', 200, 'OK', [], binary)
    expect(out.changed).toBe(true)
    expect(out.body.includes(Buffer.from([0xff, 0xfe, 0x00]))).toBe(true) // original bytes intact
    expect(out.body.indexOf(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(-1) // no replacement chars written
    expect(out.body.toString('utf8')).toContain('planet')
  })

  it('body-replace with regex=true on a binary body keeps untouched bytes intact (latin1 view)', () => {
    const eng = engineWith([{ id: 'a1', type: 'response-body-replace', search: 'world', replace: 'planet', regex: true }])
    const binary = Buffer.concat([Buffer.from('hello '), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(' world')])
    const out = eng.applyRewriteResponse('http://api.com/x', 200, 'OK', [], binary)
    expect(out.changed).toBe(true)
    expect(out.body.includes(Buffer.from([0xff, 0xfe, 0x00]))).toBe(true)
    expect(out.body.toString('utf8')).toContain('planet')
  })

  it('body-replace leaves the body untouched when nothing matches (no transcoding either)', () => {
    const eng = engineWith([{ id: 'a1', type: 'response-body-replace', search: 'absent', replace: 'x' }])
    const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80])
    const out = eng.applyRewriteResponse('http://api.com/x', 200, 'OK', [], binary)
    expect(out.changed).toBe(false)
    expect(out.body.equals(binary)).toBe(true)
  })

  it('response-status rewrites status and statusMessage', () => {
    const eng = engineWith([{ id: 'a1', type: 'response-status', status: 599, statusMessage: 'Rewritten' }])
    const out = eng.applyRewriteResponse('http://api.com/x', 404, 'Not Found', [], Buffer.alloc(0))
    expect(out.status).toBe(599)
    expect(out.statusMessage).toBe('Rewritten')
    expect(out.changed).toBe(true)
  })

  it('request-direction actions are ignored on responses and vice versa', () => {
    const eng = engineWith([
      { id: 'a1', type: 'request-header-set', headerName: 'X-Req', headerValue: '1' },
      { id: 'a2', type: 'response-status', status: 500 }
    ])
    const res = eng.applyRewriteResponse('http://api.com/x', 200, 'OK', [], Buffer.alloc(0))
    expect(res.changed).toBe(true)
    expect(res.status).toBe(500)
    expect(res.headers).toEqual([])
    const req = eng.applyRewriteRequest('http://api.com/x', [], Buffer.alloc(0))
    expect(req.changed).toBe(true)
    expect(req.headers).toEqual([{ name: 'X-Req', value: '1' }])
  })

  it('needsRequestBuffering / needsResponseBuffering reflect action directions', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-body-replace', search: 'a', replace: 'b' }])
    expect(eng.needsRequestBuffering(url('http://api.com/x'))).toBe(true)
    expect(eng.needsResponseBuffering(url('http://api.com/x'))).toBe(false)
    const eng2 = engineWith([{ id: 'a1', type: 'response-header-set', headerName: 'X', headerValue: '1' }])
    expect(eng2.needsResponseBuffering(url('http://api.com/x'))).toBe(true)
    expect(eng2.needsRequestBuffering(url('http://api.com/x'))).toBe(false)
  })

  it('non-matching URL patterns are not applied', () => {
    const eng = engineWith([{ id: 'a1', type: 'request-header-set', headerName: 'X-Auth', headerValue: 'tok' }], 'http://other.com/*')
    const out = eng.applyRewriteRequest('http://api.com/x', [], Buffer.alloc(0))
    expect(out.changed).toBe(false)
    expect(out.headers).toEqual([])
  })
})

describe('RulesEngine: no-cache / latency / dns / map tools', () => {
  it('applyNoCache(request) drops conditional headers and injects no-cache directives', () => {
    const eng = new RulesEngine()
    const out = eng.applyNoCache(
      [
        { name: 'If-Modified-Since', value: 'yesterday' },
        { name: 'If-None-Match', value: 'W/abc' },
        { name: 'Keep', value: 'x' }
      ],
      'request'
    )
    expect(out.map((h) => h.name)).toEqual(['Keep', 'Cache-Control', 'Pragma'])
    expect(out[1]).toEqual({ name: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' })
    expect(out[2]).toEqual({ name: 'Pragma', value: 'no-cache' })
  })

  it('applyNoCache(response) drops validators/dates and injects Cache-Control: no-store', () => {
    const eng = new RulesEngine()
    const out = eng.applyNoCache(
      [
        { name: 'ETag', value: 'x' },
        { name: 'Date', value: 'now' },
        { name: 'Last-Modified', value: 'y' },
        { name: 'Keep', value: 'z' }
      ],
      'response'
    )
    expect(out.map((h) => h.name)).toEqual(['Keep', 'Cache-Control'])
    expect(out[1].value).toBe('no-store')
  })

  it('isNoCache matches wildcard patterns', () => {
    const eng = new RulesEngine()
    eng.setRules({ ...emptyRules(), noCache: [{ id: 'n1', enabled: true, url: 'http://api.com/*' }] })
    expect(eng.isNoCache(url('http://api.com/a'))).toBe(true)
    expect(eng.isNoCache(url('http://other.com/a'))).toBe(false)
  })

  it('findLatency: empty/blank host matches everything; regex host supported', () => {
    const eng = new RulesEngine()
    eng.setRules({
      ...emptyRules(),
      latency: [
        { id: 'l1', enabled: true, host: '', latencyMs: 100 },
        { id: 'l2', enabled: true, host: '^api\\.', hostIsRegex: true, latencyMs: 200 }
      ]
    })
    expect(eng.findLatency('anything.io')?.latencyMs).toBe(100)
    const eng2 = new RulesEngine()
    // regex latency hosts are anchored to the whole host string (urlPatternToRegExp $)
    eng2.setRules({ ...emptyRules(), latency: [{ id: 'l2', enabled: true, host: '^api\\..*', hostIsRegex: true, latencyMs: 200 }] })
    expect(eng2.findLatency('api.example.com')?.latencyMs).toBe(200)
    expect(eng2.findLatency('web.example.com')).toBeUndefined()
  })

  it('dnsOverride matches via matchHost wildcard', () => {
    const eng = new RulesEngine()
    eng.setRules({
      ...emptyRules(),
      dnsOverride: [{ id: 'd1', enabled: true, host: '*.example.com', ip: '10.0.0.1' }]
    })
    expect(eng.dnsOverride('a.example.com')).toBe('10.0.0.1')
    expect(eng.dnsOverride('example.org')).toBeUndefined()
  })

  it('findMapLocal honors the toolToggles.mapLocal=false master switch', () => {
    const eng = new RulesEngine()
    eng.setRules({
      ...emptyRules(),
      toolToggles: { mapLocal: false },
      mapLocal: [{ id: 'm1', enabled: true, url: '*', filePath: '/tmp/f' }]
    })
    expect(eng.findMapLocal(url('http://api.com/x'))).toBeUndefined()
  })

  it('findMapRemote/findRedirect/findAbort return the first enabled match', () => {
    const eng = new RulesEngine()
    eng.setRules({
      ...emptyRules(),
      mapRemote: [{ id: 'mr1', enabled: true, url: 'http://api.com/*', targetUrl: 'http://backend/x' }],
      redirect: [{ id: 'rd1', enabled: true, url: 'http://api.com/old', statusCode: 301, location: 'http://api.com/new' }],
      abort: [{ id: 'ab1', enabled: true, url: 'http://api.com/private', mode: 'drop' }]
    })
    expect(eng.findMapRemote(url('http://api.com/a'))?.targetUrl).toBe('http://backend/x')
    expect(eng.findRedirect(url('http://api.com/old'))?.statusCode).toBe(301)
    expect(eng.findRedirect(url('http://api.com/new'))).toBeUndefined()
    expect(eng.findAbort(url('http://api.com/private'))?.mode).toBe('drop')
    expect(eng.findAbort(url('http://api.com/public'))).toBeUndefined()
  })
})

describe('RulesEngine body-vs-header buffering predicates (streaming header rewrites)', () => {
  const engineWith = (actions: RewriteAction[], urlPattern = 'http://api.com/*'): RulesEngine => {
    const eng = new RulesEngine()
    const rule: RewriteRule = { id: 'rw1', enabled: true, url: urlPattern, actions }
    eng.setRules({ ...emptyRules(), rewrite: [rule] })
    return eng
  }
  const hdr = (name: string, value: string): HeaderEntry => ({ name, value })

  it('header/status response actions do NOT require body buffering', () => {
    const eng = engineWith([
      { id: 'a1', type: 'response-header-set', headerName: 'X-Probe', headerValue: '1' },
      { id: 'a2', type: 'response-status', status: 201 }
    ])
    expect(eng.needsResponseBodyBuffering(url('http://api.com/x'))).toBe(false)
    expect(eng.hasHeaderOnlyResponseRewrite(url('http://api.com/x'))).toBe(true)
    // request-direction actions alone are not response rewrites
    const engReq = engineWith([{ id: 'a1', type: 'request-header-set', headerName: 'X-A', headerValue: '1' }])
    expect(engReq.hasHeaderOnlyResponseRewrite(url('http://api.com/x'))).toBe(false)
  })

  it('body-touching response actions DO require body buffering', () => {
    const eng = engineWith([
      { id: 'a1', type: 'response-header-set', headerName: 'X-Probe', headerValue: '1' },
      { id: 'a2', type: 'response-body-replace', search: 'aaa', replace: 'bbb' }
    ])
    expect(eng.needsResponseBodyBuffering(url('http://api.com/x'))).toBe(true)
    expect(eng.hasHeaderOnlyResponseRewrite(url('http://api.com/x'))).toBe(false)
  })

  it('no rewrite rules at all -> neither predicate fires', () => {
    const eng = new RulesEngine()
    eng.setRules(emptyRules())
    expect(eng.needsResponseBodyBuffering(url('http://api.com/x'))).toBe(false)
    expect(eng.hasHeaderOnlyResponseRewrite(url('http://api.com/x'))).toBe(false)
  })

  it('applyRewriteResponseHead applies header/status actions to the streamed head', () => {
    const eng = engineWith([
      { id: 'a1', type: 'response-header-set', headerName: 'X-Probe', headerValue: 'yes' },
      { id: 'a2', type: 'response-status', status: 202 },
      { id: 'a3', type: 'response-body-replace', bodySearch: 'aaa', bodyReplace: 'bbb' }
    ])
    const out = eng.applyRewriteResponseHead('http://api.com/x', 200, 'OK', [hdr('Content-Type', 'text/plain')])
    expect(out.changed).toBe(true)
    expect(out.status).toBe(202)
    expect(out.headers).toEqual([
      { name: 'Content-Type', value: 'text/plain' },
      { name: 'X-Probe', value: 'yes' }
    ])
  })

  it('applyRewriteResponseHead leaves the head untouched when nothing matches', () => {
    const eng = engineWith([{ id: 'a1', type: 'response-header-set', headerName: 'X-Probe', headerValue: 'yes' }])
    const out = eng.applyRewriteResponseHead('http://other.com/x', 200, 'OK', [hdr('A', '1')])
    expect(out.changed).toBe(false)
    expect(out.status).toBe(200)
    expect(out.headers).toEqual([hdr('A', '1')])
  })
})
