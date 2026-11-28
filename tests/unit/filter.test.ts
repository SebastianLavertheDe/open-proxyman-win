// filter.ts (renderer): tokenizer/parser/evaluator for the traffic filter
// language. Pure module — no DOM access — loadable in the node environment.
import { describe, it, expect } from 'vitest'
import {
  parseFilter,
  compileFilter,
  evalFilter,
  collectSpecialClauses,
  matchFilterStr,
  filterSyntaxError,
  FILTER_HELP_LINES,
  type FilterRowInput
} from '../../src/renderer/src/utils/filter'

const row = (overrides: Partial<FilterRowInput> = {}): FilterRowInput => ({
  method: 'GET',
  host: 'api.example.com',
  path: '/v1/users?x=1',
  scheme: 'https',
  status: 200,
  size: 1000,
  ...overrides
})

describe('parseFilter basics', () => {
  it('returns null for empty/blank input', () => {
    expect(parseFilter('')).toBeNull()
    expect(parseFilter('   ')).toBeNull()
  })

  it('evalFilter(null, row) is always true (no filter = show all)', () => {
    expect(evalFilter(null, row())).toBe(true)
  })

  it('parses quoted freetext including spaces (substring of "method host+path status app")', () => {
    const node = parseFilter('"users?x=1"')!
    expect(evalFilter(node, row())).toBe(true) // hay: "get api.example.com/v1/users?x=1 200 "
    expect(evalFilter(node, row({ path: '/v2/other' }))).toBe(false)
  })

  it('standalone /regexp/ matches method+host+path+status+app+contentType', () => {
    const node = parseFilter('/\\/v[12]\\//')!
    expect(evalFilter(node, row({ path: '/v1/users' }))).toBe(true)
    expect(evalFilter(node, row({ path: '/v3/users' }))).toBe(false)
    const statusRe = parseFilter('/^get/')!
    expect(evalFilter(statusRe, row({ method: 'GET' }))).toBe(true)
    expect(evalFilter(statusRe, row({ method: 'POST' }))).toBe(false)
  })

  it('an invalid regex literal degrades to freetext (never throws)', () => {
    const node = parseFilter('/[/')!
    expect(evalFilter(node, row({ path: '/[/x' }))).toBe(true) // matched as text
    expect(evalFilter(node, row({ path: '/normal' }))).toBe(false)
  })

  it('adjacent factors combine with AND; || / OR are OR; parens group', () => {
    const adjacency = parseFilter('status=404 method=POST')!
    expect(evalFilter(adjacency, row({ status: 404, method: 'POST' }))).toBe(true)
    expect(evalFilter(adjacency, row({ status: 404, method: 'GET' }))).toBe(false)
    const explicit = parseFilter('status=404 && method=POST')!
    expect(evalFilter(explicit, row({ status: 404, method: 'POST' }))).toBe(true)
    const orKw = parseFilter('status=404 OR method=POST')!
    expect(evalFilter(orKw, row({ status: 500, method: 'POST' }))).toBe(true)
    expect(evalFilter(orKw, row({ status: 500, method: 'GET' }))).toBe(false)
    const grouped = parseFilter('(status=404 || status=500) && method=GET')!
    expect(evalFilter(grouped, row({ status: 404, method: 'GET' }))).toBe(true)
    expect(evalFilter(grouped, row({ status: 200, method: 'GET' }))).toBe(false)
  })
})

