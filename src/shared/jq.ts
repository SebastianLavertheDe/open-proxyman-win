// jq subset interpreter for the JSON view filter bar (third mode next to
// Search / JSON Path). Grammar + builtin set mirror Proxyman's bundled pure-JS
// jq subset: identity, field access, .[expr] indexing, slices, .[] iteration,
// optional '?', recursive descent '..', pipe '|', comma ',', alternative '//',
// and/or, comparisons, arithmetic, [..]/{..} construction, literals, and the
// documented builtin function table. Not supported (like Proxyman): string
// escapes beyond the basics, string interpolation, variables, if/reduce,
// user-defined functions.
//
// jq is a streaming language: every filter maps ONE input to ZERO or more
// outputs, so evaluation returns Json[] everywhere.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export class JqError extends Error {}

/* ------------------------------- tokenizer ------------------------------- */

type Tok =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'ident'; v: string }
  | { t: 'field'; v: string }
  | { t: 'op'; v: string }

const OPERATORS = ['|=', '//', '==', '!=', '<=', '>=', '|', ',', '.', '[', ']', '{', '}', '(', ')', ':', ';', '<', '>', '+', '-', '*', '/', '%', '?', '=']
const IDENT_START = /[a-zA-Z_]/
const IDENT_PART = /[a-zA-Z0-9_]/

function tokenize(src: string): Tok[] {
  const toks: Tok[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '"') {
      // strings: basic escapes only (\( interpolation unsupported, like Proxyman)
      let out = ''
      i++
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') {
          const n = src[i + 1]
          if (n === '(') throw new JqError('String interpolation is not supported in this jq subset')
          const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/' }
          if (n === 'u') {
            const hex = src.slice(i + 2, i + 6)
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16))
              i += 6
              continue
            }
            throw new JqError('Invalid unicode escape in string')
          }
          if (n === undefined || map[n] === undefined) throw new JqError(`escape sequence is not supported yet: \\${n ?? ''}`)
          out += map[n]
          i += 2
          continue
        }
        out += src[i]
        i++
      }
      if (src[i] !== '"') throw new JqError('Unterminated string')
      i++
      toks.push({ t: 'str', v: out })
      continue
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(src.slice(i))
      if (!m) throw new JqError('Invalid number')
      toks.push({ t: 'num', v: parseFloat(m[0]) })
      i += m[0].length
      continue
    }
    if (IDENT_START.test(c)) {
      let j = i
      while (j < src.length && IDENT_PART.test(src[j])) j++
      toks.push({ t: 'ident', v: src.slice(i, j) })
      i = j
      continue
    }
    if (c === '.' && i + 1 < src.length && (IDENT_START.test(src[i + 1]) || src[i + 1] === '"')) {
      // .key or ."key" (field shorthand)
      i++
      if (src[i] === '"') {
        const end = src.indexOf('"', i + 1)
        if (end < 0) throw new JqError('Unterminated field string')
        toks.push({ t: 'field', v: src.slice(i + 1, end) })
        i = end + 1
        continue
      }
      let j = i
      while (j < src.length && IDENT_PART.test(src[j])) j++
      if (j === i) throw new JqError('Expected field name after .')
      toks.push({ t: 'field', v: src.slice(i, j) })
      i = j
      continue
    }
    if (c === '.' && src.slice(i, i + 2) === '..') {
      toks.push({ t: 'op', v: '..' })
      i += 2
      continue
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i))
    if (!op) throw new JqError(`Unexpected character '${c}'`)
    toks.push({ t: 'op', v: op })
    i += op.length
  }
  return toks
}

/* --------------------------------- parser -------------------------------- */

// Precedence (low -> high): pipe, comma, alternative //, or, and, compare, +- , */%
type Node =
  | { k: 'identity' }
  | { k: 'recurse' }
  | { k: 'field'; name: string; opt: boolean }
  | { k: 'index'; expr: Node; opt: boolean }
  | { k: 'slice'; from?: Node; to?: Node; opt?: boolean }
  | { k: 'iterate'; opt: boolean }
  | { k: 'pipe'; left: Node; right: Node }
  | { k: 'comma'; left: Node; right: Node }
  | { k: 'alt'; left: Node; right: Node }
  | { k: 'or'; left: Node; right: Node }
  | { k: 'and'; left: Node; right: Node }
  | { k: 'cmp'; op: string; left: Node; right: Node }
  | { k: 'arith'; op: string; left: Node; right: Node }
  | { k: 'neg'; expr: Node }
  | { k: 'literal'; v: Json }
  | { k: 'array'; expr?: Node }
  | { k: 'object'; entries: { key: Node | string; value?: Node }[] }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'try'; expr: Node }
  | { k: 'paren'; expr: Node }

