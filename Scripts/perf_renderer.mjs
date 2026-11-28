// Isolated Electron component checks; no user profile, proxy or certificates.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-renderer-perf-'))
await build({ entryPoints: [path.join(root, 'Scripts/fixtures/renderer-performance.tsx')], outfile: path.join(directory, 'fixture.js'),
  alias: { '@shared': path.join(root, 'src/shared') },
  bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' } })
fs.writeFileSync(path.join(directory, 'fixture.html'), '<!DOCTYPE html><html><body><div id="root"></div><script>window.proxy={clientsList:async()=>[]};</script><script src="fixture.js"></script></body></html>')
const require = createRequire(import.meta.url)
const env = { ...process.env, OPX_PERF_DIR: directory }
delete env.ELECTRON_RUN_AS_NODE
const child = spawnSync(require('electron'), [path.join(root, 'Scripts/fixtures/renderer-performance.cjs')], { env, windowsHide: true, encoding: 'utf8', timeout: 65000 })
const result = path.join(directory, 'result.json')
if (child.status !== 0 || !fs.existsSync(result)) {
  console.error(fs.existsSync(path.join(directory, 'error.txt')) ? fs.readFileSync(path.join(directory, 'error.txt'), 'utf8') : child.stderr || child.error || 'Electron fixture did not finish')
  process.exitCode = 1
} else console.log(fs.readFileSync(result, 'utf8'))
console.log('Artifacts:', directory)
