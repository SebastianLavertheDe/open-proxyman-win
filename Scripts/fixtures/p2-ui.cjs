const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const assert = require('node:assert/strict')
const directory = process.env.OPX_P2_DIR
const profile = path.join(directory, 'profile')
fs.mkdirSync(path.join(profile, 'storage'), { recursive: true })
fs.writeFileSync(path.join(profile, 'storage/state.json'), JSON.stringify({ settings: { listenPort: 0, language: 'en', autoOverrideSystemProxy: false, autoStartRecording: false, showQuitAlert: false, updateManifestUrl: '', autoSelectLatest: true, panels: {left:true,bottom:true,right:false,sidebarWidth:235,detailHeight:270,detailWidth:390,split:false} } }))
const imported = Array.from({length:135},(_,i)=>({id:'seed-'+i,seq:i+1,state:'complete',startedAt:Date.now()+i,saved:i===0,request:{method:'GET',scheme:'http',host:'host'+i+'.test',port:80,path:'/a/b/c',httpVersion:'1.1',headers:[],bodySize:0},response:{status:200,statusMessage:'OK',httpVersion:'1.1',headers:[{name:'Content-Type',value:'text/plain'}],body:Buffer.from('sample '+i).toString('base64'),bodySize:9}}))
fs.writeFileSync(path.join(profile,'storage/autosave.json'),JSON.stringify({transactions:imported}))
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
  win.webContents.setBackgroundThrottling(false); win.setSize(1520,1040)
  win.webContents.on('console-message', (_e,_level,message) => { if(/Uncaught|TypeError|Error:/.test(message)) results.errors.push(message) })
  await until('!!document.querySelector(".systembar")','boot'); await delay(1200); await closeDialogs()
  const text = () => js('document.body.textContent')
  const titleClick = title => js(`document.querySelector('button[title=${JSON.stringify(title)}]').click()`)
  assert(await js('!!document.querySelector(".systembar-right button[title=\\\"Toggle Bottom Window\\\"]")'))
  assert(await js('!!document.querySelector(".bn-w90.bn-hl")'));
  assert(await js('!!document.querySelector(".detail-pane:not(.right)")')); assert.equal(await js('!!document.querySelector(".bn-proxy-badge")'),false)
  await js('(()=>{const group=document.querySelector(".sidebar-source-section[data-source-group=domains] > button");if(group?.getAttribute("aria-expanded")==="false")group.click()})()');await delay(80)
  assert((await js('document.querySelectorAll("#source-group-domains .sidebar-tree-item").length'))>100)
  await titleClick('Toggle Right Window'); await delay(500)
  const panel=(await js('window.proxy.stateLoad()')).settings.panels
  assert.equal(panel.right,true); assert.equal(panel.bottom,false)
  results.settings.push('restore layout, persist mutually exclusive panels, SystemBar controls, proxy badge, >100 domains')
  await js('document.querySelector(".sidebar-item").focus(); document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}))')
  assert.equal(await js('document.activeElement.classList.contains("sidebar-tree-item")'),true); await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowUp",bubbles:true}))'); assert.equal(await js('document.activeElement.classList.contains("sidebar-item")'),true)
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"filter"}))'); await delay(100)
  assert.equal(await js('document.querySelector(".statusbar-filter-input").placeholder'),'Filter (Show: Ctrl+F, Hide: ESC)')
  await setValue('.statusbar-filter-input','no-match-p2')
  await until('!!document.querySelector(".tt-empty-overlay")','empty overlay')
  await until('!!document.querySelector(".selection-notice")','hidden notice')
  await js('document.querySelector("button[title=\\\"Save current filter\\\"]").click()'); await inputValue('Enter Filter Name','P2 Filter'); await clickText('Save','.modal-panel button')
  await until('!!document.querySelector(".saved-filter-buttons button")','saved filter')
  await js('document.querySelector(".saved-filter-buttons button").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:160}))'); await clickText('Rename...','.ctx-label'); await inputValue('Rename to','P2 Renamed'); await clickText('Rename','.modal-panel button')
  await until('document.querySelector(".saved-filter-buttons").textContent.includes("P2 Renamed")','rename')
  await screenshot('filter-empty')
  await js('document.querySelector(".statusbar-filter-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",code:"Escape",bubbles:true}))'); assert.equal(await js('!!document.querySelector(".filter-row")'),false)
  await js('window.dispatchEvent(new CustomEvent("reset-traffic-filters"))'); await delay(80)
  // A split view has two independent tables and filtering does not affect the left pane.
  await titleClick('Show Split View'); await until('document.querySelectorAll(".traffic-table").length===2','split')
  await setValue('[aria-label="Right pane filter"]','host1.test'); await delay(100)
  assert.equal(await js('document.querySelectorAll("[data-traffic-pane=right] .tt-row").length'),1)
  assert((await js('document.querySelectorAll("[data-traffic-pane=left] .tt-row").length'))>1)
  await screenshot('split-view'); await clickText('Close Split View')
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"breakpoints"}))'); await until('!!document.querySelector("section[aria-label=Breakpoints]")','breakpoint tab')
  await until('document.querySelectorAll(".modal-panel").length===0','dialog closed'); await js('document.querySelectorAll(".workspace-tab")[0].click()')
  results.menus.push('filter save rename Esc; split independent filter; breakpoint workspace tab; sidebar keyboard')
  await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"N",code:"KeyN",ctrlKey:true,shiftKey:true,bubbles:true}))'); await delay(100)
  assert.equal((await js('window.proxy.stateLoad()')).rules.toolToggles.noCaching,true)
  await menu('Tools','No caching'); assert.equal((await js('window.proxy.stateLoad()')).rules.toolToggles.noCaching,false)
  results.menus.push('No Caching shortcut and menu toggle the actual tool state')
  await menu('OpenProxyman','Settings...'); await until('!!document.querySelector(".settings-window")','settings'); await settingsTab('Menu','App'); assert((await text()).includes('Copy as cURL')); await settingsTab('Privacy'); assert((await text()).includes('Share Analytics')); await clickText('Privacy Policy'); assert((await text()).includes('off by default')); await js('document.querySelector(".modal-header-close").click()')
  const settingsCategories = await js(`[...document.querySelectorAll('.settings-tab')].map(tab=>tab.textContent)`)
  assert(!settingsCategories.includes('GitHub') && !settingsCategories.includes('Workspace') && !settingsCategories.includes('Products'),'removed pages stay out of Settings navigation')
  await setValue('[aria-label="Search settings"]','Workspace Server'); assert((await text()).includes('No Results'),'removed Workspace page stays out of settings search')
  await setValue('[aria-label="Search settings"]','Update Manifest'); assert((await text()).includes('Update Manifest URL'),'update address remains available under Advanced')
  await setValue('[aria-label="Search settings"]',''); await screenshot('integrations'); await closeDialogs()
  // Update badge only responds to a newer manifest, reporting obeys opt-in flags.
  let reports=0
  const services=http.createServer(async(req,res)=>{if(req.url==='/reports'){reports++;for await(const chunk of req){}res.end('{}')}else{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({version:'99.0.0',url:'https://example.com/download'}))}}), servicesPort=await listen(services)
  await js(`(async()=>{const {settings}=await window.proxy.stateLoad();await window.proxy.engineSetSettings({...settings,updateManifestUrl:'http://127.0.0.1:${servicesPort}/version',telemetryEndpoint:'http://127.0.0.1:${servicesPort}/reports',analyticsEnabled:false,crashReportsEnabled:false})})()`)
  assert.equal((await js('window.proxy.checkUpdates()')).status,'available')
  assert.equal((await js('window.proxy.reportDiagnostic("analytics")')).sent,false);assert.equal(reports,0)
  await js(`(async()=>{const {settings}=await window.proxy.stateLoad();await window.proxy.engineSetSettings({...settings,analyticsEnabled:true})})()`)
  assert.equal((await js('window.proxy.reportDiagnostic("analytics")')).sent,true);assert.equal(reports,1)
  results.network.push('real version manifest; no reporting without consent; opted-in report reaches local endpoint')
  // Compose Multipart and WebSocket are both reachable and preserve actual bytes.
  const bodies=[]
  const origin=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);bodies.push({body:Buffer.concat(chunks).toString(),contentType:req.headers['content-type']});res.end('ok')}), originPort=await listen(origin)
  origin.on('upgrade',(req,socket) => {
    const accept=require('node:crypto').createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n')
    let pending=Buffer.alloc(0)
    socket.on('data',chunk => {pending=Buffer.concat([pending,chunk]);while(pending.length>=6){const length=pending[1]&127;if(length>=126 || pending.length<6+length)return;const data=Buffer.from(pending.subarray(6,6+length));for(let i=0;i<data.length;i++)data[i]^=pending[2+i%4];const opcode=pending[0]&15;pending=pending.subarray(6+length);const frame=Buffer.concat([Buffer.from([128|(opcode===9?10:opcode),data.length]),data]);if(opcode===8){socket.end(frame);return}socket.write(frame)}})
  })

  await menu('Tools','Compose Request...'); await setValue('.compose-url',`http://127.0.0.1:${originPort}/upload`); await clickText('Body','.compose-tabs button'); await setValue('[aria-label="Request body mode"]','multipart'); await clickText('+ Add New...'); await inputValue('Multipart name','field'); await setValue('[aria-label="Multipart value"]','中文-value'); await clickText('Done','.modal-panel button'); await clickText('Send (Ctrl ⏎)')
  await until('document.querySelector(".compose-status")?.textContent.includes("200")','multipart response'); assert.match(bodies[0].contentType,/multipart\/form-data; boundary=/); assert(bodies[0].body.includes('中文-value'))
  await clickText('Template ▾'); await clickText('WebSocket','.ctx-item'); await until('!!document.querySelector(".ws-compose")','ws compose'); await clickText('Connect','.ws-compose button'); await until('document.querySelector(".ws-compose [role=status]").textContent==="Connected"','WebSocket connected'); await setValue('[aria-label="WebSocket message"]','p2-ws-echo'); await clickText('Send (Ctrl ↵)','.ws-compose button'); await until('document.querySelector(".ws-compose-messages").textContent.includes("received") && document.querySelector(".ws-compose-messages").textContent.includes("p2-ws-echo")','WebSocket echo'); await clickText('Send Ping','.ws-compose button'); await js('[...document.querySelectorAll(".ws-compose label")].find(label=>label.textContent.includes("Hide Ping-Pong")).querySelector("input").click()'); await until('document.querySelector(".ws-compose-messages").textContent.includes("Pong")','WebSocket pong'); await screenshot('websocket-compose'); await clickText('Close Connection','.ws-compose button'); await closeDialogs()
  results.network.push('Compose Multipart sends Unicode MIME fields; WebSocket UI connects, sends, receives and pings the real server')
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"scripting"}))'); await until('!!document.querySelector(".scripting-bottombar")','scripting'); await clickText('More','.scripting-bottombar button'); assert((await text()).includes('Reset Shared State')); await clickText('Show Console Log Panel','.ctx-label'); assert((await js('document.querySelector(".scripting-log-filter").textContent')).includes('System Logs'))
  await clickText('Templates','.scripting-bottombar button'); await setValue('.tpl-modal input','no-template-p2'); assert((await text()).includes('No Results for')); await screenshot('scripting-templates'); await js('document.querySelector(".repeat-modal-overlay").dispatchEvent(new MouseEvent("mousedown",{bubbles:true}))'); await closeDialogs()
  await js('window.proxy.resetScriptState()'); results.network.push('Scripting More/system logs/template no-results; reset shared state worker RPC')
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"advanceProxySettings"}))'); await until('!!document.querySelector("[aria-label=\\\"HTTP Proxy Mode\\\"]")','advanced proxy'); assert((await text()).includes('Restore Default')); await setValue('[aria-label="HTTP proxy port"]','9190'); await screenshot('advanced-proxy'); await clickText('Done','.modal-panel button'); await until('document.querySelectorAll(".modal-panel").length===0','dialog closed')
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"socksProxySettings"}))'); await until('!!document.querySelector(".modal-panel")','socks'); assert((await text()).includes('Auto select available port')); await closeDialogs()
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"certGuideAndroidEmulator"}))'); await until('!![...document.querySelectorAll("button")].find(b=>b.textContent==="Discover Devices")','android setup'); await screenshot('android-setup'); await closeDialogs()
  await js('window.dispatchEvent(new CustomEvent("palette-command",{detail:"sslProxyingList"}))'); await until('!![...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Exclude")','SSL'); await clickText('Exclude'); assert.equal(await js('!!document.querySelector(".ssl-exclude textarea")'),false); await closeDialogs()
  results.settings.push('advanced proxy fields/Done, SOCKS auto port, Android ADB setup, SSL exclude table')
  assert.deepEqual(results.errors,[])
  fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(results,null,2))
  for(const server of [services,origin]) {server.closeAllConnections();server.close()}
  app.quit()
}).catch(error => {results.failure=error.stack||String(error);fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(results,null,2));app.exit(1)})
setTimeout(()=>{fs.writeFileSync(path.join(directory,'timeout.txt'),'P2 fixture exceeded 150 seconds');app.exit(2)},150000).unref()