class Parser {
  private pos = 0
  constructor(private toks: Tok[]) {}

  private peek(): Tok | undefined {
    return this.toks[this.pos]
  }
  private isOp(v: string): boolean {
    const t = this.peek()
    return t?.t === 'op' && t.v === v
  }
  private isIdent(v: string): boolean {
    const t = this.peek()
    return t?.t === 'ident' && t.v === v
  }
  private eat(v: string): boolean {
    if (this.isOp(v)) {
      this.pos++
      return true
    }
    return false
  }
  private expectOp(v: string): void {
    if (!this.eat(v)) throw new JqError(`Expected '${v}'`)
  }

  parse(): Node {
    const n = this.parsePipe()
    if (this.pos < this.toks.length) throw new JqError(`Unexpected token after expression`)
    return n
  }

  private parsePipe(): Node {
    let left = this.parseComma()
    while (this.eat('|')) left = { k: 'pipe', left, right: this.parseComma() }
    return left
  }

  private parseComma(): Node {
    let left = this.parseAlt()
    while (this.eat(',')) left = { k: 'comma', left, right: this.parseAlt() }
    return left
  }

  private parseAlt(): Node {
    let left = this.parseOr()
    while (this.eat('//')) left = { k: 'alt', left, right: this.parseOr() }
    return left
  }

  private parseOr(): Node {
    let left = this.parseAnd()
    while (this.isIdent('or')) {
      this.pos++
      left = { k: 'or', left, right: this.parseAnd() }
    }
    return left
  }

  private parseAnd(): Node {
    let left = this.parseCompare()
    while (this.isIdent('and')) {
      this.pos++
      left = { k: 'and', left, right: this.parseCompare() }
    }
    return left
  }

