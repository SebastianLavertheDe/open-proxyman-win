// Advanced traffic filter expression engine.
//
// Grammar (case-insensitive field names):
//   expr    := term (('||' | 'OR') term)*
//   term    := factor (('&&' | 'AND')? factor)*        // adjacent factors = AND
//   factor  := '(' expr ')' | clause
//   clause  := field op value | '/' regexp '/' | freeText
//   field   := status|method|domain|host|path|url|scheme|port|app|client|
//              type|contentType|body|size|duration|state|comment|header.<name>|query.<name>
//   op      := = != contains !contains =~ !~ > < >= <=
//   value   := bareword | "quoted string" | number
//   regexp  := JS regular expression body (no flags)
//
// Bare free text matches method/host/path/status/process substring (legacy behavior).
// Examples:
//   status=404 && method=POST
//   domain contains api.example.com || url =~ /\/v[12]\//
//   body contains "error" && type=json
//   size>10kb && duration>500

export interface FilterRowInput {
  method: string
  host: string
  port?: number
  path: string
  scheme: string
  status?: number
  contentType?: string
  app?: string
  state?: string
  comment?: string
  requestSize?: number
  responseSize?: number
  size: number // request+response bytes
  duration?: number
  /** remote server IP (row attribution) */
  ip?: string
  /** highlight palette index 0-5 (undefined = none) */
  highlight?: number
  /** request/response looks like GraphQL */
  graphql?: boolean
  /** lazily provided body text (decoded) for body contains checks */
  bodyText?: () => string | undefined
  headers?: { name: string; value: string }[]
  query?: Record<string, string>
  /**
   * Engine-backed resolver for body/header./query. clauses (rows carry no
   * bodies). Returns undefined while the search is pending → clause not
   * matched yet; local rows resolve synchronously inside the store.
   */
  specialMatch?: (field: string, op: string, value: string) => boolean | undefined
}

const HIGHLIGHT_NAMES = ['red', 'yellow', 'green', 'blue', 'purple', 'gray']

type Op = '=' | '!=' | 'contains' | '!contains' | '=~' | '!~' | '>' | '<' | '>=' | '<='

interface Clause {
  kind: 'clause'
  field: string
  op: Op
  value: string
}

interface FreeText {
  kind: 'freetext'
  value: string
}

interface RegExpClause {
  kind: 'regexp'
  re: RegExp
}

type Factor = Clause | FreeText | RegExpClause | { kind: 'group'; expr: Node }
type Node = { kind: 'or'; items: Node[] } | { kind: 'and'; items: Node[] } | Factor

const OPS: Op[] = ['!=', '=~', '!~', '>=', '<=', '=', '>', '<', '!contains', 'contains']

class Tokenizer {
  private pos = 0
  constructor(private src: string) {}

  next(): { type: 'lparen' | 'rparen' | 'or' | 'and' | 'clause' | 'freetext'; text?: string } | null {
    this.skipWs()
    if (this.pos >= this.src.length) return null
    const rest = this.src.slice(this.pos)
    if (rest.startsWith('(')) {
      this.pos++
      return { type: 'lparen' }
    }
    if (rest.startsWith(')')) {
      this.pos++
      return { type: 'rparen' }
    }
    if (/^(\|\||\bOR\b)/i.test(rest)) {
      this.pos += rest.startsWith('||') ? 2 : (rest.match(/^OR/i)?.[0].length ?? 2)
      return { type: 'or' }
    }
    if (/^(&&|\bAND\b)/i.test(rest)) {
      this.pos += rest.startsWith('&&') ? 2 : (rest.match(/^AND/i)?.[0].length ?? 2)
      return { type: 'and' }
    }
    // /regexp/ literal
    if (rest.startsWith('/')) {
      const end = findRegexEnd(rest)
      if (end > 0) {
        this.pos += end
        return { type: 'clause', text: rest.slice(0, end) }
      }
    }
    if (rest.startsWith('"')) {
      const end = rest.indexOf('"', 1)
      const text = end > 0 ? rest.slice(1, end) : rest.slice(1)
      this.pos += end > 0 ? end + 1 : rest.length
      return { type: 'freetext', text }
    }
    // token: bareword or field op value clause
    const m = /^[\w.\-[\]]+/.exec(rest)
    if (!m) {
      this.pos++
      return { type: 'freetext', text: rest[0] }
    }
    let token = m[0]
    const gap = rest.slice(token.length).match(/^\s*/)?.[0] ?? ''
    let after = rest.slice(token.length + gap.length)
    const op = OPS.find((o) => after.startsWith(o))
    if (op) {
      let valuePart = after.slice(op.length)
      const vm = valuePart.match(/^\s*("(?:\\.|[^"\\])*"|[^\s()]+|\/(?!.*\/).+?\/[a-z]*)/i)
      if (vm) {
        this.pos += token.length + gap.length + op.length + vm[0].length
        token += op + vm[1].trim()
        return { type: 'clause', text: token }
      }
      // operator without value: treat token as free text
    }
    this.pos += token.length
    // bareword followed by (more) free text tokens: freetext
    return { type: 'freetext', text: token }
  }

