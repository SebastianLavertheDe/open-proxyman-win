// E2E test: Proxyman scripting contract — onRequest/onResponse facades (typed
// body, scheme/host/port retarget, response.bodyFilePath), axios in the
// sandbox, and the onWebsocket contract (message.type/from/data, return null
// drop, sendToClient injection, abort() close, per-connection top-level state).
// Usage: node Scripts/test_script_pm.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow, waitFor } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- forge (WS accept key only) ---------- */
const forge = require(path.join(projectRoot, 'node_modules/node-forge'))
function sha1Hex(input) {
  const md = forge.md.sha1.create()
  md.update(input)
  return md.digest().toHex()
}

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
/* ---------- fixture server (echo/retarget/webhook collector) ---------- */
const webhookReceived = []
const wsServerReceived = []
let lastEchoBody = ''
function startFixture() {
  return new Promise((resolve) => {
    const server = createHttpServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        if (req.url === '/echo') {
          lastEchoBody = body.toString('utf8')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ echoed: body.toString('utf8') }))
        } else if (req.url === '/upstream-body') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(lastEchoBody || '{}')
        } else if (req.url === '/retargeted') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('RETARGET-SERVER-HIT')
        } else if (req.url === '/webhook') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('WEBHOOK-RESPONSE')
        } else if (req.url === '/webhook-collect') {
          if (req.method === 'POST') {
            webhookReceived.push(body.toString('utf8'))
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          } else {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(webhookReceived))
          }
        } else {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('FIXTURE:' + req.url)
        }
      })
    })
    server.on('upgrade', (req, socket) => {
      socket.on('error', () => socket.destroy())
      const key = req.headers['sec-websocket-key']
      const accept = forge.util.encode64(forge.util.hexToBytes(sha1Hex(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')))
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      socket.on('data', (d) => {
        // record + echo every complete frame back verbatim
        wsServerReceived.push(d.toString('latin1'))
        if (socket.writable) socket.write(d)
      })
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

/* ---------- main ---------- */
async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-pm-script-'))
  const mapFile = path.join(dataDir, 'mapped-response.json')
  fs.writeFileSync(mapFile, JSON.stringify({ mapped: true, via: 'bodyFilePath' }))

  const server = await startFixture()
  const fixturePort = server.address().port

  const engineLoaded = waitForMessage((m) => m.type === 'ready', 20000)
  require(path.join(projectRoot, 'out/main/engine.js'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  await engineLoaded

  const httpScript = `async function onRequest(context, url, request) {
    if (url.indexOf('/echo') >= 0) {
      var body = request.body;
      body['new-key'] = 'Proxyman';
      request.body = body;
    }
    if (url.indexOf('/retarget-me') >= 0) {
      request.scheme = 'http';
      request.host = '127.0.0.1';
      request.port = ${fixturePort};
      request.path = 'retargeted';
    }
    return request;
  }
  async function onResponse(context, url, request, response) {
    if (url.indexOf('/echo') >= 0) {
      response.bodyFilePath = ${JSON.stringify(mapFile)};
      response.headers['Content-Type'] = 'application/json';
    }
    if (url.indexOf('/webhook') >= 0) {
      axios.post('http://127.0.0.1:${fixturePort}/webhook-collect', { u: url, code: response.statusCode });
    }
    response.customPreviewerTabs['MyTab'] = JSON.stringify({ hello: 'custom-tab' }, null, 2);
    return response;
  }`
  const wsScript = `function onWebsocket(context, url, request, response, message) {
    if (message.type !== 'text') return
    if (message.from === 'server') {
      var json = JSON.parse(message.data);
      json.editedBy = 'proxyman';
      message.data = JSON.stringify(json);
      return message;
    }
    if (message.data.indexOf('"analytics"') >= 0) return null;
    if (message.data.indexOf('"get_balance"') >= 0) {
      sendToClient('{"type":"balance","amount":1000000}');
      return null;
    }
  }`
  const counterScript = `const CLOSE_AFTER_MESSAGES = 2;
  let messageCount = 0;
  function onWebsocket(context, url, request, response, message) {
    if (message.from !== 'client') return
    messageCount += 1;
    if (messageCount >= CLOSE_AFTER_MESSAGES) abort();
  }`

  sendToEngine({
    type: 'rules',
    rules: {
      sslProxying: [],
      sslProxyingWildcard: true,
      sslBypassHosts: [],
      mapLocal: [],
      mapRemote: [],
      blockAllow: [],
      noCache: [],
      dnsOverride: [],
      reverseProxy: [],
      latency: [],
      externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
      clientTLSIdentities: [],
      breakpoints: [],
      scriptExecutionMode: 'all',
      scripts: [
        { id: 'pm-http', name: 'pm-http', enabled: true, code: httpScript },
        { id: 'pm-ws', name: 'pm-ws', enabled: true, code: wsScript, url: '*/wsfacade*' },
        { id: 'pm-counter', name: 'pm-counter', enabled: true, code: counterScript, url: '*wsclose*' }
      ],
      h2Enabled: false,
      h2cUpstream: false
    }
  })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  const proxy = `http://127.0.0.1:${proxyPort}`

  /** GET/POST via proxy with body */
  function proxyReq(method, url, body) {
    return new Promise((resolve, reject) => {
      const target = new URL(url)
      const pu = new URL(proxy)
      const req = http.request({
        host: pu.hostname,
        port: pu.port,
        path: target.href,
        method,
        headers: { Host: target.host, 'content-type': 'application/json' }
      })
      req.on('response', (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
      })
      req.on('error', reject)
      if (body) req.write(body)
      req.end()
    })
  }

  // 1. typed JSON request body (Proxyman request.body object mutation)
  try {
    await proxyReq('POST', `http://127.0.0.1:${fixturePort}/echo`, JSON.stringify({ original: true }))
    // the upstream received body is authoritative (the response gets bodyFilePath-mapped)
    const r2 = await proxyReq('GET', `http://127.0.0.1:${fixturePort}/upstream-body`, undefined)
    let echoed = null
    try {
      echoed = JSON.parse(r2.body)
    } catch {
      /* ignore */
    }
    check('onRequest typed body 对象读改写回', echoed && echoed.original === true && echoed['new-key'] === 'Proxyman', r2.body.slice(0, 120))
  } catch (e) {
    check('onRequest typed body 对象读改写回', false, e.message)
  }

  // 2. response.bodyFilePath maps a local file as the body
  try {
    const r = await proxyReq('POST', `http://127.0.0.1:${fixturePort}/echo`, JSON.stringify({ original: true }))
    let mapped = null
    try {
      mapped = JSON.parse(r.body)
    } catch {
      /* ignore */
    }
    check('response.bodyFilePath 本地文件作为响应体', mapped && mapped.mapped === true && mapped.via === 'bodyFilePath', r.body.slice(0, 120))
  } catch (e) {
    check('response.bodyFilePath 本地文件作为响应体', false, e.message)
  }

  // 3. script-driven retarget (scheme/host/port/path)
  try {
    const r = await proxyReq('GET', `http://127.0.0.1:${fixturePort}/retarget-me`, undefined)
    check('onRequest scheme/host/port 重定向上游', r.status === 200 && r.body === 'RETARGET-SERVER-HIT', `status=${r.status} body=${r.body.slice(0, 60)}`)
  } catch (e) {
    check('onRequest scheme/host/port 重定向上游', false, e.message)
  }

  // 4. axios in the sandbox fires the webhook
  try {
    await proxyReq('GET', `http://127.0.0.1:${fixturePort}/webhook`, undefined)
    // the sandbox axios.post is async — wait until the fixture collector saw it
    await waitFor('sandbox webhook reached /webhook-collect', () =>
      webhookReceived.some((s) => s.includes('webhook') && s.includes('"code":200'))
    )
    const r = await proxyReq('GET', `http://127.0.0.1:${fixturePort}/webhook-collect`, undefined)
    let list = []
    try {
      list = JSON.parse(r.body)
    } catch {
      /* ignore */
    }
    const hit = Array.isArray(list) && list.some((s) => s.includes('webhook') && s.includes('"code":200'))
    check('沙箱 axios.post 发出 webhook', hit, r.body.slice(0, 120))
  } catch (e) {
    check('沙箱 axios.post 发出 webhook', false, e.message)
  }

  /* ---------- WS facade ---------- */
  function wsSend(socket, text) {
    const payloadBuf = Buffer.from(text)
    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
    const maskBit = 0x80
    let header
    if (payloadBuf.length < 126) {
      header = Buffer.from([0x81, maskBit | payloadBuf.length])
    } else {
      header = Buffer.alloc(4)
      header[0] = 0x81
      header[1] = maskBit | 126
      header.writeUInt16BE(payloadBuf.length, 2)
    }
    const masked = Buffer.from(payloadBuf.map((b, i) => b ^ mask[i % 4]))
    socket.write(Buffer.concat([header, mask, masked]))
  }

  /** One text frame from the socket buffer (or null while incomplete). */
  function tryReadFrame(buf) {
    if (buf.length < 2) return null
    const maskedIn = (buf[1] & 0x80) !== 0
    const len0 = buf[1] & 0x7f
    let off = 2
    let len = len0
    if (len0 === 126) {
      if (buf.length < 4) return null
      len = buf.readUInt16BE(2)
      off = 4
    } else if (len0 === 127) {
      if (buf.length < 10) return null
      len = Number(buf.readBigUInt64BE(2))
      off = 10
    }
    let maskOff = off
    if (maskedIn) {
      if (buf.length < off + 4) return null
      off += 4
    }
    if (buf.length < off + len) return null
    let payload = buf.subarray(off, off + len)
    if (maskedIn) {
      const m = buf.subarray(maskOff, maskOff + 4)
      payload = Buffer.from(payload.map((b, i) => b ^ m[i % 4]))
    }
    return { opcode: buf[0] & 0x0f, payload, rest: buf.subarray(off + len) }
  }

  function wsConnect(wsPath) {
    return new Promise((resolve) => {
      const target = new URL(`http://127.0.0.1:${fixturePort}` + wsPath)
      const pu = new URL(proxy)
      const key = forge.util.encode64(forge.random.getBytesSync(16))
      const req = http.request({
        host: pu.hostname,
        port: pu.port,
        path: target.href,
        headers: {
          Host: target.host,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13'
        }
      })
      req.on('upgrade', (res, socket) => {
        resolve({ socket, ok: res.statusCode === 101 })
      })
      req.on('error', () => resolve(null))
      req.end()
    })
  }

  /** Read the next text frame as a string; resolves null on close/timeout. */
  function readText(socket, timeoutMs = 5000) {
    return new Promise((resolve) => {
      let buf = Buffer.alloc(0)
      const onData = (d) => {
        buf = Buffer.concat([buf, d])
        const frame = tryReadFrame(buf)
        if (frame) {
          socket.off('data', onData)
          if (frame.opcode === 0x8) resolve(null)
          else resolve(frame.payload.toString('utf8'))
        }
      }
      socket.on('data', onData)
      socket.on('close', () => {
        socket.off('data', onData)
        resolve(null)
      })
      setTimeout(() => {
        socket.off('data', onData)
        resolve(undefined)
      }, timeoutMs)
    })
  }

  // 5. message facade: server-side text is JSON-edited before reaching the client
  try {
    const conn = await wsConnect('/wsfacade')
    if (!conn || !conn.ok) throw new Error('upgrade failed')
    wsSend(conn.socket, JSON.stringify({ v: 1 }))
    const reply = await readText(conn.socket)
    let parsed = null
    try {
      parsed = JSON.parse(reply ?? '')
    } catch {
      /* ignore */
    }
    check('onWebsocket message.data 修改后回客户端', parsed && parsed.v === 1 && parsed.editedBy === 'proxyman', String(reply).slice(0, 100))
    // 6. return null drops the client message (server never sees it)
    wsSend(conn.socket, JSON.stringify({ type: 'analytics', event: 'ping' }))
    const nothing = await readText(conn.socket, 1500)
    const serverGot = wsServerReceived.some((raw) => raw.includes('analytics'))
    check('onWebsocket return null 丢弃消息(服务端未收到)', nothing === undefined && !serverGot, `clientGot=${JSON.stringify(nothing)} serverGot=${serverGot}`)
    // 7. sendToClient injects a fake reply, original dropped
    wsSend(conn.socket, JSON.stringify({ action: 'get_balance' }))
    const injected = await readText(conn.socket)
    const serverGotBalance = wsServerReceived.some((raw) => raw.includes('get_balance'))
    check('sendToClient 注入伪回复+原消息被丢弃', injected === '{"type":"balance","amount":1000000}' && !serverGotBalance, `got=${String(injected).slice(0, 60)} serverGot=${serverGotBalance}`)
    conn.socket.destroy()
  } catch (e) {
    check('onWebsocket message.data 修改后回客户端', false, e.message)
    check('onWebsocket return null 丢弃消息(服务端未收到)', false, e.message)
    check('sendToClient 注入伪回复+原消息被丢弃', false, e.message)
  }

  // 8. abort() closes both sides + per-connection top-level state
  try {
    const a = await wsConnect('/wsclose')
    if (!a || !a.ok) throw new Error('upgrade failed A')
    wsSend(a.socket, JSON.stringify({ m: 1 }))
    const first = await readText(a.socket, 3000)
    check('WS 连接 A 第 1 条消息仍存活', first !== null && first !== undefined, String(first))
    wsSend(a.socket, JSON.stringify({ m: 2 }))
    const closed = await readText(a.socket, 3000)
    check('abort() 第 2 条消息后关闭连接', closed === null, String(closed))
    // fresh connection restarts the counter
    const b = await wsConnect('/wsclose')
    if (!b || !b.ok) throw new Error('upgrade failed B')
    wsSend(b.socket, JSON.stringify({ m: 1 }))
    const bFirst = await readText(b.socket, 3000)
    check('新连接重新计数(每连接顶层作用域)', bFirst !== null && bFirst !== undefined, String(bFirst))
    a.socket.destroy()
    b.socket.destroy()
  } catch (e) {
    check('WS 连接 A 第 1 条消息仍存活', false, e.message)
    check('abort() 第 2 条消息后关闭连接', false, e.message)
    check('新连接重新计数(每连接顶层作用域)', false, e.message)
  }

  // 9. response.customPreviewerTabs land on the captured transaction
  try {
    // rows emission is throttled — wait until the /webhook row actually flushed
    await waitForRow({ waitForMessage }, (r) => r.request.path === '/webhook')
    const rowsMsg = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
    const row = rowsMsg.find((r) => r.request.path === '/webhook' && r.request.host === '127.0.0.1')
    const detailMsg = await new Promise((resolve) => {
      const requestId = 810001
      waitForMessage((m) => m.type === 'detail' && m.requestId === requestId, 5000).then(resolve)
      sendToEngine({ type: 'getDetail', id: row?.id ?? 'none', requestId })
    })
    const tabData = detailMsg.transaction?.customTabData?.response?.['MyTab']
    let parsed = null
    try {
      parsed = JSON.parse(tabData ?? '')
    } catch {
      /* ignore */
    }
    check('response.customPreviewerTabs landed on the captured transaction', parsed && parsed.hello === 'custom-tab', JSON.stringify(detailMsg.transaction?.customTabData)?.slice(0, 120))
  } catch (e) {
    check('response.customPreviewerTabs landed on the captured transaction', false, e.message)
  }

  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  server.close()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('E2E fatal:', err)
  process.exit(2)
})
