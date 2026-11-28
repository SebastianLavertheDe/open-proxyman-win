const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const assert = require('node:assert/strict')
const directory = process.env.OPX_P1_DIR
const profile = path.join(directory, 'profile')
fs.mkdirSync(path.join(profile, 'storage'), { recursive: true })
fs.writeFileSync(path.join(profile, 'storage/state.json'), JSON.stringify({ settings: { listenPort: 0, language: 'en', autoOverrideSystemProxy: false, autoStartRecording: false, showQuitAlert: false, updateManifestUrl: '' } }))
app.setPath('userData', profile)
app.commandLine.appendSwitch('disable-background-networking')
// Only the fixture's self-signed HTTPS proxy needs this; production validates certificates.
app.commandLine.appendSwitch('ignore-certificate-errors')
const nativeDialogs = []
dialog.showMessageBox = async (_win, options) => { nativeDialogs.push(options.message); return { response: options.cancelId ?? 1, checkboxChecked: false } }
dialog.showSaveDialog = async () => ({ canceled: true })
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
app.on('browser-window-created', (_e, win) => { win.setPosition(-30000, -30000) })
const results = { menus: [], settings: [], network: [], errors: [] }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let win
const js = (code) => { results.lastAction = code.slice(0, 500); return win.webContents.executeJavaScript(code) }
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
async function screenshot(name) { await delay(300); fs.writeFileSync(path.join(directory, name + '.png'), (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG()) }
async function inputValue(label, value) {
  await js(`(() => { const input = [...document.querySelectorAll('input')].find(el=>el.getAttribute('aria-label')===${JSON.stringify(label)}); if (!input) throw Error('Missing input'); input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)}); input.dispatchEvent(new Event('input',{bubbles:true})); })()`)
  await delay(30)
  await js('document.activeElement.blur()')
  await delay(30)
}
function listen(server) { return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))) }
async function clickText(text, selector = 'button') {
  await until(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.textContent.trim() === ${JSON.stringify(text)})`, 'control ' + text)
  await js(`(() => { const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.textContent.trim() === ${JSON.stringify(text)}); if (!button) throw Error('Missing control: '+${JSON.stringify(text)}); button.click() })()`); await delay(80)
}
async function setValue(selector, value) {
  await js(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); if (!input) throw Error('Missing input: '+${JSON.stringify(selector)}); input.focus(); const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype,'value').set.call(input,${JSON.stringify(value)}); input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input',{bubbles:true})); })()`); await delay(80)
}
require('../../out/main/index.js')
app.whenReady().then(async () => {
  while (!(win = BrowserWindow.getAllWindows()[0])) await delay(20)
  win.webContents.setBackgroundThrottling(false); win.setSize(1520, 1040)
  win.webContents.on('console-message', (_e, _level, message) => { if (/Uncaught|TypeError|Error:/.test(message)) results.errors.push(message) })
  await until('!!document.querySelector(".menubar-trigger")', 'app boot'); await delay(1200); await closeDialogs()
  const clickContext = label => clickText(label, '.ctx-label')
  // Workspace context actions close a group atomically and retain the selected workspace.
  await menu('View', 'New Tab'); await menu('View', 'New Tab')
  await js('document.querySelectorAll(".workspace-tab")[1].dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:250,clientY:70}))'); await delay(40)
  assert((await js('document.querySelector(".ctx-menu").textContent')).includes('Close Tabs to the Right'))
  await clickContext('Close Tabs to the Right'); assert.equal(await js('document.querySelectorAll(".workspace-tab").length'), 2)
  await menu('View', 'Close Other Tabs'); results.menus.push('workspace close right and close others')
  const origin = http.createServer((req, res) => { if (req.url === '/redirect') { res.writeHead(302, { Location: '/final' }); res.end() } else if (req.url === '/slow') { req.on('close', () => {}); } else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ path: req.url, host: req.headers.host })) } })
  const originPort = await listen(origin)
  await js(`(async()=>{await window.proxy.engineRecording(true);for(let i=0;i<8;i++)await window.proxy.engineCompose({method:'GET',url:'http://127.0.0.1:${originPort}/tree/branch/'+i,headers:[]});})()`)
  await until('document.querySelectorAll(".tt-row").length>=8', 'traffic')
  await js(`(() => { const handle = document.querySelector('.tt-resize-handle'); handle.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:100})); document.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:145})); document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:145})); })()`)
  await delay(600)
  assert(Object.values((await js('window.proxy.stateLoad()')).settings.columnWidths).some(width => width > 40))
  await js('document.querySelectorAll(".tt-hcell")[1].click()'); await delay(600)
  assert.equal((await js('window.proxy.stateLoad()')).settings.trafficSort.direction, 'asc')
  await js(`(() => { const cells = [...document.querySelectorAll('.tt-hcell')], dataTransfer = new DataTransfer(); cells[1].dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer})); cells[3].dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer})); })()`); await delay(600)
  assert((await js('window.proxy.stateLoad()')).settings.columnOrder.length > 3)
  results.settings.push('table resize, sort and column drag persist')
  const expandable = await js('document.querySelector("[aria-expanded=true]")?.outerHTML')
  assert(expandable, 'sidebar contains expandable tree nodes')
  await js('document.querySelector("[aria-expanded=true] .tree-caret").click()'); await delay(50)
  assert(await js('!!document.querySelector("[aria-expanded=false]")'))
  results.menus.push('sidebar collapse')
  await menu('View', 'Show Filter'); await clickText('New (Ctrl N)')
  await setValue('[aria-label="Filter value"]', '127.0.0.1')
  await until('document.querySelectorAll(".tt-row").length===8', 'structured filter')
  await js('document.querySelector(".filter-rule-line").dispatchEvent(new KeyboardEvent("keydown",{key:"n",ctrlKey:true,bubbles:true}))'); await delay(50)
  assert.equal(await js('document.querySelectorAll(".filter-rule-line").length'), 2)
  await screenshot('table-filter')
  await js('document.querySelector(".filter-rule-line").dispatchEvent(new KeyboardEvent("keydown",{key:"N",ctrlKey:true,shiftKey:true,bubbles:true}))'); await delay(50)
  assert.equal(await js('document.querySelectorAll(".filter-rule-line").length'), 1)
  await js('document.querySelector(".filter-row").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
  results.settings.push('filter rows and shortcuts')
  // Rule UI: actual add, edit, filter, context duplicate and confirmation delete.
  await menu('Tools', 'Map Remote...'); await clickText('+ Add Rule')
  await setValue('[aria-label="Map Remote name"]', 'P1 mapping')
  await setValue('[aria-label="Map Remote matching rule"]', 'http://api.test/*')
  await setValue('[aria-label="Target host"]', `http://127.0.0.1:${originPort}/final?q=1`)
  await until(`document.querySelector('[aria-label="Target path"]').value==="/final"`, 'URL splits into remote fields')
  await js('document.querySelector(".rw-row").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:300,clientY:280}))'); await delay(30)
  await clickContext('Duplicate'); assert.equal(await js('document.querySelectorAll(".rw-row").length'), 2)
  await setValue('[aria-label="Filter rules"]', 'absent'); assert.equal(await js('document.querySelectorAll(".rw-row[hidden]").length'), 2)
  await setValue('[aria-label="Filter rules"]', 'P1 mapping')
  await screenshot('map-remote')
  await js('document.querySelector(".rw-row").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:300,clientY:280}))'); await delay(20); await clickContext('Delete')
  await until(`!!document.querySelector('.modal-panel[aria-label="Delete selected rules?"]')`, 'delete confirmation')
  await clickText('Cancel'); assert.equal(await js('document.querySelectorAll(".rw-row").length'), 2)
  results.menus.push('rule context duplicate/filter/delete confirmation'); await closeDialogs()
  for (const [label, expected] of [['Map Local...', 'Edit Response...'], ['Network Conditions', 'Custom Profile...'], ['Reverse Proxy...', 'Preserve Host'], ['Block List...', 'Block Action']]) {
    await menu('Tools', label); await clickText('+ Add Rule'); assert((await js('document.querySelector(".modal-panel").textContent')).includes(expected), label); await screenshot(label.replace(/\W/g, '').toLowerCase()); await closeDialogs()
  }
  await menu('Tools', 'SSL Proxying List...'); assert((await js('document.querySelector(".modal-panel").textContent')).includes('Add App'))
  await clickText('Bypass Proxy Setting...'); await until('document.querySelectorAll(".modal-panel").length===2', 'bypass dialog'); await closeDialogs()
  await menu('Tools', 'Customize Columns...'); await until('!!document.querySelector(".cc-row")', 'custom header columns')
  await js('document.querySelector(".cc-row").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:400,clientY:300}))'); await delay(30); await clickContext('Add Column...')
  await setValue('[aria-label="Header column name"]', 'X-P1-Fixture'); await clickText('Add Column'); await delay(550)
  assert((await js('window.proxy.stateLoad()')).settings.customHeaderColumns.request.some(column => column.key === 'X-P1-Fixture'))
  await clickText('Done'); results.settings.push('custom header column context add persists without window.prompt')
  await menu('Certificate', 'Add Custom Certificates...'); await clickText('Client', '.cert-tab'); await clickText('Import P12...')
  await until(`!!document.querySelector('[aria-label="Client certificate host"]')`, 'client certificate importer'); await screenshot('client-certificate-import'); await closeDialogs()
  await menu('OpenProxyman', 'Settings...'); await until('!!document.querySelector(".settings-window")', 'settings'); await settingsTab('Appearance', 'App'); await inputValue('Editor font size', '17')
  await screenshot('appearance'); assert.equal((await js('window.proxy.stateLoad()')).settings.editorDefaults.fontSize, 17); await closeDialogs()
  await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"I",code:"KeyI",ctrlKey:true,shiftKey:true,bubbles:true}))')
  await until('!!document.querySelector(".modal-panel[aria-label=Scripting]")', 'scripting')
  const scriptText = await js('document.querySelector(".modal-panel[aria-label=Scripting]").textContent')
  for (const text of ['Folder', 'Enable Scripting', 'Mock API']) assert(scriptText.includes(text), text)
  await clickText('New Folder'); await setValue('[aria-label="Folder name"]', 'P1 Folder'); await clickText('Save')
  await clickText('+ New Script'); await setValue('.scripting-name-input', 'P1 saved script')
  await js(`[...document.querySelectorAll('.scripting-run-options label')].find(label => label.textContent==='Request').querySelector('input').click()`)
  await js(`document.querySelector('button[title="Save and activate (Ctrl+S)"]').click()`); await delay(550)
  const savedRules = (await js('window.proxy.stateLoad()')).rules
  assert(savedRules.scriptFolders.some(folder => folder.name === 'P1 Folder')); assert.equal(savedRules.scripts[0].runOnRequest, false)
  await screenshot('scripting'); await closeDialogs()
  await menu('Tools', 'Compose Request...'); await setValue('.compose-url', `http://127.0.0.1:${originPort}/redirect`); await clickText('Send (Ctrl ⏎)')
  await until('document.querySelector(".compose-status")?.textContent.includes("200")', 'compose redirect')
  await clickText('Header', '.compose-right button'); assert((await js('document.querySelector(".compose-right").textContent')).includes('Content-Type'))
  await clickText('Raw', '.compose-right button'); assert((await js('document.querySelector(".compose-right").textContent')).includes('HTTP/'))
  await clickText('History ▾'); await js(`document.querySelector('.ctx-menu .ctx-item.mono').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:500,clientY:300}))`); await delay(40)
  await clickContext('Delete History Item'); await js(`document.querySelector('.repeat-modal-overlay')?.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`)
  await screenshot('compose'); await setValue('.compose-url', `http://127.0.0.1:${originPort}/slow`); await clickText('Send (Ctrl ⏎)'); await clickText('Stop')
  await until('document.querySelector(".compose-error")?.textContent.includes("Request stopped")', 'compose stop'); await closeDialogs()
  results.network.push('Compose follows redirects and stops the origin request')
  // Chromium PAC evaluation -> engine HTTP routing, with explicit DIRECT rule.
  let proxied = 0
  const upstreamProxy = http.createServer((req, res) => { proxied++; res.end('via-pac') }), proxyPort = await listen(upstreamProxy)
  const pac = http.createServer((_req, res) => { res.setHeader('Content-Type', 'application/x-ns-proxy-autoconfig'); res.end(`function FindProxyForURL(url, host) { return host === 'pac.example' ? 'PROXY 127.0.0.1:${proxyPort}' : 'DIRECT'; }`) }), pacPort = await listen(pac)
  await js(`(async()=>{const state=await window.proxy.stateLoad();await window.proxy.engineSetRules({...state.rules,externalProxy:{enabled:true,pacUrl:'http://127.0.0.1:${pacPort}/proxy.pac',host:'',port:0,protocol:'http'}})})()`)
  const viaPac = await js(`window.proxy.engineCompose({method:'GET',url:'http://pac.example/test?q=1',headers:[]})`)
  assert.equal(viaPac.response?.status, 200, JSON.stringify(viaPac)); assert.equal(Buffer.from(viaPac.response.body, 'base64').toString(), 'via-pac'); assert.equal(proxied, 1)
  const direct = await js(`window.proxy.engineCompose({method:'GET',url:'http://127.0.0.1:${originPort}/direct',headers:[]})`); assert.equal(direct.response?.status, 200); assert.equal(proxied, 1)
  results.network.push('PAC native evaluator routes PROXY and DIRECT')
  assert.deepEqual(results.errors, [])
  fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(results, null, 2))
  for (const server of [origin, upstreamProxy, pac]) { server.closeAllConnections(); server.close() }
  app.quit()
}).catch(error => { results.failure = error.stack || String(error); fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(results, null, 2)); app.exit(1) })
setTimeout(() => { fs.writeFileSync(path.join(directory, 'timeout.txt'), 'P1 fixture exceeded 120 seconds'); app.exit(2) }, 120000).unref()
