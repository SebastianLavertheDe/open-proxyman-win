// Startup/rollback lifecycle verification — runs the Electron probe
// (out/main/probe.js) through both scenarios:
//   start-failure : occupied port -> {ok:false}, NO system-proxy takeover,
//                   engine survives and a retry succeeds
//   exit-restore  : successful start + takeover -> engine killed -> restore runs
// The probe uses a SystemProxyLike spy, so the registry is never touched.
// Usage: node Scripts/verify_startup_rollback.mjs   (run `npm run build` first)
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// require('electron') in plain node resolves to the Electron binary path
const electronBin = require(path.join(projectRoot, 'node_modules/electron'))
const probeJs = path.join(projectRoot, 'out', 'main', 'probe.js')

if (!fs.existsSync(probeJs)) {
  console.error('FAIL  out/main/probe.js missing — run `npm run build` first')
  process.exit(2)
}

function runScenario(scenario) {
  return new Promise((resolve) => {
    const env = { ...process.env, PROBE_SCENARIO: scenario, ELECTRON_ENABLE_LOGGING: '0' }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electronBin, [probeJs], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, failures: [`scenario ${scenario} timed out after 90s`], stdout, stderr })
    }, 90_000)
    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => (stderr += d.toString()))
    child.on('exit', (code) => {
      clearTimeout(timer)
      // the verdict is the last JSON line on stdout
      const lines = stdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'))
      let verdict = null
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line)
          if (parsed.probe === 'startup-rollback') verdict = parsed
        } catch {
          /* not JSON */
        }
      }
      if (!verdict) {
        resolve({ ok: false, failures: [`no verdict JSON (exit code ${code})`], stdout, stderr })
      } else {
        resolve({ ...verdict, exitCode: code })
      }
    })
  })
}

async function main() {
  let passed = 0
  let failed = 0
  for (const scenario of ['start-failure', 'exit-restore', 'exit-restore-twice', 'port-change']) {
    const r = await runScenario(scenario)
    if (r.ok) {
      passed++
      console.log(`PASS  ${scenario}`)
    } else {
      failed++
      console.log(`FAIL  ${scenario}: ${JSON.stringify(r.failures)}`)
      if (r.stderr && process.env.VERBOSE) console.error(r.stderr.slice(-2000))
    }
  }
  console.log('----------------------------------------------------------------------')
  console.log(`verify_startup_rollback: ${passed} passed / ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('verify fatal:', err)
  process.exit(2)
})
