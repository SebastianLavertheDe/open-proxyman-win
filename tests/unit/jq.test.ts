// jq.ts (shared jq subset interpreter) — complements Scripts/test_jq.mjs
// (which already covers identity/field/index/pipe/comma/alt/and-or/cmp/arith
// basics and the main builtins). Focus here: pipe composition, nested
// filters, string escapes, builtin edge cases and exact error messages.
import { describe, it, expect } from 'vitest'
import { compileJq, runJq, jqEvaluate, jqEvaluateSafe, JqError, type Json } from '../../src/shared/jq'

const out = (src: string, input: Json): Json[] => jqEvaluate(src, input)
const safe = (src: string, input: Json) => jqEvaluateSafe(src, input)

describe('pipe composition and nesting (beyond Scripts/test_jq.mjs)', () => {
  const data = { a: { b: { c: [1, 2, 3, 4] } } }
  it('long pipes thread outputs one-to-one', () => {
    expect(out('.a.b.c | length | . + 10', data)).toEqual([14])
    expect(out('[1,2] | .[0] | tostring', data)).toEqual(['1'])
  })

  it('pipes fan out: generator output feeds each stage', () => {
    expect(out('.a.b.c[] | . * 2', data)).toEqual([2, 4, 6, 8])
    expect(out('[.a.b.c[] | select(. > 2) | . * 10]', data)).toEqual([[30, 40]])
  })

  it('nested builtin filters: map(select(...) | ...)', () => {
    const items = [{ p: 10, t: 'a' }, { p: 30, t: 'b' }, { p: 5, t: 'c' }]
    expect(out('map(select(.p > 8) | .t)', items)).toEqual([['a', 'b']])
    expect(out('map(.p) | add / length', items)).toEqual([15])
  })

  it('comma inside pipes evaluates both branches per input', () => {
    expect(out('[1,2,3] | .[0], .[2]', data)).toEqual([1, 3])
  })

  it('indexing with multiple indices: .[0, 2] produces multiple outputs', () => {
    expect(out('[10, 20, 30] | .[0, 2]', null)).toEqual([10, 30])
  })

  it('recurse composed with filters: .. | numbers', () => {
    expect(out('[.a] | [.. | numbers]', data)).toEqual([[1, 2, 3, 4]])
  })

  it('object construction with generator values makes a cartesian product', () => {
    expect(out('{x: (1, 2)}', null)).toEqual([{ x: 1 }, { x: 2 }])
  })

  it('computed object keys: {(.k): 1}', () => {
    expect(out('{(.k): 1}', { k: 'name' })).toEqual([{ name: 1 }])
  })

  it('.["key-with-specials"] accesses non-identifier fields', () => {
    expect(out('.["a-b c"]', { 'a-b c': 'found' })).toEqual(['found'])
  })
})

describe('string escapes and tokenizer errors', () => {
  it('basic escapes n t r " \\ / work', () => {
    expect(out('"a\\nb\\tc\\\\d\\"e\\/f"', null)).toEqual(['a\nb\tc\\d"e/f'])
  })

  it('\\uXXXX escapes decode one BMP code unit', () => {
    expect(out('"\\u0041\\u00e9"', null)).toEqual(['Aé'])
  })

  it('invalid unicode escapes throw a specific error', () => {
    expect(safe('"\\u00zz"', null).ok).toBe(false)
    expect(safe('"\\u00zz"', null).error).toBe('Invalid unicode escape in string')
  })

  it('unknown escapes list themselves in the error message', () => {
    expect(safe('"\\x41"', null).error).toBe('escape sequence is not supported yet: \\x')
  })

  it('unterminated strings are a tokenizer error', () => {
    expect(safe('"no end', null).error).toBe('Unterminated string')
    expect(safe('.a."', null).error).toBe('Unterminated field string')
  })

  it('comments (# to end of line) are ignored', () => {
    expect(out('.a # trailing comment', { a: 1 })).toEqual([1])
    expect(out('.a | # comment inside\n. + 1', { a: 1 })).toEqual([2])
  })

  it('unexpected characters report themselves', () => {
    expect(safe('@foo', null).error).toBe("Unexpected character '@'")
  })

  it('parser errors: trailing tokens and unclosed brackets', () => {
    expect(safe('.a .b )', { a: { b: 1 } }).ok).toBe(false)
    expect(safe('[1, 2', null).error).toBe("Expected ']'")
    expect(safe('{a: 1', null).error).toBe("Expected '}'")
    expect(safe('', null).error).toBe('JQ expression is required')
  })

  it('if/reduce/def/as are rejected with Proxyman parity', () => {
    expect(safe('def f: 1; f', null).error).toBe("'def' is not supported in this jq subset")
    // 'as' never reaches the parser: the tokenizer rejects '$' first (documented)
    expect(safe('1 as $x | $x', null).error).toBe("Unexpected character '$'")
  })

  it('JqError is a real Error subclass', () => {
    expect(() => compileJq('(')).toThrow(JqError)
    try {
      compileJq(')')
    } catch (err) {
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).name).toBe('Error') // JqError does not override name (documented)
    }
  })
})