  private skipWs(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos])) this.pos++
  }
}

function findRegexEnd(rest: string): number {
  // starts with '/'; find closing unescaped '/'
  for (let i = 1; i < rest.length; i++) {
    if (rest[i] === '\\') {
      i++
      continue
    }
    if (rest[i] === '/') {
      // include trailing flags
      let end = i + 1
      while (end < rest.length && /[a-z]/.test(rest[end])) end++
      return end
    }
  }
  return -1
}

/** Parse a filter expression; null/empty yields null. Throws SyntaxError on bad syntax. */
export function parseFilter(input: string): Node | null {
  const src = input.trim()
  if (!src) return null
  const tokens: { type: string; text?: string }[] = []
  const tz = new Tokenizer(src)
  for (;;) {
    const t = tz.next()
    if (!t) break
    tokens.push(t as { type: string; text?: string })
  }
  let pos = 0
  const peek = (): { type: string; text?: string } | undefined => tokens[pos]

  function parseOr(): Node {
    const items: Node[] = [parseAnd()]
    while (peek()?.type === 'or') {
      pos++
      items.push(parseAnd())
    }
    return items.length === 1 ? items[0] : { kind: 'or', items }
  }

  function parseAnd(): Node {
    const items: Node[] = [parseFactor()]
    for (;;) {
      const t = peek()
      if (t?.type === 'and') {
        pos++
        items.push(parseFactor())
      } else if (t && (t.type === 'clause' || t.type === 'freetext' || t.type === 'lparen')) {
        items.push(parseFactor())
      } else break
    }
    return items.length === 1 ? items[0] : { kind: 'and', items }
  }

  function parseFactor(): Node {
    const t = peek()
    if (!t) return { kind: 'freetext', value: '' }
    if (t.type === 'lparen') {
      pos++
      const inner = parseOr()
      if (peek()?.type === 'rparen') pos++
      return { kind: 'group', expr: inner }
    }
    if (t.type === 'rparen') {
      pos++
      return { kind: 'freetext', value: '' }
    }
    pos++
    if (t.type === 'freetext') return { kind: 'freetext', value: t.text ?? '' }
    const text = t.text ?? ''
    // /regexp/ or /regexp/flags
    if (text.startsWith('/')) {
      const lastSlash = text.lastIndexOf('/')
      const body = lastSlash > 0 ? text.slice(1, lastSlash) : text.slice(1)
      const flags = lastSlash > 0 ? text.slice(lastSlash + 1) : ''
      try {
        return { kind: 'regexp', re: new RegExp(body, flags.includes('i') ? flags : flags + 'i') }
      } catch {
        return { kind: 'freetext', value: text }
      }
    }
    // field op value
    const clause = /^([\w.\-[\]]+)(!=|=~|!~|>=|<=|=|>|<|!contains|contains)(.*)$/.exec(text)
    if (clause) return { kind: 'clause', field: clause[1].toLowerCase(), op: clause[2] as Op, value: unquote(clause[3].trim()) }
    return { kind: 'freetext', value: text }
  }

  const node = parseOr()
  return node
}

function unquote(v: string): string {
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) { try { return JSON.parse(v) } catch { return v.slice(1, -1) } }
  return v
}

const SIZE_RE = /^([\d.]+)\s*(b|kb|mb|gb|k|m|g)?$/i

