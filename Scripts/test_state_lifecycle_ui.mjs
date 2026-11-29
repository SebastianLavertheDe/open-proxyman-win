// Real Electron regression: rule broadcasts, columns, window ownership and exit autosave.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-state-lifecycle-'))
const env = { ...process.env, OPX_STATE_LIFECYCLE_DIR: directory, OPENPROXYMAN_NO_SYSTEM_PROXY: '1' }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(createRequire(import.meta.url)('electron'), [path.join(root, 'Scripts/fixtures/state-lifecycle-ui.cjs')], {
  env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
})
let output = ''
child.stdout.on('data', chunk => { output += chunk })
child.stderr.on('data', chunk => { output += chunk })
const timer = setTimeout(() => child.kill(), 30_000)
try {
  const code = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(code, 0, fs.existsSync(path.join(directory, 'error.txt')) ? fs.readFileSync(path.join(directory, 'error.txt'), 'utf8') : output)
  const result = JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8'))
  const autosave = JSON.parse(fs.readFileSync(path.join(directory, 'storage/autosave.json'), 'utf8'))
  const transaction = autosave.transactions.find(t => t.id === result.transactionId)
  assert(transaction, 'exit autosave retains data even when the last window is empty')
  assert.equal(Buffer.from(transaction.response.body, 'base64').toString(), 'synthetic-autosave-fixture')
  assert(!output.includes('Engine exited'), output)
  console.log(`汇总: ${result.assertions + 3} 通过, 0 失败`)
} finally {
  clearTimeout(timer)
  console.log('Artifacts:', directory)
}