describe('builtin edge cases (not covered by Scripts/test_jq.mjs)', () => {
  it('length: string/arr/obj/null/number; boolean has none', () => {
    expect(out('length', 'abcd')).toEqual([4])
    expect(out('length', [1, 2])).toEqual([2])
    expect(out('length', { a: 1, b: 2, c: 3 })).toEqual([3])
    expect(out('length', null)).toEqual([0])
    expect(out('length', -42)).toEqual([42]) // abs
    expect(safe('length', true).error).toBe('boolean has no length')
  })

  it('utf8bytelength counts UTF-8 bytes and rejects non-strings', () => {
    expect(out('utf8bytelength', 'é')).toEqual([2])
    expect(out('utf8bytelength', '中文')).toEqual([6])
    expect(safe('utf8bytelength', 5).error).toBe('utf8bytelength requires a string')
  })

  it('keys on arrays gives indices; keys_unsorted preserves insertion order', () => {
    expect(out('keys', ['a', 'b'])).toEqual([[0, 1]])
    expect(out('keys_unsorted', { z: 1, a: 2 })).toEqual([['z', 'a']])
    expect(out('keys', { z: 1, a: 2 })).toEqual([['a', 'z']])
    expect(safe('keys', 5).error).toBe('keys requires an object, got number')
  })

  it('join flattens nulls to empty strings and rejects non-arrays', () => {
    expect(out('join("-")', [1, null, 'a'])).toEqual(['1--a'])
    expect(out('join("")', ['a', 'b'])).toEqual(['ab'])
    expect(safe('join(",")', 'str').error).toBe('join requires an array, got string')
  })

  it('split rejects non-string input', () => {
    expect(out('split(",")', 'a,b')).toEqual([['a', 'b']])
    expect(safe('split(",")', 5).error).toBe('split requires a string input')
  })

  it('ltrimstr/rtrimstr are no-ops on non-matching or non-string input', () => {
    expect(out('ltrimstr("ab")', 'abcd')).toEqual(['cd'])
    expect(out('ltrimstr("zz")', 'abcd')).toEqual(['abcd'])
    expect(out('rtrimstr("cd")', 'abcd')).toEqual(['ab'])
    expect(out('ltrimstr("a")', 5)).toEqual([5])
  })

  it('ascii case functions pass non-strings through', () => {
    expect(out('ascii_downcase', 'AbC')).toEqual(['abc'])
    expect(out('ascii_upcase', 'AbC')).toEqual(['ABC'])
    expect(out('ascii_downcase', 42)).toEqual([42])
  })

  it('tojson/fromjson round-trip; fromjson validates its input', () => {
    expect(out('tojson', { a: [1] })).toEqual(['{"a":[1]}'])
    expect(out('fromjson', '{"a":[1]}')).toEqual([{ a: [1] }])
    expect(safe('fromjson', 5).error).toBe('fromjson requires a string')
  })

  it('indices finds all positions in strings and arrays; scalar input -> null', () => {
    expect(out('indices("a")', 'banana')).toEqual([[1, 3, 5]])
    // array needles match whole elements via JSON.stringify equality (not substrings)
    expect(out('indices([2])', [1, [2], 3, [2]])).toEqual([[1, 3]])
    expect(out('indices([2])', [1, 2, 3, 2])).toEqual([[]]) // scalar 2 !== the array [2]
    expect(out('indices("z")', 'abc')).toEqual([[]])
    expect(out('indices("x")', 5)).toEqual([null])
    expect(out('index("a")', 'banana')).toEqual([1])
    expect(out('rindex("a")', 'banana')).toEqual([5])
    expect(out('index("z")', 'abc')).toEqual([null])
  })

  it('contains/inside work deeply on objects and arrays', () => {
    expect(out('contains({"a":{"b":1}})', { a: { b: 1, c: 2 } })).toEqual([true])
    expect(out('contains({"a":{"b":2}})', { a: { b: 1, c: 2 } })).toEqual([false])
    expect(out('inside(["a","b","c"])', ['b', 'c'])).toEqual([true])
    expect(out('contains("ell")', 'hello')).toEqual([true])
  })

  it('startswith/endswith require strings', () => {
    expect(out('startswith("ab")', 'abc')).toEqual([true])
    expect(safe('startswith("a")', 5).error).toBe('startswith requires strings')
  })

  it('group_by / unique_by / max_by / flatten depth', () => {
    // group_by emits ONE output: the array of groups -> double wrapping
    expect(out('group_by(.k)', [{ k: 'a', v: 1 }, { k: 'b', v: 2 }, { k: 'a', v: 3 }])).toEqual([
      [
        [{ k: 'a', v: 1 }, { k: 'a', v: 3 }],
        [{ k: 'b', v: 2 }]
      ]
    ])
    expect(out('unique_by(.k)', [{ k: 2, x: 1 }, { k: 1, x: 2 }, { k: 2, x: 3 }])).toEqual([[{ k: 1, x: 2 }, { k: 2, x: 1 }]])
    expect(out('max_by(.p)', [{ p: 3 }, { p: 9 }, { p: 1 }])).toEqual([{ p: 9 }])
    expect(out('flatten(1)', [[1, [2]], [3]])).toEqual([[1, [2], 3]])
  })

  it('range takes ;-separated args (comma makes ONE comma-node arg -> only firstOutput is used)', () => {
    expect(out('[range(2; 5)]', null)).toEqual([[2, 3, 4]])
    expect(out('[range(0; 10; 3)]', null)).toEqual([[0, 3, 6, 9]])
    expect(out('[range(5; 0; -2)]', null)).toEqual([[5, 3, 1]])
    expect(out('[range(0)]', null)).toEqual([[]])
    // documented: comma args collapse to the first output -> range(2, 5) == range(2)
    expect(out('[range(2, 5)]', null)).toEqual([[0, 1]])
  })

  it('add over empty arrays and strings; min/max of empty is null', () => {
    expect(out('add', [])).toEqual([null])
    expect(out('add', ['a', 'b'])).toEqual(['ab'])
    expect(out('min', [])).toEqual([null])
    expect(out('max', [])).toEqual([null])
  })

  it('empty / error without args / not / values / nulls', () => {
    expect(out('empty', 5)).toEqual([])
    expect(safe('. | error', 'boom').error).toBe('boom') // error() without args uses the input
    expect(out('not', true)).toEqual([false])
    expect(out('not', null)).toEqual([true])
    expect(out('values', null)).toEqual([])
    expect(out('values', 5)).toEqual([5])
    expect(out('nulls', null)).toEqual([null])
    expect(out('nulls', 5)).toEqual([])
  })

  it('type-predicate builtins each keep only their type', () => {
    const mixed: Json = [1, 's', null, true, [1], { o: 1 }]
    expect(out('[.[] | strings]', mixed)).toEqual([['s']])
    expect(out('[.[] | numbers]', mixed)).toEqual([[1]])
    expect(out('[.[] | booleans]', mixed)).toEqual([[true]])
    expect(out('[.[] | arrays]', mixed)).toEqual([[[1]]])
    expect(out('[.[] | objects]', mixed)).toEqual([[{ o: 1 }]])
    expect(out('[.[] | iterables]', mixed)).toEqual([[[1]]])
    expect(out('[.[] | scalars]', mixed)).toEqual([[1, 's', null, true]])
    expect(out('[.[] | finites]', mixed)).toEqual([[1]])
  })

  it('nan/infinite predicates', () => {
    const nanResult = out('isnan', Number.NaN)
    expect(nanResult).toHaveLength(1)
    expect(nanResult[0]).toBe(true)
    expect(out('isinfinite', Number.POSITIVE_INFINITY)).toEqual([true])
    expect(out('infinite | isnan', null)).toEqual([false])
    const inf = out('infinite', null)[0]
    expect(inf).toBe(Number.POSITIVE_INFINITY)
    expect(out('isnormal', 0)).toEqual([false])
  })

  it('sort orders by the jq total order: null < false < true < numbers < strings < arrays < objects', () => {
    const sorted = out('sort', [{ a: 1 }, [1], 's', true, 2, false, null])
    expect(sorted).toEqual([[null, false, true, 2, 's', [1], { a: 1 }]])
    expect(out('null < false', null)).toEqual([true])
    expect(out('"abc" < "abd"', null)).toEqual([true])
    expect(out('1 < "a"', null)).toEqual([true])
  })

  it('arith corner cases: subtract arrays, string repeat, positive modulo, errors', () => {
    expect(out('[1,2,3] - [2]', null)).toEqual([[1, 3]])
    expect(out('"ab" * 3', null)).toEqual(['ababab'])
    expect(out('"ab" * 0', null)).toEqual([null])
    expect(out('-7 % 3', null)).toEqual([2]) // ((l%r)+r)%r -> positive result
    expect(out('7 % -3', null)).toEqual([-2])
    expect(safe('"a" + 1', null).error).toBe('string and number cannot be added')
    expect(safe('"a" - "b"', null).error).toBe('string and string cannot be subtracted')
    expect(safe('1 / 0', null).error).toBe('division by zero')
    expect(safe('1 % 0', null).error).toBe('division by zero')
    expect(safe('"a" / "b"', null).error).toBe('string and string cannot be divided')
    expect(safe('"a" * [1]', null).error).toBe('string and array cannot be multiplied')
  })

  it('neg errors carry the type name', () => {
    expect(safe('-"x"', null).error).toBe('string cannot be negated')
    expect(safe('-true', null).error).toBe('boolean cannot be negated')
  })

  it('navigation error messages are exact', () => {
    expect(safe('.[0].foo', [1]).error).toBe('Cannot index number with "foo"')
    expect(safe('.foo', [1]).error).toBe('Cannot index array with "foo"')
    expect(safe('.[0]', 5).error).toBe('Cannot index number with number')
    expect(safe('.[]', 5).error).toBe('Cannot iterate over number')
    expect(safe('.[1:2]', 5).error).toBe('Cannot slice number')
    // optional access on a non-object returns null (not empty): evalField(opt) -> null
    expect(out('.foo?', [1])).toEqual([null])
    expect(out('.a?', 5)).toEqual([null])
    // FIXED: postfix '?' guards the WHOLE preceding expression (E? ≈ try E);
    // errors from the expression itself now produce empty output instead of
    // propagating (it used to compile to `expr | try .`, guarding nothing)
    expect(out('(.[])?', 5)).toEqual([])
    expect(out('.[]?', 5)).toEqual([])
    expect(out('..?', 5)).toEqual([5]) // recurse on a scalar yields the scalar
    expect(out('.a[]?', 5)).toEqual([]) // the field error is swallowed too
    expect(out('.a?.b?', { a: { b: 7 } })).toEqual([7]) // nested composition still works
    expect(safe('.a.b?', 5).error).toBe('Cannot index number with "a"') // a trailing field '?' binds to the last segment (jq convention)
    expect(out('(.a, .b)?', 5)).toEqual([]) // even comma generators are guarded
    expect(out('null.foo', null)).toEqual([null]) // null input -> null result, no error
    expect(out('.[5]', [1, 2])).toEqual([null]) // out-of-range -> null
    expect(out('.[-1]', [1, 2])).toEqual([2]) // negative index from the end
  })

  it('alt // treats errors and null/false on the left as empty', () => {
    expect(out('(error("x")) // 42', null)).toEqual([42])
    expect(out('(null, false) // 7', null)).toEqual([7])
    expect(out('(1, null) // 7', null)).toEqual([1]) // a truthy left output wins
  })

  it("'or' with a zero-output left side propagates 'expression produced no result'", () => {
    expect(safe('(empty) or true', null).error).toBe('expression produced no result')
  })

  it('slice forms on strings and arrays with negative/clamped bounds', () => {
    expect(out('.[1:3]', 'hello')).toEqual(['el'])
    expect(out('.[:2]', 'hello')).toEqual(['he'])
    expect(out('.[2:]', 'hello')).toEqual(['llo'])
    expect(out('.[-2:]', 'hello')).toEqual(['lo'])
    expect(out('.[1:]', [1, 2, 3])).toEqual([[2, 3]])
    expect(out('.[5:10]', [1, 2])).toEqual([[]]) // clamped
  })
})

