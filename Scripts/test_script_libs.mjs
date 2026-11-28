// E2E test: vendored @libs (pako / crypto-js / lodash) + the Pako / CryptoJS
// addons, end-to-end through the engine harness (script worker require path).
// Asserts:
//   - require('@libs/pako'|'@libs/crypto-js'|'@libs/lodash') inside a script
//     hook works (worker sandbox require shortcuts), pako deflate/inflate
//     roundtrip, SHA256('abc') known digest, lodash cloneDeep/map semantics;
//   - require('@addons/Pako.js') and require('@addons/CryptoJS.js') work and
//     are functional (compress / hash / AES roundtrip);
//   - auto-landing writes exactly Proxyman's file set: 8 @libs / 30 @addons,
//     with the legacy pre-parity helpers (btoa_helper/uuid/vkbeautify) gone.
// Usage: node Scripts/test_script_libs.mjs
import { createServer as createHttpServer } from 'node:http'
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitFor } from './test-helpers.mjs'

/* ---------- fake parentPort harness ---------- */
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()

/* ---------- load built engine bundle ---------- */
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
await import('file:///' + path.join(projectRoot, 'out/main/engine.js').replace(/\\/g, '/'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-libs-'))
const modulesDir = path.join(dataDir, 'scripting-modules')
const proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir })
sendToEngine({ type: 'start' })
await waitForProxyListening({ waitForMessage })

/* ---------- fixture echoes request headers ---------- */
const fixture = createHttpServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ headers: req.headers }))
})
const fixturePort = await listenOnRandomPort(fixture)

/* ---------- script exercising @libs + @addons ---------- */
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
    reverseProxy: [],
    latency: [],
    externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
    clientTLSIdentities: [],
    breakpoints: [],
    scripts: [
      {
        id: 'libs1',
        enabled: true,
        name: 'vendored-libs-test',
        code: `const pako = require('@libs/pako');
const CryptoJS = require('@libs/crypto-js');
const _ = require('@libs/lodash');
const PakoAddon = require('@addons/Pako.js');
const CryptoAddon = require('@addons/CryptoJS.js');

function onRequest(context, url, request) {
  // pako: deflate -> inflate roundtrip (+ gzip roundtrip)
  const deflated = pako.deflate('hello pako roundtrip xyz');
  const inflated = pako.inflate(deflated, { to: 'string' });
  request.headers['x-pako-roundtrip'] = inflated === 'hello pako roundtrip xyz' ? 'ok' : 'bad:' + inflated;
  const gz = pako.gzip('gzip me please');
  request.headers['x-pako-gzip'] = pako.ungzip(gz, { to: 'string' }) === 'gzip me please' ? 'ok' : 'bad';

  // crypto-js: known SHA-256 digest + AES encrypt/decrypt roundtrip
  request.headers['x-crypto-sha256'] = CryptoJS.SHA256('abc').toString();
  const cipher = CryptoJS.AES.encrypt('secret-msg', 'k1').toString();
  request.headers['x-crypto-aes'] = CryptoJS.AES.decrypt(cipher, 'k1').toString(CryptoJS.enc.Utf8) === 'secret-msg' ? 'ok' : 'bad';

  // lodash: cloneDeep must not alias, map must project
  const obj = { a: { b: [1, 2, 3] } };
  const clone = _.cloneDeep(obj);
  clone.a.b.push(4);
  request.headers['x-lodash-deep'] = JSON.stringify(obj.a.b) === '[1,2,3]' && JSON.stringify(clone.a.b) === '[1,2,3,4]' ? 'ok' : 'bad';
  request.headers['x-lodash-map'] = JSON.stringify(_.map([1, 2, 3], (n) => n * 2));

  // addons: Pako compress + CryptoJS hash/AES wrappers
  request.headers['x-addon-pako'] = PakoAddon.inflate(PakoAddon.deflate('addon pako payload')) === 'addon pako payload' ? 'ok' : 'bad';
  request.headers['x-addon-gzip'] = PakoAddon.ungzip(PakoAddon.gzip('gzip addon')) === 'gzip addon' ? 'ok' : 'bad';
  request.headers['x-addon-crypto-sha256'] = CryptoAddon.sha256('abc');
  request.headers['x-addon-crypto-aes'] = CryptoAddon.decryptAES(CryptoAddon.encryptAES('addon secret', 'pw'), 'pw') === 'addon secret' ? 'ok' : 'bad';
}`
      }
    ],
    rewrite: [],
    redirect: [],
    abort: [],
    h2Enabled: false,
    h2cUpstream: false
  }
})