  private parseCompare(): Node {
    const left = this.parseAdditive()
    const t = this.peek()
    if (t?.t === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.v)) {
      this.pos++
      return { k: 'cmp', op: t.v, left, right: this.parseAdditive() }
    }
    return left
  }

  private parseAdditive(): Node {
    let left = this.parseMultiplicative()
    for (;;) {
      if (this.eat('+')) left = { k: 'arith', op: '+', left, right: this.parseMultiplicative() }
      else if (this.eat('-')) left = { k: 'arith', op: '-', left, right: this.parseMultiplicative() }
      else return left
    }
  }

  private parseMultiplicative(): Node {
    let left = this.parseUnary()
    for (;;) {
      if (this.eat('*')) left = { k: 'arith', op: '*', left, right: this.parseUnary() }
      else if (this.eat('/')) left = { k: 'arith', op: '/', left, right: this.parseUnary() }
      else if (this.eat('%')) left = { k: 'arith', op: '%', left, right: this.parseUnary() }
      else return left
    }
  }

  private parseUnary(): Node {
    if (this.eat('-')) return { k: 'neg', expr: this.parsePostfix() }
    return this.parsePostfix()
  }

  /** postfix chains: .key, [..], .[], ?, .. compose with the base via pipe */
  private parsePostfix(): Node {
    let node = this.parsePrimary()
    for (;;) {
      const t = this.peek()
      if (t?.t === 'field') {
        this.pos++
        const seg: Node = { k: 'field', name: t.v, opt: false }
        node = this.eat('?') ? { k: 'pipe', left: node, right: { k: 'try', expr: seg } } : { k: 'pipe', left: node, right: seg }
        continue
      }
      if (t?.t === 'op' && t.v === '.') {
        // .["k"] / .[] / .[expr] — the '[' branch handles the rest
        const next = this.toks[this.pos + 1]
        if (next?.t === 'op' && next.v === '[') {
          this.pos++
          continue
        }
        break
      }
      if (t?.t === 'op' && t.v === '[') {
        this.pos++
        node = this.parseBracket(node)
        continue
      }
      if (t?.t === 'op' && t.v === '?') {
        this.pos++
        // postfix '?' guards the WHOLE expression built so far (jq: E? ≈ try E),
        // so errors thrown by any earlier step are swallowed as empty output too
        node = { k: 'try', expr: node }
        continue
      }
      if (t?.t === 'op' && t.v === '..') {
        this.pos++
        node = { k: 'pipe', left: node, right: { k: 'recurse' } }
        continue
      }
      break
    }
    return node
  }

  private parseBracket(base: Node): Node {
    // '[' already consumed
    const withBase = (n: Node): Node => ({ k: 'pipe', left: base, right: n })
    if (this.eat(']')) return withBase({ k: 'iterate', opt: false })
    if (this.eat(':')) {
      const to = this.parsePipe()
      this.expectOp(']')
      return withBase({ k: 'slice', to })
    }
    const expr = this.parsePipe()
    if (this.eat(':')) {
      if (this.eat(']')) return withBase({ k: 'slice', from: expr })
      const to = this.parsePipe()
      this.expectOp(']')
      return withBase({ k: 'slice', from: expr, to })
    }
    this.expectOp(']')
    return withBase({ k: 'index', expr, opt: false })
  }

  private parsePrimary(): Node {
    const t = this.peek()
    if (!t) throw new JqError('Unexpected end of expression')
    if (t.t === 'num') {
      this.pos++
      return { k: 'literal', v: t.v }
    }
    if (t.t === 'str') {
      this.pos++
      return { k: 'literal', v: t.v }
    }
    if (t.t === 'field') {
      this.pos++
      return { k: 'field', name: t.v, opt: this.eat('?') }
    }
    if (t.t === 'op' && t.v === '.') {
      // ".", ".[...]" handled by postfix; "." alone = identity
      this.pos++
      return { k: 'identity' }
    }
    if (t.t === 'op' && t.v === '..') {
      this.pos++
      return { k: 'recurse' }
    }
    if (t.t === 'op' && t.v === '(') {
      this.pos++
      const e = this.parsePipe()
      this.expectOp(')')
      return e
    }
    if (t.t === 'op' && t.v === '[') {
      this.pos++
      if (this.eat(']')) return { k: 'array' }
      const e = this.parsePipe()
      this.expectOp(']')
      return { k: 'array', expr: e }
    }
    if (t.t === 'op' && t.v === '{') {
      this.pos++
      return this.parseObject()
    }
    if (t.t === 'ident') {
      const name = t.v
      if (name === 'null') {
        this.pos++
        return { k: 'literal', v: null }
      }
      if (name === 'true') {
        this.pos++
        return { k: 'literal', v: true }
      }
      if (name === 'false') {
        this.pos++
        return { k: 'literal', v: false }
      }
      if (name === 'if' || name === 'reduce' || name === 'def' || name === 'as') {
        throw new JqError(`'${name}' is not supported in this jq subset`)
      }
      this.pos++
      const args: Node[] = []
      if (this.eat('(')) {
        args.push(this.parsePipe())
        while (this.eat(';')) args.push(this.parsePipe())
        this.expectOp(')')
      }
      return { k: 'call', name, args }
    }
    throw new JqError(`Unexpected token '${(t as Tok).t === 'op' ? (t as { v: string }).v : (t as { t: string; v?: string }).v ?? (t as { t: string }).t}'`)
  }

  private parseObject(): Node {
    const entries: { key: Node | string; value?: Node }[] = []
    if (this.eat('}')) return { k: 'object', entries }
    for (;;) {
      const t = this.peek()
      if (!t) throw new JqError('Unterminated object construction')
      if (t.t === 'str') {
        this.pos++
        const key = t.v
        if (this.eat(':')) entries.push({ key, value: this.parseAlt() })
        else entries.push({ key })
      } else if (t.t === 'ident' || t.t === 'field') {
        const key = t.t === 'ident' ? t.v : t.v
        this.pos++
        if (this.eat(':')) entries.push({ key, value: this.parseAlt() })
        else entries.push({ key })
      } else if (t.t === 'op' && (t.v === '(' || t.v === '.')) {
        const keyExpr = this.parsePostfix()
        if (this.eat(':')) entries.push({ key: keyExpr, value: this.parseAlt() })
        else throw new JqError('Computed object keys require an explicit value')
      } else {
        throw new JqError('Invalid object key')
      }
      if (this.eat(',')) continue
      this.expectOp('}')
      return { k: 'object', entries }
    }
  }

  private expectParenExpr(): Node {
    const e = this.parsePipe()
    this.expectOp(')')
    return e
  }
}

/* ------------------------------ evaluation ------------------------------- */

type Eval = (node: Node, input: Json, out: Json[]) => void

const truthy = (v: Json): boolean => v !== null && v !== false

function typeName(v: Json): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v === 'object' ? 'object' : typeof v
}

function deepContains(a: Json, b: Json): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a.includes(b)
  if (Array.isArray(a)) return (b as Json[]).every((bi) => a.some((ai) => deepContains(ai, bi)))
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return Object.entries(b as Record<string, Json>).every(([k, bv]) => k in (a as Record<string, Json>) && deepContains((a as Record<string, Json>)[k], bv))
  }
  return a === b
}

function cmpValues(a: Json, b: Json): number {
  // jq total order: null < false < true < numbers < strings < arrays < objects
  const rank = (v: Json): number => (v === null ? 0 : v === false ? 1 : v === true ? 2 : typeof v === 'number' ? 3 : typeof v === 'string' ? 4 : Array.isArray(v) ? 5 : 6)
  const ra = rank(a)
  const rb = rank(b)
  if (ra !== rb) return ra - rb
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0
  return 0
}

