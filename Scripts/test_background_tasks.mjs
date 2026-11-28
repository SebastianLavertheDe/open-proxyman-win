// Real worker integration: jq rejection/recovery and off-thread atomic session I/O.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import assert from 'node:assert/strict'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-background-test-'))
buildSync({ entryPoints: [path.join(root, 'src/main/background-tasks.ts')], outfile: path.join(temporary, 'host.cjs'), bundle: true, platform: 'node', format: 'cjs' })
const built = path.join(root, 'out/main/background-worker.js')
fs.writeFileSync(path.join(temporary, 'background-worker.js'), fs.readFileSync(built, 'utf8').replace(/require\("(\.\/[^"\n]+)"\)/g, (_all, ref) => `require(${JSON.stringify(path.resolve(path.dirname(built), ref))})`))
const { runBackgroundTask, stopBackgroundTasks } = await import(pathToFileURL(path.join(temporary, 'host.cjs')))
let passed = 0
const check = (message, value) => { assert.ok(value, message); passed++; console.log('PASS ', message) }
try {
  const bad = await runBackgroundTask('jq', { expression: 'range(9007199254740992;9007199254740994;1)', data: null })
  check('non-progressing jq returns a bounded error', bad.ok === false)
  const good = await runBackgroundTask('jq', { expression: '.value + 1', data: { value: 41 } })
  check('worker continues serving jq after rejection', good.ok && good.values[0] === 42)
  const filePath = path.join(temporary, 'session.json')
  const value = { transactions: [{ body: 'x'.repeat(8 * 1024 * 1024) }] }
  let heartbeat = 0
  const interval = setInterval(() => heartbeat++, 1)
  try {
    await runBackgroundTask('writeJson', { filePath, value })
    const restored = await runBackgroundTask('readJson', { filePath })
    check('large session JSON round-trips through the worker', restored.transactions[0].body.length === value.transactions[0].body.length)
    check('main event loop remains responsive during JSON conversion', heartbeat > 0)
  } finally { clearInterval(interval) }
  await assert.rejects(runBackgroundTask('readJson', { filePath: path.join(temporary, 'missing.json') }))
  check('file failure preserves the queue for subsequent work', (await runBackgroundTask('jq', { expression: '1', data: null })).ok)
  check('atomic save leaves no temporary files after success', !fs.readdirSync(temporary).some((name) => name.includes('.opx-tmp')))
  console.log(`\n汇总: ${passed} 通过, 0 失败`)
} finally {
  stopBackgroundTasks()
}