describe('filter clauses: field coverage', () => {
  it('status: numeric compare ops and undefined-status semantics', () => {
    expect(evalFilter(parseFilter('status=404')!, row({ status: 404 }))).toBe(true)
    expect(evalFilter(parseFilter('status>=400')!, row({ status: 500 }))).toBe(true)
    expect(evalFilter(parseFilter('status>=400')!, row({ status: 200 }))).toBe(false)
    // undefined status: '=' fails, '!=' passes
    expect(evalFilter(parseFilter('status=200')!, row({ status: undefined }))).toBe(false)
    expect(evalFilter(parseFilter('status!=200')!, row({ status: undefined }))).toBe(true)
  })

  it('method / domain(host alias) / path / scheme', () => {
    expect(evalFilter(parseFilter('method=POST')!, row({ method: 'POST' }))).toBe(true)
    expect(evalFilter(parseFilter('method=POST')!, row({ method: 'post' }))).toBe(true) // case-insensitive
    expect(evalFilter(parseFilter('domain=api.example.com')!, row())).toBe(true)
    expect(evalFilter(parseFilter('host=api.example.com')!, row())).toBe(true)
    expect(evalFilter(parseFilter('path=/v1/users?x=1')!, row())).toBe(true)
    expect(evalFilter(parseFilter('scheme=http')!, row({ scheme: 'https' }))).toBe(false)
    expect(evalFilter(parseFilter('scheme=https')!, row({ scheme: 'https' }))).toBe(true)
  })

  it('supports spaced word operators and glued regex operators', () => {
    expect(evalFilter(parseFilter('host contains example')!, row())).toBe(true)
    expect(evalFilter(parseFilter('url contains api.example.com/v1')!, row())).toBe(true)
    // the regex alternative works when glued: url=~/v[12]/
    expect(evalFilter(parseFilter('url=~/v[12]/')!, row())).toBe(true)
    expect(evalFilter(parseFilter('url=~/v[34]/')!, row())).toBe(false)
  })

  it('url builds scheme://host+path for exact matching', () => {
    expect(evalFilter(parseFilter('url=https://api.example.com/v1/users?x=1')!, row())).toBe(true)
    expect(evalFilter(parseFilter('url=')!, row())).toBe(false)
  })

  it('port: defaults per scheme when the row has no port', () => {
    expect(evalFilter(parseFilter('port=443')!, row({ scheme: 'https', port: undefined }))).toBe(true)
    expect(evalFilter(parseFilter('port=443')!, row({ scheme: 'http', port: undefined }))).toBe(false)
    expect(evalFilter(parseFilter('port=8080')!, row({ port: 8080 }))).toBe(true)
  })

  it('app/client alias, type/contentType alias, state, comment, ip', () => {
    expect(evalFilter(parseFilter('app=chrome')!, row({ app: 'chrome.exe' }))).toBe(false) // '=' is exact
    expect(evalFilter(parseFilter('app=chrome.exe')!, row({ app: 'chrome.exe' }))).toBe(true)
    expect(evalFilter(parseFilter('client=chrome.exe')!, row({ app: 'chrome.exe' }))).toBe(true)
    expect(evalFilter(parseFilter('type=json')!, row({ contentType: 'application/json' }))).toBe(false) // exact: full mime differs
    expect(evalFilter(parseFilter('type=application/json')!, row({ contentType: 'application/json' }))).toBe(true)
    expect(evalFilter(parseFilter('contenttype=application/json')!, row({ contentType: 'application/json' }))).toBe(true)
    expect(evalFilter(parseFilter('state=complete')!, row({ state: 'complete' }))).toBe(true)
    expect(evalFilter(parseFilter('comment="needs fix"')!, row({ comment: 'needs fix' }))).toBe(true) // quoted value keeps spaces
    expect(evalFilter(parseFilter('ip=10.0.0.1')!, row({ ip: '10.0.0.1' }))).toBe(true)
    expect(evalFilter(parseFilter('ip=10.0.0.1')!, row())).toBe(false) // missing ip = ''
  })

  it('color: palette names, none for undefined highlight, contains and unsupported comparisons', () => {
    expect(evalFilter(parseFilter('color=red')!, row({ highlight: 0 }))).toBe(true)
    expect(evalFilter(parseFilter('color=blue')!, row({ highlight: 3 }))).toBe(true)
    expect(evalFilter(parseFilter('color=red')!, row({ highlight: 3 }))).toBe(false)
    expect(evalFilter(parseFilter('color=none')!, row({ highlight: undefined }))).toBe(true)
    expect(evalFilter(parseFilter('color!=none')!, row({ highlight: undefined }))).toBe(false)
    expect(evalFilter(parseFilter('color contains red')!, row({ highlight: 0 }))).toBe(true)
    expect(evalFilter(parseFilter('color>=red')!, row({ highlight: 0 }))).toBe(false) // unsupported op -> false
  })

  it('graphql: =true/=1/=yes vs !=, other ops false', () => {
    expect(evalFilter(parseFilter('graphql=true')!, row({ graphql: true }))).toBe(true)
    expect(evalFilter(parseFilter('graphql=1')!, row({ graphql: true }))).toBe(true)
    expect(evalFilter(parseFilter('graphql=yes')!, row({ graphql: true }))).toBe(true)
    expect(evalFilter(parseFilter('graphql=true')!, row({ graphql: false }))).toBe(false)
    expect(evalFilter(parseFilter('graphql!=true')!, row({ graphql: undefined }))).toBe(true)
    expect(evalFilter(parseFilter('graphql contains yes')!, row({ graphql: true }))).toBe(false)
  })

  it('size: unit parsing for numeric comparisons', () => {
    expect(evalFilter(parseFilter('size>10kb')!, row({ size: 10241 }))).toBe(true)
    expect(evalFilter(parseFilter('size>10kb')!, row())).toBe(false) // hay never contains "size>10kb"
    expect(evalFilter(parseFilter('size>=10kb')!, row({ size: 10240 }))).toBe(true)
    expect(evalFilter(parseFilter('size>=10kb')!, row({ size: 10239 }))).toBe(false)
    expect(evalFilter(parseFilter('size>=1k')!, row({ size: 1024 }))).toBe(true)
    expect(evalFilter(parseFilter('size<=2m')!, row({ size: 2097151 }))).toBe(true)
    expect(evalFilter(parseFilter('size>=1g')!, row({ size: 1073741824 }))).toBe(true)
    expect(evalFilter(parseFilter('size=1000')!, row({ size: 1000 }))).toBe(true)
  })

  it('size: unknown suffixes fall through to parseFloat prefix behavior (documented)', () => {
    // SIZE_RE fails for '10xyz' -> parseFloat('10xyz') === 10 (prefix parse)
    expect(evalFilter(parseFilter('size>=10xyz')!, row({ size: 10 }))).toBe(true)
    expect(evalFilter(parseFilter('size<=10xyz')!, row({ size: 10 }))).toBe(true)
    expect(evalFilter(parseFilter('size>=10xyz')!, row({ size: 11 }))).toBe(true) // 11 >= parseFloat('10xyz')=10
    expect(evalFilter(parseFilter('size>=10xyz')!, row({ size: 9 }))).toBe(false)
  })

  it('duration: missing duration treated as 0 (>= / <= forms)', () => {
    expect(evalFilter(parseFilter('duration>=600')!, row({ duration: 600 }))).toBe(true)
    expect(evalFilter(parseFilter('duration<=0')!, row({ duration: undefined }))).toBe(true) // undefined -> 0
    expect(evalFilter(parseFilter('duration>=1')!, row({ duration: undefined }))).toBe(false)
    expect(evalFilter(parseFilter('duration=0')!, row({ duration: undefined }))).toBe(true)
  })

  it('body: uses bodyText() for equality and contains', () => {
    const r = row({ bodyText: () => 'the error text' })
    expect(evalFilter(parseFilter('body="the error text"')!, r)).toBe(true)
    expect(evalFilter(parseFilter('body=error')!, r)).toBe(false) // '=' is exact over the whole body text
    expect(evalFilter(parseFilter('body!=error')!, r)).toBe(true)
    expect(evalFilter(parseFilter('body contains error')!, r)).toBe(true)
  })

  it('body without bodyText falls back to specialMatch, and to false when neither exists', () => {
    const r = row({ specialMatch: (field, op, value) => field === 'body' && op === '=' && value === 'hit' })
    expect(evalFilter(parseFilter('body=hit')!, r)).toBe(true)
    expect(evalFilter(parseFilter('body=miss')!, r)).toBe(false)
    expect(evalFilter(parseFilter('body=hit')!, row())).toBe(false) // neither provider -> false
  })

  it('header.<name>: local headers (case-insensitive name), else specialMatch, else false', () => {
    const withHeaders = row({ headers: [{ name: 'Content-Type', value: 'text/html' }] })
    expect(evalFilter(parseFilter('header.content-type=text/html')!, withHeaders)).toBe(true)
    expect(evalFilter(parseFilter('header.content-type=application/json')!, withHeaders)).toBe(false)
    const specialOnly = row({ specialMatch: (f, _op, v) => f === 'header.x-auth' && v === 'tok' })
    expect(evalFilter(parseFilter('header.x-auth=tok')!, specialOnly)).toBe(true)
    expect(evalFilter(parseFilter('header.x-auth=tok')!, row())).toBe(false) // no headers, no specialMatch
  })

  it('query.<name>: local query map, else specialMatch', () => {
    const withQuery = row({ query: { page: '2' } })
    expect(evalFilter(parseFilter('query.page=2')!, withQuery)).toBe(true)
    expect(evalFilter(parseFilter('query.page!=2')!, withQuery)).toBe(false)
    expect(evalFilter(parseFilter('query.page=3')!, withQuery)).toBe(false)
    const specialOnly = row({ specialMatch: (f) => f === 'query.q' })
    expect(evalFilter(parseFilter('query.q=anything')!, specialOnly)).toBe(true)
  })

  it('unknown fields match nothing', () => {
    expect(evalFilter(parseFilter('nosuchfield=1')!, row())).toBe(false)
  })
})

