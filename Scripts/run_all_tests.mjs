// Aggregate test runner: discovers Scripts/test_*.mjs and runs them sequentially.
// Usage:
//   node Scripts/run_all_tests.mjs                 # run all test_*.mjs
//   node Scripts/run_all_tests.mjs --only jq,chlz  # only files whose name contains "jq" or "chlz"
//   node Scripts/run_all_tests.mjs --fail-fast     # stop at the first failing suite
//   node Scripts/run_all_tests.mjs --suite-timeout 300  # per-suite watchdog, default 180s
//
// Not auto-run (listed in the manual section below):
//   - Scripts/test_loopback.py  (needs a manually started App listening on 9090)
//   - Scripts/verify_streaming.mjs (same manual requirement)

import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptDir, '..')

const args = process.argv.slice(2)
const failFast = args.includes('--fail-fast')
const suiteTimeoutIdx = args.indexOf('--suite-timeout')
const SUITE_TIMEOUT_MS =
  suiteTimeoutIdx >= 0 && Number(args[suiteTimeoutIdx + 1]) > 0
    ? Number(args[suiteTimeoutIdx + 1]) * 1000
    : 180_000 // watchdog: a hung suite (e.g. rare env-related stalls) must not wedge the whole run
const onlyIdx = args.indexOf('--only')
const onlyNames =
  onlyIdx >= 0 && args[onlyIdx + 1]
    ? args[onlyIdx + 1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : []

const allFiles = readdirSync(scriptDir)
  .filter((f) => /^test_.*\.mjs$/.test(f))
  .sort()

const files = onlyNames.length
  ? allFiles.filter((f) => onlyNames.some((n) => f.toLowerCase().includes(n)))
  : allFiles

if (onlyNames.length && files.length === 0) {
  console.error(`--only "${args[onlyIdx + 1]}" matched none of: ${allFiles.join(', ')}`)
  process.exit(1)
}

const MANUAL_ITEMS = [
  { name: 'test_loopback.py', note: 'manual（需运行中的 App 监听 9090）: npm run test:loopback' },
  { name: 'verify_streaming.mjs', note: 'manual（需运行中的 App 监听 9090）: node Scripts/verify_streaming.mjs' }
]

function parseCounts(stdout) {
  // Preferred: scripts' uniform Chinese summary line: `汇总: 12 通过, 0 失败`
  const zh = stdout.match(/汇总[:：]\s*(\d+)\s*通过\s*[,，]\s*(\d+)\s*失败/)
  if (zh) return { passed: Number(zh[1]), failed: Number(zh[2]) }
  // English fallback, e.g. "10 passed, 2 failed"
  const enP = stdout.match(/(\d+)\s*passed/i)
  const enF = stdout.match(/(\d+)\s*failed/i)
  if (enP || enF) return { passed: enP ? Number(enP[1]) : null, failed: enF ? Number(enF[1]) : null }
  return { passed: null, failed: null }
}

function fmtMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`
}

const results = []
let anyFail = false
let stoppedEarly = false

console.log(`\n=== open-proxyman-win test runner ===`)
console.log(`discovered ${allFiles.length} suite(s), selected ${files.length}${onlyNames.length ? ` (--only ${onlyNames.join(',')})` : ''}\n`)

for (const file of files) {
  const startedAt = Date.now()
  process.stdout.write(`\n--- [${file}] ---\n`)

  const res = spawnSync(process.execPath, [path.join(scriptDir, file)], {
    cwd: projectRoot,
    stdio: ['inherit', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: SUITE_TIMEOUT_MS,
    killSignal: 'SIGKILL'
  })

  // Stream the captured output live (stdout then stderr) so logs stay visible.
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)

  const durationMs = Date.now() - startedAt
  const counts = parseCounts(res.stdout || '')
  const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGKILL'
  const ok = !timedOut && res.status === 0
  if (!ok) anyFail = true
  results.push({ file, ok, timedOut, durationMs, counts, code: res.status, error: res.error?.message })

  if (!ok && failFast) {
    stoppedEarly = true
    break
  }
}

// Summary table
const nameW = Math.max(22, ...results.map((r) => r.file.length))
console.log(`\n=== 汇总 ===`)
console.log(`${'套件'.padEnd(nameW)}  结果    断言             耗时`)
console.log('-'.repeat(nameW + 44))
for (const r of results) {
  const status = r.ok ? 'PASS' : r.timedOut ? 'TIMEOUT' : 'FAIL'
  const assertions =
    r.counts.passed === null && r.counts.failed === null
      ? '(未解析)'
      : `${r.counts.passed ?? '?'} passed / ${r.counts.failed ?? '?'} failed`
  console.log(
    `${r.file.padEnd(nameW)}  ${status.padEnd(6)}  ${assertions.padEnd(16)}  ${fmtMs(r.durationMs)}`
  )
}

const totalPassed = results.reduce((s, r) => s + (r.counts.passed ?? 0), 0)
const totalFailed = results.reduce((s, r) => s + (r.counts.failed ?? 0), 0)
const totalMs = results.reduce((s, r) => s + r.durationMs, 0)
const failCount = results.filter((r) => !r.ok).length

console.log('-'.repeat(nameW + 44))
console.log(
  `${results.length} 套件: ${results.length - failCount} PASS, ${failCount} FAIL` +
    (stoppedEarly ? '（--fail-fast 提前终止）' : '')
)
console.log(`总断言: ${totalPassed} passed / ${totalFailed} failed（解析自各脚本输出）`)
console.log(`总耗时: ${fmtMs(totalMs)}`)

// Manual suites (never auto-run)
console.log(`\n=== manual（未自动运行）===`)
for (const m of MANUAL_ITEMS) console.log(`- ${m.name}: ${m.note}`)

process.exit(anyFail ? 1 : 0)