function firstOutput(evalNode: Eval, node: Node, input: Json): Json {
  const out: Json[] = []
  evalNode(node, input, out)
  if (out.length === 0) throw new JqError('expression produced no result')
  return out[0]
}

function evalField(name: string, input: Json, opt: boolean): Json {
  if (input === null) return null
  if (typeof input === 'object' && !Array.isArray(input)) return (input as Record<string, Json>)[name] ?? null
  if (opt) return null
  throw new JqError(`Cannot index ${typeName(input)} with "${name}"`)
}

function evalIndex(exprVal: Json, input: Json, opt: boolean): Json {
  if (typeof exprVal === 'string') return evalField(exprVal, input, opt)
  if (typeof exprVal === 'number') {
    if (Array.isArray(input)) {
      const i = exprVal < 0 ? input.length + exprVal : exprVal
      return input[i] ?? null
    }
    if (input === null) return null
    if (opt) return null
    throw new JqError(`Cannot index ${typeName(input)} with number`)
  }
  if (exprVal === null && input === null) return null
  if (opt) return null
  throw new JqError(`Cannot index ${typeName(input)} with ${typeName(exprVal)}`)
}

function makeBuiltinEval(): Eval {
  let remaining = 200_000
  const evalNode: Eval = (node, input, out) => {
    if (--remaining < 0 || out.length > 100_000) throw new JqError('JQ computation limit exceeded')
    switch (node.k) {
      case 'identity':
        out.push(input)
        return
      case 'recurse': {
        const walk = (v: Json): void => {
          if (--remaining < 0 || out.length >= 100_000) throw new JqError('JQ computation limit exceeded')
          out.push(v)
          if (Array.isArray(v)) v.forEach(walk)
          else if (v && typeof v === 'object') Object.values(v).forEach(walk)
        }
        walk(input)
        return
      }
      case 'field':
        out.push(evalField(node.name, input, node.opt))
        return
      case 'index': {
        const exprOut: Json[] = []
        evalNode(node.expr, input, exprOut)
        for (const ev of exprOut) out.push(evalIndex(ev, input, node.opt))
        return
      }
      case 'slice': {
        if (input === null) {
          out.push(null)
          return
        }
        if (!Array.isArray(input) && typeof input !== 'string') {
          if (node.opt) return
          throw new JqError(`Cannot slice ${typeName(input)}`)
        }
        const n = (input as string | Json[]).length
        const from = node.from ? Math.trunc(Number(firstOutput(evalNode, node.from, input))) : 0
        const to = node.to ? Math.trunc(Number(firstOutput(evalNode, node.to, input))) : n
        const clampedFrom = from < 0 ? Math.max(0, n + from) : Math.min(n, from)
        const clampedTo = to < 0 ? Math.max(0, n + to) : Math.min(n, to)
        out.push((input as string | Json[]).slice(clampedFrom, clampedTo) as Json)
        return
      }
      case 'iterate': {
        const values = Array.isArray(input) ? input : input && typeof input === 'object' ? Object.values(input) : null
        if (values && values.length + out.length > 100_000) throw new JqError('JQ output limit exceeded')
        if (values) values.forEach((v) => out.push(v))
        else if (!node.opt) throw new JqError(`Cannot iterate over ${typeName(input)}`)
        return
      }
      case 'pipe': {
        const mid: Json[] = []
        evalNode(node.left, input, mid)
        for (const m of mid) evalNode(node.right, m, out)
        return
      }
      case 'comma':
        evalNode(node.left, input, out)
        evalNode(node.right, input, out)
        return
      case 'alt': {
        const leftOut: Json[] = []
        try {
          evalNode(node.left, input, leftOut)
        } catch {
          /* errors count as empty */
        }
        const truthies = leftOut.filter(truthy)
        if (truthies.length > 0) out.push(...truthies)
        else evalNode(node.right, input, out)
        return
      }
      case 'or': {
        const a = firstOutput(evalNode, node.left, input)
        out.push(truthy(a) ? true : truthy(firstOutput(evalNode, node.right, input)))
        return
      }
      case 'and': {
        const a = firstOutput(evalNode, node.left, input)
        out.push(!truthy(a) ? false : truthy(firstOutput(evalNode, node.right, input)))
        return
      }
      case 'cmp': {
        const l = firstOutput(evalNode, node.left, input)
        const r = firstOutput(evalNode, node.right, input)
        let res: boolean
        switch (node.op) {
          case '==':
            res = JSON.stringify(l) === JSON.stringify(r)
            break
          case '!=':
            res = JSON.stringify(l) !== JSON.stringify(r)
            break
          case '<':
            res = cmpValues(l, r) < 0
            break
          case '<=':
            res = cmpValues(l, r) <= 0
            break
          case '>':
            res = cmpValues(l, r) > 0
            break
          default:
            res = cmpValues(l, r) >= 0
        }
        out.push(res)
        return
      }
      case 'arith': {
        const l = firstOutput(evalNode, node.left, input)
        const r = firstOutput(evalNode, node.right, input)
        out.push(arith(node.op, l, r))
        return
      }
      case 'neg': {
        const v = firstOutput(evalNode, node.expr, input)
        if (typeof v !== 'number') throw new JqError(`${typeName(v)} cannot be negated`)
        out.push(-v)
        return
      }
      case 'literal':
        out.push(node.v)
        return
      case 'array': {
        if (!node.expr) {
          out.push([])
          return
        }
        const items: Json[] = []
        evalNode(node.expr, input, items)
        out.push(items)
        return
      }
      case 'object': {
        // cartesian product over entry outputs (jq semantics); common single
        // case is one output per entry
        const results: Record<string, Json>[] = [{}]
        for (const entry of node.entries) {
          const keyOuts: string[] = []
          if (typeof entry.key === 'string') keyOuts.push(entry.key)
          else {
            const ko: Json[] = []
            evalNode(entry.key, input, ko)
            for (const k of ko) keyOuts.push(String(k))
          }
          const valueOuts: Json[][] = [[]]
          if (entry.value !== undefined) {
            valueOuts.length = 0
            const vo: Json[] = []
            evalNode(entry.value, input, vo)
            valueOuts.push(vo)
          } else {
            // shorthand {key}: value = .key
            valueOuts.length = 0
            valueOuts.push([evalField(String(entry.key), input, true)])
          }
          const next: Record<string, Json>[] = []
          for (const base of results) {
            for (const k of keyOuts) {
              for (const vs of valueOuts) {
                for (const v of vs) next.push({ ...base, [k]: v })
              }
            }
          }
          results.length = 0
          results.push(...next)
        }
        out.push(...results)
        return
      }
      case 'call':
        out.push(...evalCall(node, input, evalNode))
        return
      case 'try': {
        try {
          evalNode(node.expr, input, out)
        } catch {
          /* errors produce empty output (jq '?') */
        }
        return
      }
      case 'paren':
        evalNode(node.expr, input, out)
        return
    }
  }
  return evalNode
}