describe('string ops via matchFilterStr / applyStr', () => {
  it('= = != contains !contains are exact/case-insensitive', () => {
    expect(matchFilterStr('Hello', 'hello', '=')).toBe(true)
    expect(matchFilterStr('Hello', 'ell', '!=')).toBe(true)
    expect(matchFilterStr('Hello', 'ell', 'contains')).toBe(true)
    expect(matchFilterStr('Hello', 'xyz', '!contains')).toBe(true)
    expect(matchFilterStr('Hello', 'xyz', '=')).toBe(false)
  })

  it('=~ / !~ use a case-insensitive regex; invalid regex yields false for both', () => {
    expect(matchFilterStr('Hello', '^hel', '=~')).toBe(true)
    expect(matchFilterStr('Hello', 'xyz', '!~')).toBe(true)
    expect(matchFilterStr('Hello', '(', '=~')).toBe(false)
    expect(matchFilterStr('Hello', '(', '!~')).toBe(false) // documented: bad regex never passes !~
  })

  it('numeric ops parse both sides as floats', () => {
    expect(matchFilterStr('10', '5', '>')).toBe(true)
    expect(matchFilterStr('10', '10', '<=')).toBe(true)
    expect(matchFilterStr('abc', '5', '>')).toBe(false) // parseFloat('abc') not finite
  })
})