function parseSize(v: string): number {
  const m = SIZE_RE.exec(v.trim())
  if (!m) return parseFloat(v) || 0
  const n = parseFloat(m[1])
  const unit = (m[2] ?? 'b').toLowerCase()
  const mult = unit === 'kb' || unit === 'k' ? 1024 : unit === 'mb' || unit === 'm' ? 1024 * 1024 : unit === 'gb' || unit === 'g' ? 1024 * 1024 * 1024 : 1
  return n * mult
}

function compareNumeric(a: number, b: number, op: Op): boolean {
  switch (op) {
    case '>': return a > b
    case '<': return a < b
    case '>=': return a >= b
    case '<=': return a <= b
    case '=': return a === b
    case '!=': return a !== b
    default: return false
  }
}

function evalClause(c: Clause, row: FilterRowInput): boolean {
  const field = c.field
  const value = c.value.toLowerCase()
  const truthy = (s: string | undefined | null): string => (s ?? '').toLowerCase()

  switch (field) {
    case 'requestheaders': case 'responseheaders': case 'requestbody': case 'responsebody': return row.specialMatch?.(field, c.op, c.value) ?? false
    case 'querystring': return applyStr(row.path.split('?')[1]?.toLowerCase() ?? '', value, c.op)
    case 'requestsize': return compareNumeric(row.requestSize ?? 0, parseSize(c.value), c.op)
    case 'responsesize': return compareNumeric(row.responseSize ?? 0, parseSize(c.value), c.op)
    case 'status':
      if (row.status === undefined) return c.op === '!=' || c.op === '!contains'
      return ['=', '!=', '>', '<', '>=', '<='].includes(c.op) ? compareNumeric(row.status, parseInt(value, 10) || 0, c.op) : applyStr(String(row.status), value, c.op)
    case 'method':
      return applyStr(row.method.toLowerCase(), value, c.op)
    case 'domain':
    case 'host':
      return applyStr(row.host.toLowerCase(), value, c.op)
    case 'path':
      return applyStr(row.path.toLowerCase(), value, c.op)
    case 'url':
      return applyStr(`${row.scheme}://${row.host}${row.path}`.toLowerCase(), value, c.op)
    case 'scheme':
      return applyStr(row.scheme.toLowerCase(), value, c.op)
    case 'port':
      return compareNumeric(row.port ?? (row.scheme === 'https' ? 443 : 80), parseInt(value, 10) || 0, c.op)
    case 'app':
    case 'client':
      return applyStr(truthy(row.app), value, c.op)
    case 'type':
    case 'contenttype':
      return applyStr(truthy(row.contentType), value, c.op)
    case 'state':
      return applyStr(truthy(row.state), value, c.op)
    case 'comment':
      return applyStr(truthy(row.comment), value, c.op)
    case 'ip':
      return applyStr(truthy(row.ip), value, c.op)
    case 'color': {
      const name = row.highlight === undefined ? 'none' : (HIGHLIGHT_NAMES[row.highlight] ?? 'none')
      if (c.op === '=' || c.op === 'contains') return name === value
      if (c.op === '!=') return name !== value
      return false
    }
    case 'graphql': {
      const truth = /^(true|yes|1)$/i.test(value)
      return c.op === '=' ? row.graphql === truth : c.op === '!=' ? row.graphql !== truth : false
    }
    case 'body': {
      if (row.bodyText) {
        const text = row.bodyText()?.toLowerCase() ?? ''
        return applyStr(text, value, c.op)
      }
      return row.specialMatch?.(field, c.op, c.value) ?? false
    }
    case 'size':
      return compareNumeric(row.size, parseSize(c.value), c.op)
    case 'duration':
      return compareNumeric(row.duration ?? 0, parseInt(c.value, 10) || 0, c.op)
    default:
      // header.<name> / query.<name>
      if (field.startsWith('header.')) {
        if (row.headers) {
          const name = field.slice(7).toLowerCase()
          const found = row.headers.find((h) => h.name.toLowerCase() === name)?.value
          return applyStr(truthy(found), value, c.op)
        }
        return row.specialMatch?.(field, c.op, c.value) ?? false
      }
      if (field.startsWith('query.')) {
        if (row.query) {
          const name = field.slice(6)
          return applyStr(truthy(row.query[name]), value, c.op)
        }
        return row.specialMatch?.(field, c.op, c.value) ?? false
      }
      return false
  }
}

