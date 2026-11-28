// E2E test: Access Control engine gating — allowList deny/allow, prompt mode
// round trip (engine → renderer ask → decision), disallowAll with loopback
// always allowed. Connects through a non-loopback NIC address so the remote
// path is exercised for real.
// Usage: node Scripts/test_access_control.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as os from 'node:os'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening } from './test-helpers.mjs'

const require = createRequire(import.meta.url)
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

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

/** First non-loopback IPv4 address of this machine. */
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address
    }
  }
  return null
}

function baseRules(extra = {}) {
  return {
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
    scripts: [],
    h2Enabled: false,
    h2cUpstream: false,
    ...extra
  }
}

async function main() {
  const nicIp = lanIp()
  if (!nicIp) {
    console.log('SKIP: no non-loopback NIC available')
    process.exit(0)
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-access-'))
  const fixture = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ACCESS-FIXTURE')
  })
  const fixturePort = await listenOnRandomPort(fixture)

  const engineLoaded = waitForMessage((m) => m.type === 'ready', 20000)
  require(path.join(projectRoot, 'out/main/engine.js'))
  const proxyPort = await getFreePort()
  sendToEngine({ type: 'init', port: proxyPort, host: '0.0.0.0', dataDir })
  await engineLoaded
  sendToEngine({ type: 'rules', rules: baseRules({ accessControl: { mode: 'allowList', entries: [{ id: 'a1', ip: '192.0.2.9', enabled: true }] } }) })
  sendToEngine({ type: 'start' })
  await waitForProxyListening({ waitForMessage })

  const proxyUrl = `http://${nicIp}:${proxyPort}`
  const loopbackProxyUrl = `http://127.0.0.1:${proxyPort}`

  /** GET via proxy; resolves {ok, status, error} — connection failures are results, not throws */
  function proxyGet(targetUrl, timeoutMs = 6000, proxyAddr = proxyUrl) {
    return new Promise((resolve) => {
      const target = new URL(targetUrl)
      const pu = new URL(proxyAddr)
      const req = http.request({
        host: pu.hostname,
        port: pu.port,
        path: target.href,
        method: 'GET',
        headers: { Host: target.host },
        agent: new http.Agent({ keepAlive: false, maxSockets: 1 })
      })
      const timer = setTimeout(() => {
        req.destroy()
        resolve({ ok: false, status: 0, error: 'timeout' })
      }, timeoutMs)
      req.on('response', (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          clearTimeout(timer)
          resolve({ ok: true, status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        })
      })
      req.on('error', (err) => {
        clearTimeout(timer)
        resolve({ ok: false, status: 0, error: err.message })
      })
      req.end()
    })
  }

  // 1. allowList without this machine's IP: remote connection destroyed
  {
    const r = await proxyGet(`http://127.0.0.1:${fixturePort}/x`)
    check('allowList 未含本机 IP → 拒绝', !r.ok, JSON.stringify(r))
  }
  // loopback still allowed under allowList (connect via 127.0.0.1)
  {
    const r = await proxyGet(`http://127.0.0.1:${fixturePort}/x`, 6000, loopbackProxyUrl)
    check('allowList 下 loopback 始终放行', r.ok && r.body === 'ACCESS-FIXTURE', JSON.stringify(r))
  }

  // 2. allowList including this machine's IP: allowed
  // accessControl rules are applied synchronously through the fake parentPort
  sendToEngine({
    type: 'rules',
    rules: baseRules({ accessControl: { mode: 'allowList', entries: [{ id: 'a2', ip: nicIp, enabled: true }, { id: 'a3', ip: '192.0.2.9', enabled: false }] } })
  })
  {
    const r = await proxyGet(`http://127.0.0.1:${fixturePort}/y`)
    check('allowList 含本机 IP → 放行', r.ok && r.body === 'ACCESS-FIXTURE', JSON.stringify(r))
  }

  // 3. disabled entry does not grant access (but loopback still works; the
  // machine's other entry above keeps it allowed — check via prompt mode next)

  // 4. prompt mode: engine asks, allow resolves the paused socket
  let promptId = null
  const promptSeen = waitForMessage((m) => m.type === 'accessControlPrompt' && (promptId = m.id) !== null && m.ip.includes(nicIp), 10000)
  // accessControl rules are applied synchronously through the fake parentPort
  sendToEngine({ type: 'rules', rules: baseRules({ accessControl: { mode: 'prompt', entries: [] } }) })
  {
    const pending = proxyGet(`http://127.0.0.1:${fixturePort}/prompt-allow`)
    await promptSeen
    check('prompt 模式引擎发出询问', promptId !== null && engineMessages.some((m) => m.type === 'accessControlPrompt'), `id=${promptId}`)
    sendToEngine({ type: 'accessControlPromptResponse', id: promptId, allow: true })
    const r = await pending
    check('prompt 允许后连接完成', r.ok && r.body === 'ACCESS-FIXTURE', JSON.stringify(r))
  }
  // 5. prompt mode deny destroys
  {
    promptId = null
    const answered = new Set(engineMessages.filter((m) => m.type === 'accessControlPrompt').map((m) => m.id))
    const promptSeen2 = waitForMessage(
      (m) => {
        if (m.type !== 'accessControlPrompt' || answered.has(m.id)) return false
        promptId = m.id
        return true
      },
      10000
    )
    const pending = proxyGet(`http://127.0.0.1:${fixturePort}/prompt-deny`)
    await promptSeen2
    sendToEngine({ type: 'accessControlPromptResponse', id: promptId, allow: false })
    const r = await pending
    check('prompt 拒绝后连接被断开', !r.ok, JSON.stringify(r))
  }

  // 6. disallowAll: remote denied, loopback allowed
  // accessControl rules are applied synchronously through the fake parentPort
  sendToEngine({ type: 'rules', rules: baseRules({ accessControl: { mode: 'disallowAll', entries: [] } }) })
  {
    const r = await proxyGet(`http://127.0.0.1:${fixturePort}/z`)
    check('disallowAll 拒绝远程设备', !r.ok, JSON.stringify(r))
    const r2 = await proxyGet(`http://127.0.0.1:${fixturePort}/w`, 6000, loopbackProxyUrl)
    check('disallowAll 下 loopback 放行', r2.ok && r2.body === 'ACCESS-FIXTURE', JSON.stringify(r2))
  }

  console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
  fixture.close()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('E2E fatal:', err)
  process.exit(2)
})