describe('compileFilter cache + collectSpecialClauses + syntax check', () => {
  it('compileFilter caches identical AST instances per input string', () => {
    const a = compileFilter('status=404')
    const b = compileFilter('status=404')
    expect(b).toBe(a)
    expect(compileFilter('status=200')).not.toBe(a)
  })

  it('collectSpecialClauses returns unique body/header./query. clauses in order', () => {
    // note: '='-form clauses are used because 'body contains err' cannot form
    // a clause under the current tokenizer (word-op limitation, see above)
    const clauses = collectSpecialClauses('body=err && header.x-token=y || query.page=2 || body=err')
    expect(clauses).toEqual([
      { field: 'body', op: '=', value: 'err' },
      { field: 'header.x-token', op: '=', value: 'y' },
      { field: 'query.page', op: '=', value: '2' }
    ])
  })

  it('collectSpecialClauses returns [] for empty input and ignores plain clauses', () => {
    expect(collectSpecialClauses('')).toEqual([])
    expect(collectSpecialClauses('status=404 method=POST')).toEqual([])
  })

  it('the parser is lenient: filterSyntaxError returns null even for garbage (documented)', () => {
    expect(filterSyntaxError('status=404')).toBeNull()
    expect(filterSyntaxError('(((')).toBeNull() // unbalanced parens parse, never throw
    expect(filterSyntaxError('===' )).toBeNull()
    expect(filterSyntaxError('&&')).toBeNull()
  })

  it('FILTER_HELP_LINES is a non-empty list of strings', () => {
    expect(FILTER_HELP_LINES.length).toBeGreaterThan(5)
    expect(FILTER_HELP_LINES.every((l) => typeof l === 'string')).toBe(true)
  })
})