function arith(op: string, l: Json, r: Json): Json {
  if (op === '+') {
    if (l === null) return r
    if (r === null) return l
    if (typeof l === 'number' && typeof r === 'number') return l + r
    if (typeof l === 'string' && typeof r === 'string') return l + r
    if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r]
    if (l && r && typeof l === 'object' && typeof r === 'object') return { ...l, ...r }
    throw new JqError(`${typeName(l)} and ${typeName(r)} cannot be added`)
  }
  if (op === '-') {
    if (typeof l === 'number' && typeof r === 'number') return l - r
    if (Array.isArray(l) && Array.isArray(r)) return l.filter((x) => !r.some((y) => JSON.stringify(x) === JSON.stringify(y)))
    throw new JqError(`${typeName(l)} and ${typeName(r)} cannot be subtracted`)
  }
  if (typeof l === 'number' && typeof r === 'number') {
    switch (op) {
      case '*':
        return l * r
      case '/':
        if (r === 0) throw new JqError('division by zero')
        return l / r
      case '%':
        return r === 0 ? (() => {
          throw new JqError('division by zero')
        })() : ((l % r) + r) % r
    }
  }
  if (op === '*' && typeof l === 'string' && typeof r === 'number') return r <= 0 ? null : l.repeat(Math.trunc(r))
  throw new JqError(`${typeName(l)} and ${typeName(r)} cannot be ${op === '*' ? 'multiplied' : op === '/' ? 'divided' : 'divided'}`)
}

/* ------------------------------- builtins -------------------------------- */

