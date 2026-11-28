// Real application, isolated profile; no Windows proxy or certificate-store changes.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const directory = fs.mkdtempSync(path.join(process.env.TEMP || root, 'opx-ssl-defaults-'))
const env = { ...process.env, OPX_SSL_DEFAULTS_DIR: directory, OPENPROXYMAN_NO_SYSTEM_PROXY: '1' }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(createRequire(import.meta.url)('electron'), [path.join(root, 'Scripts/fixtures/ssl-defaults-ui.cjs')], {
  env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
})
let output = ''
child.stdout.on('data', (chunk) => { output += chunk })
child.stderr.on('data', (chunk) => { output += chunk })
const code = await new Promise((resolve) => child.on('exit', resolve))
console.log('Artifacts:', directory)
if (fs.existsSync(path.join(directory, 'result.json'))) console.log(fs.readFileSync(path.join(directory, 'result.json'), 'utf8'))
if (code !== 0) { console.error(output.slice(-8000)); process.exitCode = 1 }
