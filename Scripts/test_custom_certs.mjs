// E2E test: Custom certificates — per-host certificate presented during MITM
// (client sees the exact imported cert) and custom root CA used to sign
// leaves (client sees a leaf issued by the imported CA).
// Usage: node Scripts/test_custom_certs.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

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

function makeSelfSigned(host) {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date(Date.now() - 86400000)
  cert.validity.notAfter = new Date(Date.now() + 864000000)
  cert.setSubject([{ name: 'commonName', value: host }])
  cert.setIssuer([{ name: 'commonName', value: host }])
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: host }, { type: 7, value: '127.0.0.1' }] }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
    certDerBase64: Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary').toString('base64'),
    sha256: sha256Hex(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes())
  }
}

function makeCa() {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date(Date.now() - 86400000)
  cert.validity.notAfter = new Date(Date.now() + 864000000)
  const attrs = [{ name: 'commonName', value: 'Custom Test CA' }]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([{ name: 'basicConstraints', cA: true, critical: true }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return {
    cert: forge.pki.certificateToPem(cert),
    key: forge.pki.privateKeyToPem(keys.privateKey)
  }
}

function sha256Hex(input) {
  const md = forge.md.sha256.create()
  md.update(input)
  return md
    .digest()
    .toHex()
    .replace(/(.{2})/g, '$1:')
    .replace(/:$/, '')
}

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
    off = size + 2 + off
  }
  return Buffer.concat(out)
}

/** HTTPS GET through the proxy; resolves status + peer cert SHA-256 fingerprint */
function proxyHttps(proxyUrl, targetUrl) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    const proxy = new URL(proxyUrl)
    const connectReq = http.request({ host: proxy.hostname, port: proxy.port, path: `${target.hostname}:${target.port || 443}`, method: 'CONNECT' })
    // bounded: a stalled CONNECT/TLS tunnel must fail the check, not wedge the suite
    let tlsSocketRef = null
    const timer = setTimeout(() => {
      connectReq.destroy()
      tlsSocketRef?.destroy()
      reject(new Error('proxyHttps timeout after 15000ms'))
    }, 15000)
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer)
        reject(new Error('CONNECT failed: ' + res.statusCode))
        return
      }
      let peerCert
      const tlsSocket = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: false }, () => {
        peerCert = tlsSocket.getPeerCertificate()
        tlsSocket.write(`GET ${target.pathname || '/'} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`)
      })
      tlsSocketRef = tlsSocket
      let buf = Buffer.alloc(0)
      let headerDone = false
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
        resolve({ status, body: body.toString(), fingerprint: peerCert?.fingerprint256, subject: peerCert?.subject?.CN, issuer: peerCert?.issuer?.CN })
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

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-custom-certs-'))

  const hostCert = makeSelfSigned('custom.test.local')
  const ca = makeCa()
  const serverCert = makeSelfSigned('secure.test.local')

  const httpsServer = https.createServer({ key: serverCert.key, cert: serverCert.cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('HTTPS-FIXTURE')
  })
  const httpsPort = await listenOnRandomPort(httpsServer)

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
      mapLocal: [],
      mapRemote: [],
      blockAllow: [],
      noCache: [],
      dnsOverride: [
        { id: 'd1', enabled: true, host: 'custom.test.local', ip: '127.0.0.1' },
        { id: 'd2', enabled: true, host: 'secure.test.local', ip: '127.0.0.1' }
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
  sendToEngine({
    type: 'customCerts',
    payload: { root: null, hostCerts: [{ host: 'custom.test.local', port: 0, certPem: hostCert.cert, keyPem: hostCert.key }] }
  })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  const proxy = `http://127.0.0.1:${proxyPort}`

  // 1. per-host custom certificate: client sees the EXACT imported cert
  try {
    const r = await proxyHttps(proxy, `https://custom.test.local:${httpsPort}/data`)
    check('自定义 host 证书被原样呈现', r.status === 200 && (r.fingerprint ?? '').toUpperCase() === hostCert.sha256.toUpperCase() && r.subject === 'custom.test.local', `status=${r.status} fp=${r.fingerprint} expect=${hostCert.sha256}`)
  } catch (e) {
    check('自定义 host 证书被原样呈现', false, e.message)
  }

  // 2. custom root CA signs the leaf for other hosts
  // customCerts are applied synchronously through the fake parentPort
  sendToEngine({ type: 'customCerts', payload: { root: { certPem: ca.cert, keyPem: ca.key }, hostCerts: [{ host: 'custom.test.local', port: 0, certPem: hostCert.cert, keyPem: hostCert.key }] } })
  try {
    const r = await proxyHttps(proxy, `https://secure.test.local:${httpsPort}/data`)
    check('自定义根 CA 签发叶子证书', r.status === 200 && r.issuer === 'Custom Test CA', `status=${r.status} issuer=${r.issuer}`)
  } catch (e) {
    check('自定义根 CA 签发叶子证书', false, e.message)
  }

  // 3. clearing the custom root restores the default CA
  sendToEngine({ type: 'customCerts', payload: { root: null, hostCerts: [] } })
  try {
    const r = await proxyHttps(proxy, `https://secure.test.local:${httpsPort}/data`)
    check('清除自定义根后回到默认 CA', r.status === 200 && r.issuer !== 'Custom Test CA', `status=${r.status} issuer=${r.issuer}`)
  } catch (e) {
    check('清除自定义根后回到默认 CA', false, e.message)
  }

  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  httpsServer.close()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('E2E fatal:', err)
  process.exit(2)
})