function evalCall(node: { k: 'call'; name: string; args: Node[] }, input: Json, ev: Eval): Json[] {
  const name = node.name
  const args = node.args
  const one = (): Json => firstOutput(ev, args[0], input)

  const needArray = (v: Json, fn: string): Json[] => {
    if (!Array.isArray(v)) throw new JqError(`${fn} requires an array, got ${typeName(v)}`)
    return v
  }
  const needObject = (v: Json, fn: string): Record<string, Json> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new JqError(`${fn} requires an object, got ${typeName(v)}`)
    return v as Record<string, Json>
  }

  switch (name) {
    case 'empty':
      return []
    case 'error':
      throw new JqError(args.length > 0 ? String(one()) : String(input))
    case 'length': {
      if (input === null) return [0]
      if (typeof input === 'string' || Array.isArray(input)) return [input.length]
      if (typeof input === 'object') return [Object.keys(input).length]
      if (typeof input === 'number') return [Math.abs(input)]
      throw new JqError('boolean has no length')
    }
    case 'utf8bytelength': {
      if (typeof input !== 'string') throw new JqError('utf8bytelength requires a string')
      return [new TextEncoder().encode(input).length]
    }
    case 'keys': {
      if (Array.isArray(input)) return [input.map((_, i) => i)]
      return [Object.keys(needObject(input, 'keys')).sort()]
    }
    case 'keys_unsorted': {
      if (Array.isArray(input)) return [input.map((_, i) => i)]
      return [Object.keys(needObject(input, 'keys_unsorted'))]
    }
    case 'has': {
      const k = one()
      if (typeof k === 'string') return [k in needObject(input, 'has')]
      if (typeof k === 'number') return [Number(k) < needArray(input, 'has').length]
      throw new JqError('has requires a string or number key')
    }
    case 'in': {
      const container = one()
      if (Array.isArray(container)) return [input !== null && Number(input) < container.length]
      return [String(input) in needObject(container, 'in')]
    }
    case 'map': {
      if (!args[0]) throw new JqError('map requires a filter')
      const arr = needArray(input, 'map')
      const res: Json[] = []
      for (const item of arr) ev(args[0], item, res)
      return [res]
    }
    case 'select': {
      if (!args[0]) throw new JqError('select requires a filter')
      const res: Json[] = []
      ev(args[0], input, res)
      return res.some(truthy) ? [input] : []
    }
    case 'to_entries': {
      const obj = needObject(input, 'to_entries')
      return [Object.entries(obj).map(([k, v]) => ({ key: k, value: v }))]
    }
    case 'from_entries': {
      const arr = needArray(input, 'from_entries')
      const obj: Record<string, Json> = {}
      for (const e of arr) {
        const rec = (e ?? {}) as Record<string, Json>
        const key = rec.key ?? rec.k ?? rec.name ?? rec.Name
        const value = rec.value ?? rec.v
        obj[String(key)] = value ?? null
      }
      return [obj]
    }
    case 'with_entries': {
      if (!args[0]) throw new JqError('with_entries requires a filter')
      const obj = needObject(input, 'with_entries')
      const entries = Object.entries(obj).map(([k, v]) => ({ key: k, value: v } as Json))
      const mapped: Json[] = []
      for (const e of entries) ev(args[0], e, mapped)
      const obj2: Record<string, Json> = {}
      for (const e of mapped) {
        const rec = (e ?? {}) as Record<string, Json>
        obj2[String(rec.key ?? rec.k ?? rec.name)] = rec.value ?? null
      }
      return [obj2]
    }
    case 'add': {
      const arr = input === null ? [] : needArray(input, 'add')
      if (arr.length === 0) return [null]
      let acc: Json = arr[0]
      for (let i = 1; i < arr.length; i++) acc = arith('+', acc, arr[i])
      return [acc]
    }
    case 'any': {
      if (args[0]) {
        const arr = needArray(input, 'any')
        return [arr.some((x) => {
          const o: Json[] = []
          ev(args[0], x, o)
          return o.some(truthy)
        })]
      }
      if (Array.isArray(input)) return [input.some(truthy)]
      throw new JqError('any requires an array')
    }
    case 'all': {
      if (args[0]) {
        const arr = needArray(input, 'all')
        return [arr.every((x) => {
          const o: Json[] = []
          ev(args[0], x, o)
          return o.some(truthy)
        })]
      }
      if (Array.isArray(input)) return [input.every(truthy)]
      throw new JqError('all requires an array')
    }
    case 'flatten': {
      const arr = needArray(input, 'flatten')
      const depth = args.length > 0 ? Number(one()) : 1e9
      const flat = (xs: Json[], d: number): Json[] => {
        const out: Json[] = []
        for (const x of xs) {
          if (Array.isArray(x) && d > 0) out.push(...flat(x, d - 1))
          else out.push(x)
        }
        return out
      }
      return [flat(arr, depth)]
    }
    case 'range': {
      const nums = args.map((a) => Number(firstOutput(ev, a, input)))
      const [from, to, step] = nums.length === 1 ? [0, nums[0], 1] : nums.length === 2 ? [nums[0], nums[1], 1] : [nums[0], nums[1], nums[2]]
      const out: Json[] = []
      if (![from, to, step].every(Number.isFinite) || step === 0 || from + step === from) {
        throw new JqError('range requires finite bounds and a step that advances')
      }
      if (Math.max(0, Math.ceil((to - from) / step)) > 100_000) throw new JqError('JQ range limit exceeded (100000 values)')
      for (let v = from; step > 0 ? v < to : v > to; v += step) {
        if (out.length >= 100_000 || v + step === v) throw new JqError('JQ range limit exceeded')
        out.push(v)
      }
      return out
    }
    case 'floor': {
      const v = input
      if (typeof v !== 'number') throw new JqError('floor requires a number')
      return [Math.floor(v)]
    }
    case 'sqrt': {
      const v = input
      if (typeof v !== 'number') throw new JqError('sqrt requires a number')
      return [Math.sqrt(v)]
    }
    case 'tonumber': {
      const v = input
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
      if (Number.isNaN(n)) throw new JqError(`cannot be parsed as a number`)
      return [n]
    }
    case 'tostring':
      return [typeof input === 'string' ? input : JSON.stringify(input)]
    case 'type':
      return [typeName(input)]
    case 'not':
      return [!truthy(input)]
    case 'values':
      return input !== null ? [input] : []
    case 'nulls':
      return input === null ? [input] : []
    case 'strings':
      return typeof input === 'string' ? [input] : []
    case 'numbers':
      return typeof input === 'number' ? [input] : []
    case 'booleans':
      return typeof input === 'boolean' ? [input] : []
    case 'arrays':
      return Array.isArray(input) ? [input] : []
    case 'objects':
      return input && typeof input === 'object' && !Array.isArray(input) ? [input] : []
    case 'iterables':
      return Array.isArray(input) ? [input] : []
    case 'scalars':
      return input === null || typeof input !== 'object' ? [input] : []
    case 'sort': {
      const arr = [...needArray(input, 'sort')]
      arr.sort(cmpValues)
      return [arr]
    }
    case 'sort_by': {
      if (!args[0]) throw new JqError('sort_by requires a filter')
      const arr = [...needArray(input, 'sort_by')]
      arr.sort((a, b) => cmpValues(firstOutput(ev, args[0], a), firstOutput(ev, args[0], b)))
      return [arr]
    }
    case 'group_by': {
      if (!args[0]) throw new JqError('group_by requires a filter')
      const arr = [...needArray(input, 'group_by')]
      const keyed = arr.map((x) => ({ x, k: firstOutput(ev, args[0], x) }))
      keyed.sort((a, b) => cmpValues(a.k, b.k))
      const groups: Json[][] = []
      let cur: Json[] = []
      let curKey: Json | undefined
      for (const { x, k } of keyed) {
        if (curKey !== undefined && JSON.stringify(k) !== JSON.stringify(curKey)) {
          groups.push(cur)
          cur = []
        }
        curKey = k
        cur.push(x)
      }
      if (cur.length > 0) groups.push(cur)
      return [groups]
    }
    case 'unique': {
      const arr = [...needArray(input, 'unique')]
      arr.sort(cmpValues)
      const out: Json[] = []
      for (const x of arr) if (out.length === 0 || JSON.stringify(out[out.length - 1]) !== JSON.stringify(x)) out.push(x)
      return [out]
    }
    case 'unique_by': {
      if (!args[0]) throw new JqError('unique_by requires a filter')
      const arr = [...needArray(input, 'unique_by')]
      const keyed = arr.map((x) => ({ x, k: firstOutput(ev, args[0], x) }))
      keyed.sort((a, b) => cmpValues(a.k, b.k))
      const out: Json[] = []
      let lastKey: string | undefined
      for (const { x, k } of keyed) {
        const ks = JSON.stringify(k)
        if (ks !== lastKey) {
          out.push(x)
          lastKey = ks
        }
      }
      return [out]
    }
    case 'min':
    case 'max': {
      const arr = needArray(input, name)
      if (arr.length === 0) return [null]
      let best = arr[0]
      for (const x of arr.slice(1)) {
        const c = cmpValues(x, best)
        if ((name === 'min' && c < 0) || (name === 'max' && c > 0)) best = x
      }
      return [best]
    }
    case 'min_by':
    case 'max_by': {
      if (!args[0]) throw new JqError(`${name} requires a filter`)
      const arr = needArray(input, name)
      if (arr.length === 0) return [null]
      let best = arr[0]
      let bestKey = firstOutput(ev, args[0], best)
      for (const x of arr.slice(1)) {
        const k = firstOutput(ev, args[0], x)
        const c = cmpValues(k, bestKey)
        if ((name === 'min_by' && c < 0) || (name === 'max_by' && c > 0)) {
          best = x
          bestKey = k
        }
      }
      return [best]
    }
    case 'reverse': {
      if (typeof input === 'string') return [input.split('').reverse().join('')]
      return [[...needArray(input, 'reverse')].reverse()]
    }
    case 'contains': {
      const b = one()
      return [deepContains(input, b)]
    }
    case 'inside': {
      const b = one()
      return [deepContains(b, input)]
    }
    case 'startswith': {
      const b = one()
      if (typeof input !== 'string' || typeof b !== 'string') throw new JqError('startswith requires strings')
      return [input.startsWith(b)]
    }
    case 'endswith': {
      const b = one()
      if (typeof input !== 'string' || typeof b !== 'string') throw new JqError('endswith requires strings')
      return [input.endsWith(b)]
    }
    case 'indices': {
      const b = one()
      if (typeof input === 'string' && typeof b === 'string') {
        const out: Json[] = []
        let i = input.indexOf(b)
        while (i >= 0) {
          out.push(i)
          i = input.indexOf(b, i + 1)
        }
        return [out]
      }
      if (Array.isArray(input)) {
        const needle = JSON.stringify(b)
        const out: number[] = []
        input.forEach((x, i) => {
          if (JSON.stringify(x) === needle) out.push(i)
        })
        return [out]
      }
      return [null]
    }
    case 'index': {
      const o = evalCall({ k: 'call', name: 'indices', args }, input, ev)[0] as Json[] | null
      return [Array.isArray(o) && o.length > 0 ? o[0] : null]
    }
    case 'rindex': {
      const o = evalCall({ k: 'call', name: 'indices', args }, input, ev)[0] as Json[] | null
      return [Array.isArray(o) && o.length > 0 ? o[o.length - 1] : null]
    }
    case 'join': {
      const sep = one()
      const arr = needArray(input, 'join')
      return [arr.map((x) => (x === null ? '' : String(x))).join(String(sep))]
    }
    case 'split': {
      const sep = one()
      if (typeof input !== 'string') throw new JqError('split requires a string input')
      return [input.split(String(sep))]
    }
    case 'ltrimstr': {
      const b = one()
      return [typeof input === 'string' && typeof b === 'string' && input.startsWith(b) ? input.slice(b.length) : input]
    }
    case 'rtrimstr': {
      const b = one()
      return [typeof input === 'string' && typeof b === 'string' && input.endsWith(b) ? input.slice(0, -b.length) : input]
    }
    case 'ascii_downcase':
      return [typeof input === 'string' ? input.toLowerCase() : input]
    case 'ascii_upcase':
      return [typeof input === 'string' ? input.toUpperCase() : input]
    case 'tojson':
      return [JSON.stringify(input)]
    case 'fromjson': {
      const s = input
      if (typeof s !== 'string') throw new JqError('fromjson requires a string')
      return [JSON.parse(s) as Json]
    }
    case 'normals':
    case 'finites':
      return typeof input === 'number' && Number.isFinite(input) ? [input] : []
    case 'infinite':
      return [Number.POSITIVE_INFINITY]
    case 'nan':
      return [Number.NaN]
    case 'isinfinite':
      return [input === Number.POSITIVE_INFINITY || input === Number.NEGATIVE_INFINITY]
    case 'isnan':
      return [typeof input === 'number' && Number.isNaN(input)]
    case 'isfinite':
      return [typeof input === 'number' && Number.isFinite(input)]
    case 'isnormal':
      return [typeof input === 'number' && input !== 0 && Number.isFinite(input)]
    case 'combinations':
      throw new JqError(`unknown function 'combinations'`)
    case 'env':
    case 'input':
    case 'inputs':
    case 'debug':
      throw new JqError(`unknown function '${name}'`)
    default:
      throw new JqError(`unknown function '${name}'`)
  }
}

