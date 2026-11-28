// E2E: inbound SOCKS5 → engine tunnel pipeline. Handshake over the socks
// port, then a raw HTTP request through the tunnel must reach the fixture
// (200) and the capture row must carry scheme 'socks'.
// Usage: node Scripts/test_socks_pipeline.mjs
import { createServer as createHttpServer } from 'node:http'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow, waitFor } from './test-helpers.mjs'

const { engineMessages, sendToEngine: send, waitForMessage } = createEngineHarness()
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-socks-e2e-'))
const proxyPort = await getFreePort()
send({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
send({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* fixture */
const fixture = createHttpServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('SOCKS-OK')
})
const fixturePort = await listenOnRandomPort(fixture)

/* enable the inbound SOCKS listener via settings */
const socksPort = await getFreePort()
send({ type: 'settings', settings: { socksEnabled: true, socksPort } })
// the engine sends no message when the SOCKS listener is up — probe the port
await waitFor('SOCKS listener accepting TCP connections', () =>
  new Promise((resolve) => {
    const probe = net.connect(socksPort, '127.0.0.1')
    probe.on('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.on('error', () => resolve(false))
  })
)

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

/* SOCKS5 handshake + raw HTTP through the tunnel */
const result = await new Promise((resolve) => {
  const s = net.connect(socksPort, '127.0.0.1')
  let phase = 'greeting'
  let body = ''
  s.on('connect', () => {
    s.write(Buffer.from([5, 1, 0])) // greeting: version 5, 1 method, no-auth
  })
  s.on('error', (e) => resolve({ ok: false, error: e.message }))
  s.on('data', (d) => {
    if (phase === 'greeting') {
      if (!(d[0] === 5 && d[1] === 0)) {
        resolve({ ok: false, error: 'greeting failed: ' + d.toString('hex') })
        return
      }
      phase = 'request'
      // CONNECT 127.0.0.1:<fixturePort> (IPv4)
      s.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, (fixturePort >> 8) & 0xff, fixturePort & 0xff]))
      return
    }
    if (phase === 'request') {
      if (!(d[0] === 5 && d[1] === 0)) {
        resolve({ ok: false, error: 'connect reply failed: ' + d.toString('hex') })
        return
      }
      phase = 'http'
      s.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${fixturePort}\r\nConnection: close\r\n\r\n`)
      return
    }
    body += d.toString('utf8')
    if (body.includes('SOCKS-OK') || body.includes('\r\n0\r\n') || /<\/html>/i.test(body)) {
      resolve({ ok: body.includes('200') && body.includes('SOCKS-OK'), error: body.slice(0, 120) })
    }
  })
  setTimeout(() => resolve({ ok: false, error: 'timeout; body=' + body.slice(0, 80) }), 8000)
})
check('SOCKS5 握手 + 经隧道 HTTP 200', result.ok, result.error)

/* capture row tagged scheme 'socks' (rows emission is throttled — poll) */
{
  await waitForRow({ waitForMessage }, (r) => r.request?.scheme === 'socks')
  const all = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
  const row = [...all].reverse().find((r) => r.request?.scheme === 'socks')
  check('捕获行 scheme=socks', !!row, `schemes=${JSON.stringify([...new Set(all.map((r) => r.request?.scheme))])}`)
  check('捕获行目标正确', row?.request?.host === '127.0.0.1' && row?.request?.port === fixturePort, JSON.stringify({ host: row?.request?.host, port: row?.request?.port }))
  const allSchemes = new Set(all.map((r) => r.request?.scheme))
  check('无 text/event-stream 误标遗留(scheme 集合干净)', !allSchemes.has('text/event-stream'))
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
