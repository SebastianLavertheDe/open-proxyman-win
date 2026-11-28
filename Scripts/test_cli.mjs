// Unit test for the CLI IPC server (src/main/cli-server.ts): handshake file
// lifecycle, Bearer auth, method/path/body-size/JSON error semantics, and
// command dispatch. Usage: node Scripts/test_cli.mjs
import { buildSync } from 'esbuild'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-cli-'))
const outfile = path.join(tmp, 'cli-server.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/main/cli-server.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node'
})
const { CliServer } = await import('file:///' + outfile.replace(/\\/g, '/'))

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

const handled = []
const quitCalled = { v: false }
const server = new CliServer({
  userDataDir: tmp,
  pid: 4321,
  handlers: async (command, params) => {
    handled.push({ command, params })
    if (command === 'boom') throw new Error('kaboom')
    if (command === 'quit_app') {
      quitCalled.v = true
      return { quitting: true }
    }
    if (command === 'export_config') {
      fs.writeFileSync(params.output, JSON.stringify({ written: true, mode: params.mode }))
      return { output: params.output, mode: params.mode }
    }
    return { echo: params }
  }
})

await server.start()
const hs = JSON.parse(fs.readFileSync(server.handshakePath, 'utf8'))
check('握手文件存在', fs.existsSync(server.handshakePath))
check('握手文件含 port/token/pid', Number.isInteger(hs.port) && typeof hs.token === 'string' && hs.token.length > 20 && hs.pid === 4321)
check('端口在 49152-65535', hs.port >= 49152 && hs.port <= 65535)

const post = async (pathStr, headers, body) => {
  const res = await fetch(`http://127.0.0.1:${hs.port}${pathStr}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body } : {})
  })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}
const auth = { authorization: `Bearer ${hs.token}` }

/* error semantics */
{
  const r = await post('/cli', { 'content-type': 'application/json' }, undefined)
  check('非 POST → 405 文案', r.status === 405 && r.json.error === 'Only POST method is allowed', JSON.stringify(r))
}
{
  const r = await post('/wrong', auth, JSON.stringify({ command: 'x' }))
  check('错误路径 → 404', r.status === 404)
}
{
  const r = await post('/cli', {}, JSON.stringify({ command: 'x' }))
  check('无 token → 401', r.status === 401)
}
{
  const r = await post('/cli', { authorization: 'Bearer wrong' }, JSON.stringify({ command: 'x' }))
  check('错 token → 401', r.status === 401)
}
{
  const big = 'x'.repeat(1_048_577)
  const r = await post('/cli', auth, JSON.stringify({ command: 'x', params: { big } }))
  check('超过 1MB → 413', r.status === 413, JSON.stringify(r))
}
{
  const r = await post('/cli', auth, '{not json')
  check('坏 JSON → 400', r.status === 400)
}
{
  const r = await post('/cli', auth, JSON.stringify({ params: {} }))
  check('缺 command → 400', r.status === 400)
}
{
  const r = await post('/cli', auth, JSON.stringify({ command: 'boom' }))
  check('handler 抛错 → 500 Internal error', r.status === 500 && /Internal error: kaboom/.test(r.json.error), JSON.stringify(r))
}

/* command dispatch */
{
  const r = await post('/cli', auth, JSON.stringify({ command: 'export_config', params: { output: path.join(tmp, 'out.config'), mode: 'enabledRules' } }))
  check('export_config 分发 + 写文件', r.status === 200 && r.json.ok === true && fs.existsSync(path.join(tmp, 'out.config')), JSON.stringify(r))
  check('参数透传(mode)', handled.at(-1)?.params.mode === 'enabledRules')
}
{
  const r = await post('/cli', auth, JSON.stringify({ command: 'toggle_tool', params: { tool: 'maplocal', enabled: false } }))
  check('toggle_tool 分发', r.status === 200 && handled.at(-1)?.command === 'toggle_tool')
}
{
  const r = await post('/cli', auth, JSON.stringify({ command: 'quit_app' }))
  check('quit_app 分发', r.status === 200 && quitCalled.v === true)
}

/* handshake cleanup: await the server's 'close' event so every socket handle
 * is fully drained before the process exits naturally. A hard process.exit()
 * here raced libuv handle teardown on Windows (UV_HANDLE_CLOSING assert) and
 * turned a fully-green run into exit code 127. */
await server.stop()
check('stop() 删除握手文件', !fs.existsSync(server.handshakePath))

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exitCode = failed > 0 ? 1 : 0
