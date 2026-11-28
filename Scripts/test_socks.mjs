// Unit test for the inbound SOCKS5 handshake state machine
// (src/engine/socks-server.ts): greeting, CONNECT parse (IPv4/domain),
// no-auth negotiation, error replies, target callback.
// Usage: node Scripts/test_socks.mjs
import { buildSync } from 'esbuild'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { getFreePort, waitFor } from './test-helpers.mjs'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-socks-'))
const outfile = path.join(tmp, 'socks-server.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/engine/socks-server.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node'
})
const { SocksServer } = await import('file:///' + outfile.replace(/\\/g, '/'))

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
const targets = []
const server = new SocksServer()
const socksPort = await getFreePort()
await server.start(socksPort, (clientSocket, host, port, leftover) => {
  targets.push({ host, port, leftover })
  // echo leftover back so tests can verify pass-through bytes
  if (leftover.length > 0) clientSocket.write(leftover)
})

function client(port = socksPort) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1')
    s.on('error', reject)
    s.on('connect', () => resolve(s))
  })
}
const read = (s, n, timeout = 3000) =>
  new Promise((resolve) => {
    const buf = []
    let len = 0
    const onData = (d) => {
      buf.push(d)
      len += d.length
      if (len >= n) {
        s.removeListener('data', onData)
        resolve(Buffer.concat(buf))
      }
    }
    s.on('data', onData)
    setTimeout(() => {
      s.removeListener('data', onData)
      resolve(Buffer.concat(buf))
    }, timeout)
  })

/* 1. IPv4 CONNECT */
{
  const s = await client()
  s.write(Buffer.from([5, 1, 0]))
  const g = await read(s, 2)
  check('greeting 回复 05 00', g[0] === 5 && g[1] === 0, g.toString('hex'))
  // CONNECT 1.2.3.4:80 + leftover bytes 'HELLO'
  s.write(Buffer.from([5, 1, 0, 1, 1, 2, 3, 4, 0, 80, ...Buffer.from('HELLO')]))
  const r = await read(s, 10)
  check('CONNECT 回复 05 00', r[0] === 5 && r[1] === 0 && r[3] === 1, r.toString('hex'))
  // the target callback fires async — poll until it landed
  await waitFor('IPv4 target callback', () => targets.at(-1)?.host === '1.2.3.4' && targets.at(-1)?.port === 80)
  check('IPv4 目标解析', targets.at(-1)?.host === '1.2.3.4' && targets.at(-1)?.port === 80, JSON.stringify(targets.at(-1)))
  check('leftover 透传', targets.at(-1)?.leftover.toString() === 'HELLO')
  s.destroy()
}

/* 2. domain CONNECT */
{
  const s = await client()
  s.write(Buffer.from([5, 1, 0]))
  await read(s, 2)
  const domain = Buffer.from('example.com')
  s.write(Buffer.from([5, 1, 0, 3, domain.length, ...domain, 1, 187]))
  await read(s, 10)
  await waitFor('domain target callback', () => targets.at(-1)?.host === 'example.com' && targets.at(-1)?.port === 443)
  check('域名目标解析', targets.at(-1)?.host === 'example.com' && targets.at(-1)?.port === 443, JSON.stringify(targets.at(-1)))
  s.destroy()
}

/* 3. auth offer without no-auth → 05 FF */
{
  const s = await client()
  s.write(Buffer.from([5, 1, 2])) // only username/password
  const r = await read(s, 2)
  check('无 no-auth → 05 FF', r[0] === 5 && r[1] === 0xff, r.toString('hex'))
  s.destroy()
}

/* 4. BIND (cmd=2) → 05 07 */
{
  const s = await client()
  s.write(Buffer.from([5, 1, 0]))
  await read(s, 2)
  s.write(Buffer.from([5, 2, 0, 1, 1, 2, 3, 4, 0, 80]))
  const r = await read(s, 10)
  check('非 CONNECT → 05 07', r[1] === 0x07, r.toString('hex'))
  s.destroy()
}

/* 5. bad version → destroy */
{
  const s = await client()
  s.write(Buffer.from([4, 1, 0]))
  const r = await read(s, 1, 500)
  check('版本 4 → 无回复断开', r.length === 0, r.toString('hex'))
  s.destroy()
}

/* 6. bad atyp → 05 08 */
{
  const s = await client()
  s.write(Buffer.from([5, 1, 0]))
  await read(s, 2)
  s.write(Buffer.from([5, 1, 0, 9]))
  const r = await read(s, 10)
  check('未知 atyp → 05 08', r[1] === 0x08, r.toString('hex'))
  s.destroy()
}

await server.stop()
check('stop() 关闭监听', !server.listening)

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
