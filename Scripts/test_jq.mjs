// Unit test for the jq subset interpreter (src/shared/jq.ts).
// Transpiles the single TS file with esbuild (a project transitive dep) and
// runs assertions against the documented grammar/builtins.
// Usage: node Scripts/test_jq.mjs
import { buildSync } from 'esbuild'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-jq-'))
const outfile = path.join(tmp, 'jq.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/shared/jq.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral'
})
const { jqEvaluateSafe, jqEvaluate, compileJq } = await import('file:///' + outfile.replace(/\\/g, '/'))

let passed = 0
let failed = 0
const check = (name, ok, extra = '') => {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const data = {
  store: {
    name: 'x',
    book: [
      { title: 'a1', price: 10, tags: ['x', 'y'] },
      { title: 'b2', price: 25, tags: [] },
      { title: 'c3', price: 5, tags: ['z'] }
    ]
  },
  n: 3
}

/* grammar */
check('identity .', eq(jqEvaluateSafe('.', data).values, [data]))
check('field .n', eq(jqEvaluateSafe('.n', data).values, [3]))
check('deep field .store.name', eq(jqEvaluateSafe('.store.name', data).values, ['x']))
check('missing field -> null', eq(jqEvaluateSafe('.nope', data).values, [null]))
check('index .["n"]', eq(jqEvaluateSafe('.["n"]', data).values, [3]))
check('iterate .store.book[]', eq(jqEvaluateSafe('.store.book[]', data).values.length, 3))
check('slice .n[0:2] on array', eq(jqEvaluateSafe('[1,2,3] | .[1:2]', data).values, [[2]]))
check('optional ? on number swallows error', jqEvaluateSafe('.n.foo? // 42', data).values?.[0] === 42)
check('error without ? on number', jqEvaluateSafe('.n.foo', data).ok === false)
check('pipe', eq(jqEvaluateSafe('.store | .name', data).values, ['x']))
check('comma', eq(jqEvaluateSafe('.n, .store.name', data).values, [3, 'x']))
check('alternative //', eq(jqEvaluateSafe('.nope // 42', data).values, [42]))
check('alternative passes truthy', eq(jqEvaluateSafe('.n // 42', data).values, [3]))
check('recursive descent ..', jqEvaluateSafe('..', { a: { b: 1 } }).values.length === 3)
check('array construction', eq(jqEvaluateSafe('[.store.book[].price]', data).values, [[10, 25, 5]]))
check('object construction', eq(jqEvaluateSafe('{count: .n, name: .store.name}', data).values, [{ count: 3, name: 'x' }]))
check('object shorthand {n}', eq(jqEvaluateSafe('{n}', data).values, [{ n: 3 }]))
check('negation', eq(jqEvaluateSafe('-.n', data).values, [-3]))

/* operators */
check('compare <', eq(jqEvaluateSafe('.store.book[0].price < .n', data).values, [false]))
check('==', eq(jqEvaluateSafe('.n == 3', data).values, [true]))
check('!=', eq(jqEvaluateSafe('.n != 3', data).values, [false]))
check('and/or', eq(jqEvaluateSafe('.n == 3 and .store.name == "x"', data).values, [true]))
check('arith +', eq(jqEvaluateSafe('.n + 1', data).values, [4]))
check('arith %', eq(jqEvaluateSafe('.n % 2', data).values, [1]))
check('string concat', eq(jqEvaluateSafe('.store.name + "!"', data).values, ['x!']))

/* builtins */
check('length', eq(jqEvaluateSafe('.store.book | length', data).values, [3]))
check('keys', eq(jqEvaluateSafe('.store | keys', data).values, [['book', 'name']]))
check('has', eq(jqEvaluateSafe('.store | has("book")', data).values, [true]))
check('map', eq(jqEvaluateSafe('.store.book | map(.price)', data).values, [[10, 25, 5]]))
check('select', eq(jqEvaluateSafe('.store.book[] | select(.price > 10) | .title', data).values, ['b2']))
check('to_entries/from_entries roundtrip', eq(jqEvaluateSafe('{a: 1} | to_entries | from_entries', data).values, [{ a: 1 }]))
check('with_entries', eq(jqEvaluateSafe('{a: 1} | with_entries({key: "b", value: .value})', data).values, [{ b: 1 }]))
check('add', eq(jqEvaluateSafe('[1,2,3] | add', data).values, [6]))
check('any/all', eq(jqEvaluateSafe('[true, false] | any', data).values, [true]) && eq(jqEvaluateSafe('[true, false] | all', data).values, [false]))
check('flatten', eq(jqEvaluateSafe('[[1,[2]],3] | flatten', data).values, [[1, 2, 3]]))
check('range', eq(jqEvaluateSafe('[range(3)]', data).values, [[0, 1, 2]]))
check('floor/sqrt', eq(jqEvaluateSafe('9 | sqrt', data).values, [3]) && eq(jqEvaluateSafe('2.7 | floor', data).values, [2]))
check('tonumber/tostring/type', eq(jqEvaluateSafe('"5" | tonumber', data).values, [5]) && eq(jqEvaluateSafe('.n | tostring', data).values, ['3']) && eq(jqEvaluateSafe('.n | type', data).values, ['number']))
check('sort/unique/reverse', eq(jqEvaluateSafe('[3,1,3,2] | sort', data).values, [[1, 2, 3, 3]]) && eq(jqEvaluateSafe('[3,1,3] | unique', data).values, [[1, 3]]) && eq(jqEvaluateSafe('[1,2] | reverse', data).values, [[2, 1]]))
check('sort_by', eq(jqEvaluateSafe('.store.book | sort_by(.price) | .[0].title', data).values, ['c3']))
check('min/max/min_by/max_by', eq(jqEvaluateSafe('.store.book | min_by(.price) | .title', data).values, ['c3']) && eq(jqEvaluateSafe('[1,5,2] | max', data).values, [5]))
check('contains', eq(jqEvaluateSafe('"hello" | contains("ell")', data).values, [true]))
check('startswith/endswith', eq(jqEvaluateSafe('"abc" | startswith("ab")', data).values, [true]) && eq(jqEvaluateSafe('"abc" | endswith("bc")', data).values, [true]))
check('type filters', eq(jqEvaluateSafe('[1,"a",null] | map(type)', data).values, [['number', 'string', 'null']]))
check('error() -> Proxyman message', jqEvaluateSafe('.n | error("boom")', data).error === 'boom')
check('unknown function error', jqEvaluateSafe('.n | nope', data).error === "unknown function 'nope'")
check('empty output -> Proxyman message', jqEvaluateSafe('.store.book[] | select(.price > 99)', data).error === 'JQ processing failed or returned no results')
check('if not supported (Proxyman parity)', jqEvaluateSafe('if .n then 1 else 2 end', data).ok === false)
check('string interpolation rejected (Proxyman parity)', jqEvaluateSafe('"\\(.n)"', data).ok === false)

/* real-world jq on traffic-like JSON */
check('real-world query', eq(
  jqEvaluateSafe('.store.book[] | select(.price < 20) | {t: .title}', data).values,
  [{ t: 'a1' }, { t: 'c3' }]
))

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