/* ---------- traffic (poll: the scripting worker boots lazily and the heavy
 * vendored libs take a moment to compile — requests sent before the boot RPC
 * resolves legitimately bypass hooks, so probe until the hook lands) ---------- */
const sendProbe = () =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: `http://127.0.0.1:${fixturePort}/target`,
        method: 'GET',
        headers: { Host: `127.0.0.1:${fixturePort}` }
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())))
      }
    )
    req.on('error', reject)
    req.end()
  })
const resp = await waitFor('script hook to apply vendored-libs headers', async () => {
  const r = await sendProbe()
  return r.headers && r.headers['x-pako-roundtrip'] ? r : false
})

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
const hdr = resp.headers ?? {}

/* ---------- @libs assertions ---------- */
check('@libs/pako deflate->inflate roundtrip', hdr['x-pako-roundtrip'] === 'ok', `got=${hdr['x-pako-roundtrip']}`)
check('@libs/pako gzip->ungzip roundtrip', hdr['x-pako-gzip'] === 'ok', `got=${hdr['x-pako-gzip']}`)
check(
  "@libs/crypto-js SHA256('abc') known digest",
  hdr['x-crypto-sha256'] === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  `got=${hdr['x-crypto-sha256']}`
)
check('@libs/crypto-js AES encrypt/decrypt roundtrip', hdr['x-crypto-aes'] === 'ok', `got=${hdr['x-crypto-aes']}`)
check('@libs/lodash cloneDeep is deep (no aliasing)', hdr['x-lodash-deep'] === 'ok', `got=${hdr['x-lodash-deep']}`)
check('@libs/lodash map projects', hdr['x-lodash-map'] === '[2,4,6]', `got=${hdr['x-lodash-map']}`)

/* ---------- @addons assertions ---------- */
check('@addons/Pako.js deflate/inflate functional', hdr['x-addon-pako'] === 'ok', `got=${hdr['x-addon-pako']}`)
check('@addons/Pako.js gzip/ungzip functional', hdr['x-addon-gzip'] === 'ok', `got=${hdr['x-addon-gzip']}`)
check(
  '@addons/CryptoJS.js sha256 functional',
  hdr['x-addon-crypto-sha256'] === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  `got=${hdr['x-addon-crypto-sha256']}`
)
check('@addons/CryptoJS.js AES roundtrip functional', hdr['x-addon-crypto-aes'] === 'ok', `got=${hdr['x-addon-crypto-aes']}`)

/* ---------- auto-landing file counts (Proxyman parity: 8 libs / 30 addons) ---------- */
try {
  await waitFor('@libs/@addons landed', () => {
    try {
      return fs.readdirSync(path.join(modulesDir, '@libs')).length === 8 && fs.readdirSync(path.join(modulesDir, '@addons')).length === 30
    } catch {
      return false
    }
  })
  const libs = fs.readdirSync(path.join(modulesDir, '@libs')).sort()
  const addons = fs.readdirSync(path.join(modulesDir, '@addons')).sort()
  check('@libs has exactly 8 files', libs.length === 8, `got ${libs.length}: ${libs.join(', ')}`)
  check('@addons has exactly 30 files', addons.length === 30, `got ${addons.length}`)
  const required = ['crypto-js.js', 'lodash.js', 'pako.js', 'vkBeautify.js', 'atob.js', 'btoa.js', 'base64.js', 'hashes.js']
  check('@libs matches Proxyman file set', required.every((f) => libs.includes(f)), `missing: ${required.filter((f) => !libs.includes(f)).join(', ')}`)
  check('Pako.js addon landed', addons.includes('Pako.js'), `addons=${addons.join(', ')}`)
  check('CryptoJS.js addon landed', addons.includes('CryptoJS.js'))
  check(
    'legacy helpers removed (btoa_helper/uuid/vkbeautify)',
    !libs.some((f) => f === 'btoa_helper.js' || f === 'uuid.js' || f === 'vkbeautify.js'),
    `libs=${libs.join(', ')}`
  )
} catch (e) {
  check('@libs/@addons landed', false, String(e))
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
