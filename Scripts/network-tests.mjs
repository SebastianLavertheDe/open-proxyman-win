// Standalone loopback diagnostic, followed by the real network regression files.
// Run from an ordinary terminal: npm run test:network
// Diagnostic only: npm run test:network -- --check
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const probe = await new Promise(resolve => {
  const accepted = new Set()
  let client, settled = false, port
  const server = net.createServer(socket => {
    accepted.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => accepted.delete(socket))
    socket.end('loopback-ok')
  })
  const finish = result => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    client?.destroy()
    for (const socket of accepted) socket.destroy()
    if (server.listening) server.close()
    resolve({ ...result, host: '127.0.0.1', port })
  }
  const timer = setTimeout(() => finish({ ok: false, stage: 'timeout', code: 'ETIMEDOUT', message: '本机连接探针超过 5 秒。' }), 5000)
  server.on('error', error => finish({ ok: false, stage: 'listen', code: error.code, message: error.message }))
  server.listen(0, '127.0.0.1', () => {
    port = server.address().port
    let received = ''
    client = net.connect({ host: '127.0.0.1', port })
    client.on('error', error => finish({ ok: false, stage: 'connect', code: error.code, message: error.message }))
    client.on('data', chunk => { received += chunk.toString() })
    client.on('end', () => finish({ ok: received === 'loopback-ok', stage: 'receive', ...(received === 'loopback-ok' ? {} : { code: 'INVALID_REPLY', message: '探针响应内容不匹配。' }) }))
  })
})

const evidence = path.join(root, '_re_work', 'network-check.json')
fs.mkdirSync(path.dirname(evidence), { recursive: true })
fs.writeFileSync(evidence, JSON.stringify({ checkedAt: new Date().toISOString(), node: process.version, ...probe }, null, 2) + '\n')
console.log(JSON.stringify(probe, null, 2))
if (!probe.ok) {
  console.error(probe.stage === 'connect' && probe.code === 'EACCES'
    ? '临时服务已监听，但系统或执行环境拒绝本机连接。项目代码未参与这个探针；请在普通 PowerShell 中运行同一命令，区分会话限制与本机安全策略。'
    : '本机 TCP 探针未通过，请先按阶段和错误码定位环境问题。')
  console.error('尚未执行网络回归；本次退出码为 2，未将用例跳过或计为通过。')
  process.exitCode = 2
} else if (!process.argv.includes('--check')) {
  const files = ['connection-pool', 'http2-lifecycle', 'p1', 'p2', 'preferences'].map(name => `tests/unit/${name}.test.ts`)
  const child = spawn(process.execPath, [path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...files, ...process.argv.slice(2)], { cwd: root, stdio: 'inherit', shell: false, windowsHide: true })
  child.on('error', error => { console.error(error.message); process.exitCode = 1 })
  child.on('exit', code => { process.exitCode = code ?? 1 })
}
