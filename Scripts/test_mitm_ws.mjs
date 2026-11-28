// E2E test: drive the built engine bundle directly with a fake parentPort.
// Covers HTTPS MITM (SNI + dynamic cert), Map Local, Block rule, DNS override
// and WebSocket echo. All proxy requests are async (spawnSync would block the
// engine's event loop since it shares this process).
// Usage: node Scripts/test_mitm_ws.mjs
import { createServer as createHttpServer } from 'node:http'
import * as https from 'node:https'
import * as http from 'node:http'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitForRow } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- forge ---------- */
const forge = require(path.join(projectRoot, 'node_modules/node-forge'))
function sha1Hex(input) {
  const md = forge.md.sha1.create()
  md.update(input)
  return md.digest().toHex()
}
function makeServerCert(host) {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date(Date.now() - 86400000)
  cert.validity.notAfter = new Date(Date.now() + 864000000)
  cert.setSubject([{ name: 'commonName', value: host }])
  cert.setIssuer([{ name: 'commonName', value: 'Test Server CA' }])
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: host }, { type: 7, value: '127.0.0.1' }] }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert)
  }
}

/* ---------- pass/fail helpers ---------- */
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
/** Remove HTTP/1.1 chunked-transfer framing from a raw byte buffer. */
function dechunk(buf) {
  const out = []
  let off = 0
  for (;;) {
    const lineEnd = buf.indexOf('\r\n', off)
    if (lineEnd < 0) break
    const size = parseInt(buf.subarray(off, lineEnd).toString('latin1').split(';')[0], 16)
    if (!Number.isFinite(size)) break
    off = lineEnd + 2
    if (size === 0) break
    out.push(buf.subarray(off, off + size))
    off += size + 2 // skip chunk + CRLF
  }
  return Buffer.concat(out)
}

/* ---------- async proxy request helpers ---------- */
const REQUEST_TIMEOUT_MS = 15000

/** Plain HTTP through proxy (absolute-URI request line). */
function proxyHttp(proxyUrl, targetUrl) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    const proxy = new URL(proxyUrl)
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port,
      path: target.href, // absolute URI form for proxy
      method: 'GET',
      headers: { Host: target.host }
    })
    // bounded: an engine-side stall must fail the check, not wedge the suite
    const timer = setTimeout(() => {
      req.destroy()
      reject(new Error(`proxyHttp timeout after ${REQUEST_TIMEOUT_MS}ms`))
    }, REQUEST_TIMEOUT_MS)
    req.on('response', (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        clearTimeout(timer)
        resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers })
      })
    })
    req.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    req.end()
  })
}

/** HTTPS through proxy via CONNECT + TLS (rejectUnauthorized false). */
function proxyHttps(proxyUrl, targetUrl) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    const proxy = new URL(proxyUrl)
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxy.port,
      path: `${target.hostname}:${target.port || 443}`,
      method: 'CONNECT'
    })
    // bounded: a stalled CONNECT/TLS tunnel must fail the check, not wedge the suite
    let tlsSocketRef = null
    const timer = setTimeout(() => {
      connectReq.destroy()
      tlsSocketRef?.destroy()
      reject(new Error(`proxyHttps timeout after ${REQUEST_TIMEOUT_MS}ms`))
    }, REQUEST_TIMEOUT_MS)
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer)
        reject(new Error('CONNECT failed: ' + res.statusCode))
        return
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: false }, () => {
        tlsSocket.write(`GET ${target.pathname || '/'} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`)
      })
      tlsSocketRef = tlsSocket
      let buf = Buffer.alloc(0)
      let headerDone = false
      // Read until close (Connection: close), then dechunk if needed — the
      // streaming relay answers chunked when the upstream had no content-length.
      tlsSocket.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        if (!headerDone && buf.indexOf('\r\n\r\n') >= 0) headerDone = true
      })
      tlsSocket.on('close', () => {
        clearTimeout(timer)
        const idx = buf.indexOf('\r\n\r\n')
        if (idx < 0) {
          reject(new Error('no response headers'))
          return
        }
        const headerText = buf.subarray(0, idx).toString('utf8')
        let body = buf.subarray(idx + 4)
        if (/transfer-encoding:\s*chunked/i.test(headerText)) body = dechunk(body)
        const status = parseInt(/^HTTP\/1\.[01] (\d{3})/.exec(headerText)?.[1] ?? '0', 10)
        resolve({ status, headerText, body })
      })
      tlsSocket.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
    })
    connectReq.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    connectReq.end()
  })
}