describe('runJq / compileJq surface', () => {
  it('rejects non-progressing, non-finite and oversized ranges', () => {
    for (const expression of ['range(9007199254740992;9007199254740994;1)', 'range(0;1e309)', 'range(0;1000001)']) {
      expect(safe(expression, null).ok).toBe(false)
    }
    expect(out('range(3;0;-1)', null)).toEqual([3, 2, 1])
  })
  it('compileJq returns a reusable program', () => {
    const prog = compileJq('. + 1')
    expect(runJq(prog, 1)).toEqual([2])
    expect(runJq(prog, 41)).toEqual([42])
  })

  it('runJq returns every output stream (multi-output programs)', () => {
    expect(runJq(compileJq('.[]'), [1, 2, 3])).toEqual([1, 2, 3])
    expect(runJq(compileJq('empty'), 1)).toEqual([])
  })

  it('jqEvaluateSafe wraps syntax AND runtime errors in {ok:false,error}', () => {
    expect(safe('.foo(', null).ok).toBe(false)
    expect(safe('1/0', null)).toEqual({ ok: false, error: 'division by zero' })
    expect(safe('1', null)).toEqual({ ok: true, values: [1] })
  })

  it('empty output converts to the Proxyman no-results message', () => {
    expect(safe('empty', null)).toEqual({ ok: false, error: 'JQ processing failed or returned no results' })
  })
})
