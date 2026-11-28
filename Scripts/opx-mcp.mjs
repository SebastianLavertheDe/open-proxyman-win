#!/usr/bin/env node
// MCP stdio transport. Stdout is reserved exclusively for newline-delimited
// JSON-RPC; the local authenticated server owns the actual application tools.
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'

const argv = process.argv.slice(2)
if (argv.includes('--help')) {
  process.stdout.write('OpenProxyman MCP stdio bridge\nUsage: node Scripts/opx-mcp.mjs [--handshake PATH] [--headless --app EXECUTABLE] [--user-data-dir DIRECTORY]\n--headless launches the explicitly selected app when needed; no system proxy takeover.\n')
  process.exit(0)
}
function option(name) { const i = argv.indexOf(name); if (i < 0) return undefined; if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw Error(`Missing value for ${name}`); return argv[i + 1] }
const userData = option('--user-data-dir') ?? process.env.OPENPROXYMAN_USER_DATA
const explicit = option('--handshake') ?? process.env.OPX_MCP_HANDSHAKE
const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
const session = randomUUID()
let handshake, connected = false, shuttingDown = false, child
async function findHandshake() {
  const candidates = explicit ? [explicit] : userData ? [path.join(userData, 'mcp-handshake.json')] : process.platform === 'win32' ? ['OpenProxyman', 'open-proxyman-win'].map(name => path.join(appData, name, 'mcp-handshake.json')) : [path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'open-proxyman-win', 'mcp-handshake.json'), path.join(os.homedir(), 'Library', 'Application Support', 'open-proxyman-win', 'mcp-handshake.json')]
  for (const file of candidates) {
    try {
      const value = JSON.parse(await fs.readFile(file, 'utf8'))
      if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || typeof value.token !== 'string' || value.token.length < 32 || !Number.isSafeInteger(value.pid) || value.pid < 1 || value.protocol !== 'openproxyman-mcp-v1') continue
      process.kill(value.pid, 0)
      return value
    } catch { /* not running, invalid or not owned by this user */ }
  }
  return null
}
async function rpc(message) {
  const response = await fetch(`http://127.0.0.1:${handshake.port}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${handshake.token}`, 'content-type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.timeout(message.method === 'tools/call' ? 310000 : 15000) })
  if (response.status === 202) return null
  if (!response.ok) throw Error(`MCP application server returned HTTP ${response.status}`)
  return response.json()
}
async function connect() {
  handshake = await findHandshake()
  if (!handshake && argv.includes('--headless')) {
    const executable = option('--app')
    if (!executable || !path.isAbsolute(executable)) throw Error('--headless needs --app with the absolute OpenProxyman executable path')
    const stat = await fs.stat(executable); if (!stat.isFile()) throw Error('--app must identify an executable file')
    const args = ['--headless', `--owner-pid=${process.pid}`, ...(userData ? ['--user-data-dir', path.resolve(userData)] : [])]
    // Development Electron needs an app entry; packaged OpenProxyman does not.
    const entry = option('--entry'); if (entry) args.unshift(path.resolve(entry))
    child = spawn(executable, args, { shell: false, windowsHide: true, detached: true, stdio: 'ignore' }); child.on('error', error => process.stderr.write(`Could not start OpenProxyman: ${error.message}\n`)); child.unref()
    for (let attempt = 0; attempt < 100; attempt++) { await new Promise(resolve => setTimeout(resolve, 200)); handshake = await findHandshake(); if (handshake) break }
  }
  if (!handshake) throw Error('OpenProxyman MCP is not running. Enable it in Settings or supply --headless --app EXECUTABLE.')
  const result = await rpc({ jsonrpc: '2.0', id: 'bridge-open', method: 'opx/session/open', params: { session_id: session, pid: process.pid } })
  if (result?.error) throw Error(result.error.message)
  connected = true
}
async function close() {
  if (shuttingDown) return
  shuttingDown = true
  if (connected) { try { await rpc({ jsonrpc: '2.0', id: 'bridge-close', method: 'opx/session/close', params: { session_id: session } }) } catch { /* app already exited */ } }
}

process.on('SIGINT', () => { void close().finally(() => process.exit(0)) })
process.on('SIGTERM', () => { void close().finally(() => process.exit(0)) })

try {
  await connect()
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
  const work = new Set()
  const handle = async line => {
    let message
    try { message = JSON.parse(line); if (!message || Array.isArray(message)) throw Error('Invalid JSON-RPC') }
    catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }) + '\n'); return }
    try { const response = await rpc(message); if (response && message.id !== undefined) process.stdout.write(JSON.stringify(response) + '\n') }
    catch (error) { if (message.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id ?? null, error: { code: -32603, message: error.message } }) + '\n') }
  }
  // Bound concurrent requests while keeping independent MCP IDs independent.
  for await (const line of reader) {
    if (!line.trim()) continue
    if (Buffer.byteLength(line) > 4 * 1024 * 1024) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds 4 MiB' } }) + '\n'); continue }
    const task = handle(line).finally(() => work.delete(task)); work.add(task)
    if (work.size >= 16) await Promise.race(work)
  }
  await Promise.allSettled(work); await close()
} catch (error) { process.stderr.write(`OpenProxyman MCP: ${error.message}\n`); process.exitCode = 1; await close() }
