// E2E test: reverse proxy forwards WebSocket upgrades to the target and
// captures frames (WsInterceptor tap mode).
// Usage: node Scripts/test_rp_ws.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as crypto from 'node:crypto'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow, waitFor } from './test-helpers.mjs'

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-rpws-'))
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture: WS echo server ---------- */
const wsServer = createHttpServer((_req, res) => res.writeHead(404).end())
wsServer.on('upgrade', (req, socket) => {
  socket.on('error', () => socket.destroy())
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  socket.on('data', (d) => {
    if (socket.writable) socket.write(d)
  })
})
const targetPort = await listenOnRandomPort(wsServer)

/* ---------- rules: reverse proxy <rpPort> -> <targetPort> ---------- */
const rpPort = await getFreePort()
sendToEngine({
  type: 'rules',
  rules: {
    sslProxying: [],
    sslProxyingWildcard: false,
    sslBypassHosts: [],
    bypassHosts: [],
    mapLocal: [],
    mapRemote: [],
    blockAllow: [],
    noCache: [],
    dnsOverride: [],
    reverseProxy: [{ id: 'rp1', enabled: true, listenHost: '127.0.0.1', listenPort: rpPort, targetHost: '127.0.0.1', targetPort, tls: false }],
    latency: [],
    externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
    clientTLSIdentities: [],
    breakpoints: [],
    scripts: [],
    rewrite: [],
    redirect: [],
    abort: [],
    h2Enabled: false,
    h2cUpstream: false
  }
})
// the reverse-proxy listener binds asynchronously — probe until it accepts TCP
await waitFor('reverse proxy listener accepting TCP connections', () =>
  new Promise((resolve) => {
    const probe = net.connect(rpPort, '127.0.0.1')
    probe.on('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.on('error', () => resolve(false))
  })
)

/* ---------- helpers ---------- */
let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}

/** Direct WS client against the reverse proxy listener (no proxy hop). */
function wsThroughReverseProxy(wsPath, payload) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ ok: false, reason: 'timeout (8s)' }), 8000)
    const key = crypto.randomBytes(16).toString('base64')
    const req = http.request({
      host: '127.0.0.1',
      port: rpPort,
      path: wsPath,
      headers: {
        Host: `127.0.0.1:${rpPort}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    })
    req.on('upgrade', (res, socket) => {
      clearTimeout(timeout)
      if (res.statusCode !== 101) {
        resolve({ ok: false, reason: `status=${res.statusCode}` })
        return
      }
      const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
      const payloadBuf = Buffer.from(payload)
      const header = Buffer.from([0x81, 0x80 | payloadBuf.length])
      const masked = Buffer.from(payloadBuf.map((b, i) => b ^ mask[i % 4]))
      socket.write(Buffer.concat([header, mask, masked]))
      let buf = Buffer.alloc(0)
      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        if (buf.length < 2) return
        // frame layout: [2B header][4B mask key when masked][payload]
        const len0 = buf[1] & 0x7f
        const maskedIn = (buf[1] & 0x80) !== 0
        const off = 2
        if (maskedIn) {
          if (buf.length < off + 4 + len0) return
          const mk = buf.subarray(off, off + 4)
          const p = buf.subarray(off + 4, off + 4 + len0)
          const raw = Buffer.from(p.map((b, i) => b ^ mk[i % 4]))
          resolve({ ok: raw.toString() === payload, reason: raw.toString() })
        } else {
          if (buf.length < off + len0) return
          const raw = buf.subarray(off, off + len0)
          resolve({ ok: raw.toString() === payload, reason: raw.toString() })
        }
      })
      socket.on('error', (e) => resolve({ ok: false, reason: e.message }))
    })
    req.on('response', (res) => resolve({ ok: false, reason: `non-upgrade ${res.statusCode}` }))
    req.on('error', (e) => resolve({ ok: false, reason: e.message }))
    req.end()
  })
}

/* ---------- 1. WS upgrade + echo through reverse proxy ---------- */
{
  const r = await wsThroughReverseProxy('/chat', 'rp-ws-hello')
  check('Reverse proxy WS 升级 + 回显', r.ok, r.reason)
}

/* ---------- 2. frames captured (via getDetail) ---------- */
{
  // rows emission is throttled — wait until the /chat ws row flushed
  await waitForRow({ waitForMessage }, (r) => r.request?.scheme === 'ws' && (r.request?.path ?? '').includes('/chat'))
  const all = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
  const wsRow = [...all].reverse().find((r) => r.request?.scheme === 'ws' && (r.request?.path ?? '').includes('/chat'))
  let frames = []
  if (wsRow) {
    const detailMsg = await new Promise((resolve) => {
      // register the waiter BEFORE sending: the fake parentPort delivers synchronously
      waitForMessage((m) => m.type === 'detail' && m.requestId === 777, 5000).then(resolve)
      sendToEngine({ type: 'getDetail', id: wsRow.id, requestId: 777 })
    })
    frames = detailMsg?.transaction?.wsFrames ?? []
  }
  check(
    'Reverse proxy WS 帧被捕获(双向)',
    !!wsRow && frames.length >= 2 && frames.some((f) => f.direction === 'send') && frames.some((f) => f.direction === 'receive'),
    `row=${!!wsRow} frames=${JSON.stringify(frames.map((f) => f.direction))}`
  )
}

wsServer.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
