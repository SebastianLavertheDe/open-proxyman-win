const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const assert = require('node:assert/strict')
const directory = process.env.OPX_P0_DIR
const profile = path.join(directory, 'profile')
fs.mkdirSync(path.join(profile, 'storage'), { recursive: true })
fs.writeFileSync(path.join(profile, 'storage/state.json'), JSON.stringify({ settings: { listenPort: 0, language: 'en', autoOverrideSystemProxy: false, autoStartRecording: false, showQuitAlert: true, updateManifestUrl: '' } }))
app.setPath('userData', profile)
app.commandLine.appendSwitch('disable-background-networking')
// Only the fixture's self-signed HTTPS proxy needs this; production validates certificates.
app.commandLine.appendSwitch('ignore-certificate-errors')
const nativeDialogs = []
dialog.showMessageBox = async (_win, options) => { nativeDialogs.push(options.message); return { response: options.cancelId ?? 1, checkboxChecked: false } }
dialog.showSaveDialog = async () => ({ canceled: true })
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
const alwaysOnTopCalls = []
app.on('browser-window-created', (_e, win) => {
  win.setPosition(-30000, -30000)
  const setAlwaysOnTop = win.setAlwaysOnTop.bind(win)
  win.setAlwaysOnTop = (enabled, ...args) => { alwaysOnTopCalls.push(enabled); return setAlwaysOnTop(enabled, ...args) }
})
const results = { menus: [], settings: [], network: [], errors: [] }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let win
const js = (code) => { results.lastAction = code.slice(0,500); return win.webContents.executeJavaScript(code) }
async function until(code, label) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) { if (await js(code)) return; await delay(30) }
  throw new Error('Timed out: ' + label)
}
async function menu(top, label, sub) {
  await js(`(() => { const b = [...document.querySelectorAll('.menubar-trigger')].find(b => b.textContent === ${JSON.stringify(top)}); if (!b) throw Error('No menu'); b.dispatchEvent(new MouseEvent('mousedown', { bubbles:true })); })()`)
  await delay(25)
  if (sub) { await js(`(() => { const b = [...document.querySelectorAll('.menubar-item')].find(b => b.querySelector('.menubar-label')?.textContent === ${JSON.stringify(sub)}); if (!b) throw Error('No submenu'); b.dispatchEvent(new MouseEvent('mouseover', {bubbles:true})); })()`); await delay(25) }
  await js(`(() => { const b = [...document.querySelectorAll('.menubar-item')].find(b => b.querySelector('.menubar-label')?.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) throw Error('Disabled/missing menu item: '+${JSON.stringify(label)}); b.click(); })()`)
  await delay(90)
  results.menus.push(top + '/' + label)
}
async function closeDialogs() {
  for (let i = 0; i < 5 && await js('document.querySelectorAll(".modal-panel").length'); i++) {
    await js('document.querySelectorAll(".modal-header-close,.settings-close")[document.querySelectorAll(".modal-header-close,.settings-close").length-1]?.click()')
    await delay(250)
  }
}
async function settingsTab(label, section) {
  if (section) assert(await js(`[...document.querySelectorAll('.settings-tab')].some(b=>b.textContent===${JSON.stringify(label)})`), 'settings category contains '+label)
  await js(`([...document.querySelectorAll('.settings-tab')].find(b=>b.textContent===${JSON.stringify(label)})).click()`)
  await delay(60)
}
async function screenshot(name) { await delay(300); fs.writeFileSync(path.join(directory, name + '.png'), (await win.webContents.capturePage()).toPNG()) }
async function inputValue(label, value) {
  await js(`(() => { const input = [...document.querySelectorAll('input')].find(el=>el.getAttribute('aria-label')===${JSON.stringify(label)}); if (!input) throw Error('Missing input'); input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)}); input.dispatchEvent(new Event('input',{bubbles:true})); })()`)
  await delay(30)
  await js('document.activeElement.blur()')
  await delay(30)
}
function listen(server) { return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))) }
require('../../out/main/index.js')
app.whenReady().then(async () => {
  while (!(win = BrowserWindow.getAllWindows()[0])) await delay(20)
  win.webContents.setBackgroundThrottling(false)
  win.setSize(1440, 1000)
  win.webContents.on('console-message', (_e, _level, message) => { if (/Uncaught|TypeError|Error:/.test(message)) results.errors.push(message) })
  await until('!!document.querySelector(".menubar-trigger")', 'app boot')
  await delay(1500)
  const actualCertificate = await js('window.proxy.certInfo()')
  // Read-only certificate status fixture; no certificate is installed in Windows.
  ipcMain.removeHandler('cert:info')
  ipcMain.handle('cert:info', () => ({ ...actualCertificate, installed: true, trusted: true }))
  await closeDialogs()
  // Test the actual DOM menu path, including emitted ids and App handlers.
  await menu('View', 'New Tab'); await until('document.querySelectorAll(".workspace-tab").length===2', 'new tab')
  const selected = await js('document.querySelector(".workspace-tab[aria-selected=true]").id')
  await menu('View', 'Select Previous Tab'); assert.notEqual(await js('document.querySelector(".workspace-tab[aria-selected=true]").id'), selected)
  await menu('View', 'Select Next Tab'); assert.equal(await js('document.querySelector(".workspace-tab[aria-selected=true]").id'), selected)
  await menu('View', 'Close this Tab'); await until('!document.querySelector(".workspace-tab-bar")', 'close tab')
  await menu('View', 'New Tab'); await menu('View', 'New Tab'); await menu('View', 'Close Other Tabs'); await until('!document.querySelector(".workspace-tab-bar")', 'close other tabs')
  await menu('View', 'Show Filter'); await until('document.activeElement?.className==="statusbar-filter-input"', 'filter focus')
  await menu('View', 'Toggle Full Screen'); await delay(500); assert.equal(win.isFullScreen(), true)
  await menu('View', 'Toggle Full Screen'); await delay(500); assert.equal(win.isFullScreen(), false)
  await menu('Tools', 'External Proxy Settings...', 'Proxy Settings'); await until('document.querySelector(".modal-header-title")?.textContent==="External Proxy"', 'external proxy'); await closeDialogs()
  // Capture a real local response via Compose without changing Windows proxy.
  const origin = http.createServer((_req, res) => res.end('{"fixture":true}'))
  const originPort = await listen(origin)
  await js(`(async()=>{await window.proxy.engineRecording(true); await window.proxy.engineCompose({method:'GET',url:'http://127.0.0.1:${originPort}/p0',headers:[]});})()`)
  await until('!!document.querySelector(".tt-row")', 'captured request')
  await js('document.querySelector(".tt-row").click()'); await delay(50)
  await menu('Diff', 'Add selected items to Diff Pool...'); await until('!!document.querySelector(".diff-pool-item")', 'diff pool')
  await closeDialogs()
  await menu('Diff', 'Open Diff View...'); await until('!!document.querySelector(".diff-root")', 'open diff')
  await js('document.querySelector(".diff-pool-item").click()'); await delay(60)
  await menu('Diff', 'Left Side'); await menu('Diff', 'Right Side')
  assert(await js('[...document.querySelectorAll(".diff-pickers select")].slice(-2).every(s=>s.value.length>0)'))
  await closeDialogs()
  await menu('Certificate', 'Reset all Proxyman Certificate'); await until('!!document.querySelector(".modal-panel")', 'certificate reset confirmation'); await closeDialogs()
  await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"I",code:"KeyI",ctrlKey:true,shiftKey:true,bubbles:true}))')
  await until('!!document.querySelector(".modal-panel[aria-label=Scripting]")', 'scripting shortcut'); await closeDialogs()
  results.menus.push('Ctrl+Shift+I')
  await menu('OpenProxyman', 'Settings...'); await until('!!document.querySelector(".settings-window")', 'settings')
  for (const label of ['Content Layout:', 'Port Number:', 'Use HTTP/2', 'Truncation Style:', 'Generate new...']) assert((await js('document.querySelector(".settings-window").textContent')).includes(label), label)
  await inputValue('Port Number:', '9090')
  await js('[...document.querySelectorAll("input[type=checkbox]")].find(s=>s.getAttribute("aria-label")==="Use HTTP/2").click()')
  await screenshot('general')
  await js('document.querySelector("input[type=radio][value=vertical]").click()')
  await delay(50)
  await settingsTab('Advanced')
  for (const label of ['Stay on top', 'Use 24-Hour Time', 'Only listen on localhost', 'Show Resource Usage in Bottom Bar', 'Restore']) assert((await js('document.querySelector(".settings-window").textContent')).includes(label), label)
  await js('[...document.querySelectorAll("input[type=checkbox]")].find(s=>s.getAttribute("aria-label")==="Stay on top").click()'); await until('(async()=> (await window.proxy.stateLoad()).settings.stayOnTop === true)()', 'stay-on-top saved'); assert.equal(alwaysOnTopCalls.at(-1), true, 'saved preference must reach Electron setAlwaysOnTop')
  const settingsGeometry = await js(`(()=>{
    const headers=[...document.querySelectorAll('.settings-section-intro h3')].map(e=>({text:e.textContent,x:e.getBoundingClientRect().x}));
    const checkbox=document.querySelector('input[aria-label="Use 24-Hour Time"]').getBoundingClientRect();
    const sidebar=document.querySelector('.settings-sidebar-panel').getBoundingClientRect();
    const toolbar=document.querySelector('.settings-page-toolbar').getBoundingClientRect();
    return {headers,checkboxX:checkbox.x,sidebarWidth:sidebar.width,toolbarHeight:toolbar.height,labelAlign:getComputedStyle(document.querySelector('.settings-column-label')).textAlign};
  })()`)
  assert.deepEqual(settingsGeometry.headers.slice(0,4).map(h=>h.text),['System proxy','App updates','Time format','Miscellaneous'])
  assert(settingsGeometry.headers.slice(0,4).every(h=>Math.abs(h.x-settingsGeometry.headers[0].x)<1),'section headings share the content left edge')
  assert(settingsGeometry.checkboxX > settingsGeometry.headers[0].x + 150,'checkboxes remain in the control column')
  assert.equal(settingsGeometry.sidebarWidth,220);assert.equal(settingsGeometry.toolbarHeight,54);assert.equal(settingsGeometry.labelAlign,'right')
  results.settingsGeometry=settingsGeometry
  await screenshot('advanced')
  await settingsTab('Proxy')
  assert((await js('document.querySelector(".settings-window").textContent')).includes('Outbound proxy'))
  await screenshot('proxy')
  await settingsTab('Tools', 'Integrations')
  for (const label of ['Append Proxyman Headers to matched flows', 'Copy command', 'Request timeout', 'Default path', 'Response delay']) assert((await js('document.querySelector(".settings-window").textContent')).includes(label), label)
  await screenshot('tools')
  await inputValue('Request timeout', '0')
  await inputValue('Response delay', '65')
  await inputValue('Default path', path.join(directory, 'maplocal'))
  await closeDialogs()
  await delay(450)
  const persisted = await js('window.proxy.stateLoad()')
  assert.equal(persisted.settings.contentLayout, 'vertical'); assert.equal(persisted.settings.stayOnTop, true)
  assert.equal(persisted.settings.requestTimeoutSeconds, 0); assert.equal(persisted.settings.mapLocalDelayMs, 65)
  assert.equal(persisted.rules.h2Enabled, true); assert.equal(persisted.rules.h2UpstreamEnabled, true)
  const localFile = await js('window.proxy.createMapLocalFile("eyJtb2NrIjp0cnVlfQ==")')
  assert.equal(path.dirname(localFile), path.join(directory, 'maplocal')); assert.equal(fs.readFileSync(localFile, 'utf8'), '{"mock":true}')
  assert.equal(await js('!!document.querySelector(".detail-vertical")'), true)
  await menu('OpenProxyman', 'Settings...'); await until('!!document.querySelector(".settings-window")', 'font settings'); await settingsTab('Appearance')
  await js(`(()=>{const select=document.querySelector('.settings-window select option[value=zh]').parentElement; select.value='zh'; select.dispatchEvent(new Event('change',{bubbles:true}));})()`)
  await delay(80)
  win.webContents.debugger.attach('1.3')
  await win.webContents.debugger.sendCommand('DOM.enable')
  await win.webContents.debugger.sendCommand('CSS.enable')
  const {root:fontDocument} = await win.webContents.debugger.sendCommand('DOM.getDocument')
  const {nodeId:fontNode} = await win.webContents.debugger.sendCommand('DOM.querySelector',{nodeId:fontDocument.nodeId,selector:'.settings-tab-label'})
  results.settingsFonts = { computed:await js(`getComputedStyle(document.querySelector('.settings-tab-label')).fontFamily`), ...await win.webContents.debugger.sendCommand('CSS.getPlatformFontsForNode',{nodeId:fontNode}) }
  if (process.platform === 'win32') assert(results.settingsFonts.fonts.some(font => font.familyName === 'Microsoft YaHei UI'), 'Chinese settings captions use the Windows sans-serif font')
  win.webContents.debugger.detach()
  await js(`(()=>{const select=document.querySelector('.settings-window select option[value=en]').parentElement; select.value='en'; select.dispatchEvent(new Event('change',{bubbles:true}));})()`)
  await closeDialogs()
  results.settings.push('General', 'Advanced', 'Proxy', 'Tools', 'persisted changes', 'live layout', 'stay on top', 'HTTP/2 rules', 'Compose timeout default', 'Map Local default folder')
  // Verify authenticated HTTP and TLS proxy routing with only loopback servers.
  let authenticated = 0
  const proxyHandler = (req, res) => {
    if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from('audit-user:audit-pass').toString('base64')) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="p0"' }); res.end(); return
    }
    authenticated++; res.end(JSON.stringify({ version: '99.0.0' }))
  }
  const httpProxy = http.createServer(proxyHandler)
  const ca = path.join(profile, 'data/ca')
  const tlsProxy = https.createServer({ cert: fs.readFileSync(path.join(ca, 'root.pem')), key: fs.readFileSync(path.join(ca, 'root.key')) }, proxyHandler)
  for (const [protocol, proxyServer] of [['http', httpProxy], ['https', tlsProxy]]) {
    const port = await listen(proxyServer)
    await js(`(async()=>{const s=(await window.proxy.stateLoad()).settings; await window.proxy.engineSetSettings({...s,outboundProxy:{enabled:true,protocol:${JSON.stringify(protocol)},host:'127.0.0.1',port:${port},authentication:true,username:'audit-user',password:'audit-pass'}})})()`)
    const response = await js('window.proxy.appRequest("http://p0-destination.invalid/manifest")')
    assert.equal(response.status, 200); assert.equal(JSON.parse(response.body).version, '99.0.0')
    results.network.push(protocol.toUpperCase() + ' proxy + Basic authentication')
    proxyServer.closeAllConnections(); await new Promise((resolve) => proxyServer.close(resolve))
  }
  assert.equal(authenticated, 2)
  await js('(async()=>{const s=(await window.proxy.stateLoad()).settings;await window.proxy.engineSetSettings({...s,outboundProxy:{...s.outboundProxy,enabled:false}})})()')
  assert.equal((await js(`window.proxy.appRequest('http://127.0.0.1:${originPort}/direct')`)).status, 200)
  results.network.push('disabled proxy returns to direct requests')
  await menu('File', 'Close'); await menu('OpenProxyman', 'Close')
  assert.equal(nativeDialogs.filter((message) => message.includes('Quit Proxyman?')).length, 2)
  assert.equal(win.isDestroyed(), false)
  results.settings.push('quit confirmation cancels both Close menu paths')
  results.nativeDialogs = nativeDialogs
  assert.deepEqual(results.errors, [])
  fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(results, null, 2))
  origin.closeAllConnections(); origin.close()
  await js('(async()=>{const s=(await window.proxy.stateLoad()).settings;await window.proxy.engineSetSettings({...s,showQuitAlert:false})})()')
  app.quit()
}).catch((error) => {
  results.failure = error.stack || String(error)
  fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(results, null, 2))
  app.exit(1)
})
setTimeout(() => { fs.writeFileSync(path.join(directory, 'timeout.txt'), 'Fixture exceeded 100 seconds'); app.exit(2) }, 100000).unref()