/* ---------- main ---------- */
async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-engine-'))
  const mapLocalFile = path.join(dataDir, 'mapped.txt')
  fs.writeFileSync(mapLocalFile, 'MAPLOCAL-CONTENT-12345')

  // fixture HTTP server
  const httpServer = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('HTTP-FIXTURE:' + req.url)
  })
  const httpPort = await listenOnRandomPort(httpServer)

  // fixture HTTPS server
  const serverCert = makeServerCert('secure.test.local')
  const httpsServer = https.createServer({ key: serverCert.key, cert: serverCert.cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ secure: true, url: req.url }))
  })
  const httpsPort = await listenOnRandomPort(httpsServer)

  // minimal WebSocket echo server
  const wsServer = createHttpServer((req, res) => res.writeHead(404).end())
  wsServer.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy())
    const key = req.headers['sec-websocket-key']
    const accept = forge.util.encode64(forge.util.hexToBytes(sha1Hex(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')))
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('data', (d) => {
      if (socket.writable) socket.write(d)
    })
  })
  const wsPort = await listenOnRandomPort(wsServer)

  // start engine
  const engineLoaded = waitForMessage((m) => m.type === 'ready', 20000)
  require(path.join(projectRoot, 'out/main/engine.js'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
  await engineLoaded
  sendToEngine({
    type: 'rules',
    rules: {
      sslProxying: [],
      sslProxyingWildcard: true,
      sslBypassHosts: [],
      mapLocal: [{ id: 'ml1', enabled: true, url: `http://mapped.test.local:${httpPort}/old`, filePath: mapLocalFile }],
      mapRemote: [],
      blockAllow: [{ id: 'bl1', enabled: true, kind: 'block', url: '*blocked.test.local*', statusCode: 403 }],
      noCache: [],
      dnsOverride: [
        { id: 'dns1', enabled: true, host: 'secure.test.local', ip: '127.0.0.1' },
        { id: 'dns2', enabled: true, host: 'plain.test.local', ip: '127.0.0.1' },
        { id: 'dns3', enabled: true, host: 'mapped.test.local', ip: '127.0.0.1' },
        { id: 'dns4', enabled: true, host: 'blocked.test.local', ip: '127.0.0.1' }
      ],
      reverseProxy: [],
      latency: [],
      externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
      clientTLSIdentities: [],
      breakpoints: [],
      scripts: [],
      h2Enabled: false,
      h2cUpstream: false
    }
  })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  const proxy = `http://127.0.0.1:${proxyPort}`

  // 1. plain HTTP via proxy + DNS override
  try {
    const r = await proxyHttp(proxy, `http://plain.test.local:${httpPort}/abc`)
    check('HTTP 经代理 + DNS Override', r.status === 200 && r.body.toString().trim() === 'HTTP-FIXTURE:/abc', `status=${r.status} body=${r.body.toString().slice(0, 60)}`)
  } catch (e) {
    check('HTTP 经代理 + DNS Override', false, e.message)
  }

  // 2. HTTPS MITM: wildcard SSL proxying intercepts CONNECT, terminates TLS
  try {
    const r = await proxyHttps(proxy, `https://secure.test.local:${httpsPort}/data`)
    let ok = false
    try {
      ok = r.status === 200 && JSON.parse(r.body.toString()).url === '/data'
    } catch {
      /* ignore */
    }
    check('HTTPS MITM 解密(SNI+动态证书)', ok, `status=${r.status} body=${r.body.toString().slice(0, 80)}`)
  } catch (e) {
    check('HTTPS MITM 解密(SNI+动态证书)', false, e.message)
  }

  // 3. Map Local serves file content instead of upstream
  try {
    const r = await proxyHttp(proxy, `http://mapped.test.local:${httpPort}/old`)
    check('Map Local 返回本地文件内容', r.body.toString().trim() === 'MAPLOCAL-CONTENT-12345', `status=${r.status} body=${r.body.toString().slice(0, 60)}`)
  } catch (e) {
    check('Map Local 返回本地文件内容', false, e.message)
  }

  // 4. Block rule returns 403
  try {
    const r = await proxyHttp(proxy, `http://blocked.test.local:${httpPort}/x`)
    check('Block 规则返回 403', r.status === 403, `status=${r.status}`)
  } catch (e) {
    check('Block 规则返回 403', false, e.message)
  }

  // 5. captured rows present with decoded https body
  // rows emission is throttled — wait until the MITM row actually flushed
  await waitForRow({ waitForMessage }, (row) => row.request.host === 'secure.test.local' && row.request.scheme === 'https')
  {
    const rowsMsg = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
    const mitmRow = rowsMsg.find((row) => row.request.host === 'secure.test.local' && row.request.scheme === 'https')
    check(
      '引擎捕获 HTTPS 明文行(200)',
      !!mitmRow && mitmRow.responseStatus === 200,
      JSON.stringify(rowsMsg.map((r) => [r.request.scheme, r.request.host, r.state, r.responseStatus]))
    )
  }

  // 6. WebSocket echo through proxy
  {
    const echoOk = await testWebSocket(proxy, `ws://127.0.0.1:${wsPort}/ws`, 'hello-openproxyman')
    check('WebSocket 经代理回显', echoOk)
  }

  // 7. WS frames were captured
  // rows emission is throttled — wait until the ws row actually flushed
  await waitForRow({ waitForMessage }, (row) => row.request.scheme === 'ws')
  {
    const detailMsg = await new Promise((resolve) => {
      let requestId
      waitForMessage((m) => m.type === 'detail' && m.requestId === requestId, 5000).then(resolve)
      const rowsMsg = engineMessages.filter((m) => m.type === 'rows').flatMap((m) => m.rows)
      const wsRow = rowsMsg.find((row) => row.request.scheme === 'ws')
      requestId = 800001
      sendToEngine({ type: 'getDetail', id: wsRow?.id ?? 'none', requestId })
    })
    const frames = detailMsg.transaction?.wsFrames ?? []
    check('WS 帧被捕获', frames.length >= 1, `frames=${frames.length} dirs=${frames.map((f) => f.direction).join(',')}`)
  }

  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  httpServer.close()
  httpsServer.close()
  wsServer.close()
  process.exit(failed > 0 ? 1 : 0)
}

/* ---------- minimal ws client through proxy ---------- */
async function testWebSocket(proxyArg, wsUrl, payload) {
  return new Promise((resolve) => {
    const target = new URL(wsUrl)
    const proxy = new URL(proxyArg)
    const key = forge.util.encode64(forge.random.getBytesSync(16))
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port,
      path: target.href,
      headers: {
        Host: target.host,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    })
    // bounded fallback for the whole attempt: if the engine never answers the
    // upgrade (and never closes), resolve false instead of hanging forever
    setTimeout(() => resolve(false), 8000)
    req.on('upgrade', (res, socket) => {
      if (res.statusCode !== 101) {
        resolve(false)
        return
      }
      const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
      const payloadBuf = Buffer.from(payload)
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
      let buf = Buffer.alloc(0)
      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        if (buf.length < 2) return
        const len0 = buf[1] & 0x7f
        let off = 2
        let frameLen = len0
        if (len0 === 126) {
          if (buf.length < 4) return
          frameLen = buf.readUInt16BE(2)
          off = 4
        }
        let offPayload = off
        let raw = buf.subarray(offPayload, offPayload + frameLen)
        const maskedIn = (buf[1] & 0x80) !== 0
        if (maskedIn) {
          if (buf.length < off + 4 + frameLen) return
          const m = buf.subarray(off, off + 4)
          offPayload = off + 4
          raw = buf.subarray(offPayload, offPayload + frameLen)
          raw = Buffer.from(raw.map((b, i) => b ^ m[i % 4]))
        }
        const text = raw.toString('utf8')
        resolve(text === payload)
        socket.destroy()
      })
    })
    req.on('error', () => resolve(false))
    req.end()
  })
}

main().catch((err) => {
  console.error('E2E fatal:', err)
  process.exit(2)
})
