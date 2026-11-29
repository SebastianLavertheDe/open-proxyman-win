const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const tls = require('node:tls')
const net = require('node:net')
const assert = require('node:assert/strict')

const directory = process.env.OPX_SSL_DEFAULTS_DIR
const profile = path.join(directory, 'profile')
const results = { httpsHosts: [], badgeColors: {}, screenshots: [] }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let win
const js = (code) => win.webContents.executeJavaScript(code)
async function until(code, label) {
  for (const deadline = Date.now() + 20000; Date.now() < deadline; await delay(50)) if (await js(code)) return
  throw new Error('Timed out: ' + label)
}
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function waitForListener(port) {
  for (const deadline = Date.now() + 15000; Date.now() < deadline; await delay(50)) {
    const listening = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('error', () => resolve(false))
    })
    if (listening) return
  }
  throw new Error('Proxy listener did not start')
}
function httpsThroughProxy(port, host, ca) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: host + ':443' })
    req.on('error', reject)
    req.on('connect', (response, socket) => {
      if (response.statusCode !== 200) { socket.destroy(); reject(new Error('CONNECT failed')); return }
      const secured = tls.connect({ socket, servername: host, ca }, () => {
        secured.write('GET /default-check HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n')
      })
      let text = ''
      secured.setTimeout(10000, () => secured.destroy(new Error('TLS request timed out')))
      secured.on('data', (chunk) => { text += chunk.toString() })
      secured.on('error', reject)
      secured.on('end', () => { secured.destroy(); resolve(text) })
    })
    req.end()
  })
}
async function screenshot(name) {
  // A hidden window may return a stale compositor frame even after DOM checks.
  // Showing without activation lets Chromium paint the verified selection/theme.
  win.removeAllListeners('show')
  win.showInactive()
  await delay(350)
  fs.writeFileSync(path.join(directory, name + '.png'), (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG())
  win.hide()
  results.screenshots.push(name + '.png')
}

app.setPath('userData', profile)
app.commandLine.appendSwitch('disable-background-networking')
app.on('browser-window-created', (_event, window) => window.on('show', () => window.hide()))
dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
fs.mkdirSync(path.join(profile, 'storage'), { recursive: true })

;(async () => {
  const port = await freePort()
  // Start with an existing profile that previously required enabling each domain.
  fs.writeFileSync(path.join(profile, 'storage/state.json'), JSON.stringify({
    settings: { listenPort: port, autoOverrideSystemProxy: false, autoStartRecording: true, showQuitAlert: false, language: 'en', updateManifestUrl: '' },
    rules: { sslProxyingWildcard: false, sslProxying: [], sslBypassHosts: ['excluded.example'] }
  }))
  require('../../out/main/index.js')
  await app.whenReady()
  while (!(win = BrowserWindow.getAllWindows()[0])) await delay(20)
  win.setSize(1500, 900)
  win.webContents.setBackgroundThrottling(false)
  await until('!!document.querySelector(".menubar-trigger")', 'app boot')
  await until('window.proxy.stateLoad().then(s => s.rules?.sslProxyingDefaultsVersion === 1)', 'default migration')
  await waitForListener(port)
  const state = await js('window.proxy.stateLoad()')
  assert.equal(state.rules.sslProxyingWildcard, true)
  assert.deepEqual(state.rules.sslProxying, [])
  assert.deepEqual(state.rules.sslBypassHosts, ['excluded.example'])
  const info = await js('window.proxy.certInfo()')
  const ca = fs.readFileSync(info.pemPath)
  const localFile = path.join(directory, 'response.txt')
  fs.writeFileSync(localFile, 'default HTTPS body captured')
  await js(`window.proxy.engineSetRules(${JSON.stringify({ ...state.rules, mapLocal: [{ id: 'fixture', enabled: true, url: 'https://*.fixture.invalid/*', filePath: localFile }] })})`)
  for (const host of ['first.fixture.invalid', 'second.fixture.invalid']) {
    const response = await httpsThroughProxy(port, host, ca)
    assert(/^HTTP\/1\.1 200\b/.test(response) && response.includes('default HTTPS body captured'), response)
    results.httpsHosts.push(host)
  }
  await until('document.querySelectorAll(".tt-row").length >= 4', 'CONNECT and decrypted traffic')
  for (let i = 0; i < 4; i++) {
    if (!await js('!!document.querySelector(".modal-header-close")')) break
    await js('document.querySelector(".modal-header-close").click()')
    await delay(250)
  }
  // Real certificate command encoding is tested separately; this UI stub never installs a CA.
  ipcMain.removeHandler('cert:install')
  ipcMain.handle('cert:install', () => ({ ok: true, message: 'Certificate installed in the CurrentUser Root store.' }))
  await js(`(() => {
    [...document.querySelectorAll('.menubar-trigger')].find(b => b.textContent === 'Certificate').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  })()`)
  await delay(50)
  await js(`(() => {
    const button = [...document.querySelectorAll('.menubar-item')].find(b => /Install Certificate/.test(b.textContent));
    if (!button) throw Error('Install Certificate menu missing');
    button.click();
  })()`)
  await until('!!document.querySelector(".toast-description")', 'certificate toast')
  const toast = await js('document.querySelector(".toast-card").textContent')
  assert(toast.includes('Certificate installed in the CurrentUser Root store.'))
  assert(!toast.includes('\uFFFD'))
  results.certificateToast = toast
  await until('!!document.querySelector("[data-source-group=apps] img.tree-app-icon")?.naturalWidth', 'native application icon')
  results.sidebar = await js(`(() => ({
    groups: [...document.querySelectorAll('[data-source-group]')].map(group => group.dataset.sourceGroup),
    apps: [...document.querySelectorAll('[data-source-group=apps] .sidebar-tree-list > .sidebar-tree-item')].map(row => ({name: row.querySelector('.tree-label')?.textContent, icon: !!row.querySelector('img.tree-app-icon')?.naturalWidth}))
  }))()`)
  assert.deepEqual(results.sidebar.groups, ['apps', 'domains'])
  assert(results.sidebar.apps.some(client => client.icon && !client.name.startsWith('pid:')))
  const clients = await js('window.proxy.clientsList()')
  assert(clients.some(client => client.pid === process.pid && client.icon), 'The request must belong to its caller, not the proxy engine')
  results.sidebar.correctCallerPid = true
  const toggleDomains = `document.querySelector('[data-source-group=domains] > button').click()`
  await js(toggleDomains)
  await until('document.querySelector("[data-source-group=domains] > button").getAttribute("aria-expanded") === "true"')
  const flatDomains = await js(`(() => [...document.querySelectorAll('[data-source-group=domains] .sidebar-tree-list .sidebar-tree-item')].map(row => ({ name: row.querySelector('.tree-label').textContent, expandable: row.hasAttribute('aria-expanded') || !!row.querySelector('.tree-caret') })))()`)
  assert.deepEqual(flatDomains.map(row => row.name), ['first.fixture.invalid', 'second.fixture.invalid'])
  assert(flatDomains.every(row => !row.expandable), 'Domains must be flat, without URL path levels')
  await js('document.querySelector("[data-source-group=apps] .sidebar-tree-list > .sidebar-tree-item .tree-caret").click()')
  const appDomains = await js(`(() => [...document.querySelectorAll('[data-source-group=apps] [role=group] > .sidebar-tree-item')].map(row => ({name: row.querySelector('.tree-label').textContent, level: row.getAttribute('aria-level'), expandable: row.hasAttribute('aria-expanded')})))()`)
  assert.deepEqual(appDomains.map(row => row.name), ['first.fixture.invalid', 'second.fixture.invalid'])
  assert(appDomains.every(row => row.level === '2' && !row.expandable), 'Apps must contain exactly one domain level without URL paths')
  await js('document.querySelector("[data-source-group=apps] [role=group] > .sidebar-tree-item").click()')
  await until('[...document.querySelectorAll(".tt-row")].every(row => row.textContent.includes("first.fixture.invalid"))', 'app and domain filter')
  assert(await js('!!document.querySelector("[data-source-group=apps] [role=group] > .sidebar-tree-item.active")'))
  await js('document.querySelector("[data-source-group=apps] [role=group] > .sidebar-tree-item.active").click()')
  await until('document.querySelectorAll(".tt-row").length >= 4', 'reset domain filter')
  results.sidebar.appDomains = appDomains.map(row => row.name)
  results.sidebar.flatDomains = flatDomains.map(row => row.name)
  await js(toggleDomains)
  assert.equal(await js('localStorage.getItem("tree-fold:group:domains")'), 'closed')
  for (const theme of ['light', 'dark']) {
    await js(`(() => {
      document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}');
      for (const key of [...document.documentElement.style]) if(key.startsWith('--tt-')) document.documentElement.style.removeProperty(key);
    })()`)
    const colors = []
    for (const method of ['CONNECT', 'GET']) {
      const normal = await js(`(() => { const row = [...document.querySelectorAll('.tt-row')].find(r => r.querySelector('.mbadge-method')?.textContent === '${method}'); if (!row) throw Error('Missing ${method}'); const other = [...document.querySelectorAll('.tt-row')].find(r => r !== row); other.click(); return true })()`)
      assert(normal)
      await delay(40)
      const before = await js(`(() => { const row = [...document.querySelectorAll('.tt-row')].find(r => r.querySelector('.mbadge-method')?.textContent === '${method}'); return [...row.querySelectorAll('.mbadge')].map(b => ({ text:b.textContent, color:getComputedStyle(b).color, background:getComputedStyle(b).backgroundColor })) })()`)
      await js(`([...document.querySelectorAll('.tt-row')].find(r => r.querySelector('.mbadge-method')?.textContent === '${method}')).click()`)
      await delay(50)
      const selected = await js(`(() => { const row = document.querySelector('.tt-row.selected'); return [...row.querySelectorAll('.mbadge')].map(b => ({ text:b.textContent, color:getComputedStyle(b).color, background:getComputedStyle(b).backgroundColor })) })()`)
      assert.deepEqual(selected, before, 'Badge text/background must retain their contrast when selected')
      colors.push(...selected)
      await js(`(() => { const side = document.querySelectorAll('.detail-side')[1]; [...side.querySelectorAll('.mini-tab')].find(tab => tab.textContent === 'Body').click() })()`)
      if (method === 'CONNECT') {
        await until('!!document.querySelector("[data-response-state=connection]")', 'CONNECT tunnel body explanation')
        assert.equal(await js('document.querySelectorAll(".encrypt-btn").length'), 0)
        assert(!(await js('document.querySelector(".detail-root").textContent')).includes('Enable only this domain'))
        await screenshot(theme + '-connection')
      } else {
        await until('document.querySelectorAll(".detail-side")[1].textContent.includes("default HTTPS body captured")', 'automatically decrypted response body')
        assert.equal(await js('document.querySelectorAll("[data-response-state=connection]").length'), 0)
      }
    }
    results.badgeColors[theme] = colors
    await screenshot(theme + '-selected')
  }
  await delay(600)
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'storage/state.json'), 'utf8')).rules.sslProxyingDefaultsVersion, 1)
  await js('window.proxy.engineStop()')
  fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(results, null, 2))
  app.quit()
})().catch((error) => { console.error(error.stack || error); app.exit(1) })
setTimeout(() => { console.error('SSL defaults UI fixture timed out'); app.exit(2) }, 55000).unref()