/* ---------------------------- public surface ----------------------------- */

export type JqProgram = Node

/** Parse a jq expression; throws JqError on syntax errors. */
export function compileJq(src: string): JqProgram {
  const trimmed = src.trim()
  if (!trimmed) throw new JqError('JQ expression is required')
  return new Parser(tokenize(trimmed)).parse()
}

/** Evaluate a compiled program against one input; returns all outputs. */
export function runJq(program: JqProgram, input: Json): Json[] {
  const out: Json[] = []
  makeBuiltinEval()(program, input, out)
  return out
}

/** Convenience: parse + evaluate. Throws JqError on syntax/runtime errors. */
export function jqEvaluate(src: string, input: Json): Json[] {
  return runJq(compileJq(src), input)
}

/** Evaluate with Proxyman-style error contract: returns outputs or throws
 * with the same user-facing message Proxyman shows. */
export function jqEvaluateSafe(src: string, input: Json): { ok: true; values: Json[] } | { ok: false; error: string } {
  try {
    if (!src.trim()) return { ok: false, error: 'JQ expression is required' }
    const values = jqEvaluate(src, input)
    if (values.length === 0) return { ok: false, error: 'JQ processing failed or returned no results' }
    return { ok: true, values }
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'JQ processing failed or returned no results' }
  }
}