function applyStr(hay: string, needle: string, op: Op): boolean {
  switch (op) {
    case '=': return hay === needle
    case '!=': return hay !== needle
    case 'contains': return hay.includes(needle)
    case '!contains': return !hay.includes(needle)
    case '=~':
    case '!~': {
      let re: RegExp
      try {
        re = new RegExp(needle, 'i')
      } catch {
        return false
      }
      return op === '=~' ? re.test(hay) : !re.test(hay)
    }
    default: {
      const n = parseFloat(needle)
      const h = parseFloat(hay)
      return Number.isFinite(n) && Number.isFinite(h) && compareNumeric(h, n, op)
    }
  }
}

function evalNode(node: Node, row: FilterRowInput): boolean {
  switch (node.kind) {
    case 'or':
      return node.items.some((n) => evalNode(n, row))
    case 'and':
      return node.items.every((n) => evalNode(n, row))
    case 'group':
      return evalNode(node.expr, row)
    case 'clause':
      return evalClause(node, row)
    case 'regexp':
      return node.re.test(`${row.method} ${row.host}${row.path} ${row.status ?? ''} ${row.app ?? ''} ${row.contentType ?? ''}`)
    case 'freetext': {
      const needle = node.value.toLowerCase()
      if (!needle) return true
      const hay = `${row.method} ${row.host}${row.path} ${row.status ?? ''} ${row.app ?? ''}`.toLowerCase()
      return hay.includes(needle)
    }
  }
}

const filterCache = new Map<string, Node | null>()

/** Parsed expression cache; throws on syntax errors so UI can flag them. */
export function compileFilter(input: string): Node | null {
  const cached = filterCache.get(input)
  if (cached !== undefined) return cached
  const node = parseFilter(input)
  if (filterCache.size > 200) filterCache.clear()
  filterCache.set(input, node)
  return node
}

/** Evaluate a compiled filter against a row. */
export function evalFilter(node: Node | null, row: FilterRowInput): boolean {
  if (!node) return true
  return evalNode(node, row)
}

/** Unique body/header./query. clauses inside an expression (engine-searched). */
export function collectSpecialClauses(input: string): { field: string; op: string; value: string }[] {
  const node = compileFilter(input)
  if (!node) return []
  const out = new Map<string, { field: string; op: string; value: string }>()
  const walk = (n: Node): void => {
    if (n.kind === 'or' || n.kind === 'and') {
      n.items.forEach(walk)
      return
    }
    if (n.kind === 'group') {
      walk(n.expr)
      return
    }
    if (n.kind === 'clause' && (['body', 'requestbody', 'responsebody', 'requestheaders', 'responseheaders'].includes(n.field) || n.field.startsWith('header.') || n.field.startsWith('query.'))) {
      out.set(JSON.stringify({ field: n.field, op: n.op, value: n.value }), { field: n.field, op: n.op, value: n.value })
    }
  }
  walk(node)
  return [...out.values()]
}

/** Shared string matcher (also used by the store for locally imported rows). */
export function matchFilterStr(hay: string, needle: string, op: Op): boolean {
  return applyStr(hay.toLowerCase(), needle.toLowerCase(), op)
}

/** Quick syntax check for UI feedback: returns error message or null. */
export function filterSyntaxError(input: string): string | null {
  try {
    compileFilter(input)
    return null
  } catch (err) {
    return (err as Error).message
  }
}

export const FILTER_HELP_LINES: string[] = [
  'Free text searches method/host/path/status/app (substring).',
  'field=value        e.g. status=404  method=POST  domain=api.example.com',
  'field contains x   e.g. body contains "error"  path contains /v1/',
  'field =~ /re/      e.g. url =~ /\\/v[12]\\//   (regex, JS syntax)',
  'Numbers:           size>10kb  duration>500  status>=400',
  'Combine:           a && b || c      group with ( ... )',
  'Fields: status method domain path url scheme port app type body size',
  '         duration state comment ip color graphql header.<name> query.<name>',
  "color=red|yellow|green|blue|purple|gray|none   graphql=true",
  '/regexp/           standalone regex over method host path status app type',
  '"quoted text"      literal search incl. spaces'
]
