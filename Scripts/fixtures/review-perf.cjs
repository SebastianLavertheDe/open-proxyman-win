const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const assert = require('node:assert/strict')
const directory = process.env.OPX_REVIEW_DIR
const profile = path.join(directory, 'profile')
fs.mkdirSync(path.join(profile, 'storage'), { recursive: true })
fs.writeFileSync(path.join(profile, 'storage/state.json'), JSON.stringify({ settings: { listenPort: 0, language: 'en', autoOverrideSystemProxy: false, autoStartRecording: false, panels:{left:true,bottom:false,right:false,sidebarWidth:240,detailHeight:260,detailWidth:400,split:false}, showQuitAlert: false, updateManifestUrl: '' } }))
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
    await js('document.querySelectorAll(".modal-header-close")[document.querySelectorAll(".modal-header-close").length-1]?.click()')
    await delay(250)
  }
}
async function settingsTab(label, section) {
  if (section) { await js(`([...document.querySelectorAll('.settings-section-btn')].find(b=>b.textContent===${JSON.stringify(section)})).click()`); await delay(30) }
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

const calls=[];const handle=ipcMain.handle.bind(ipcMain)
// Registering the application above is asynchronous; handlers are installed at ready.
ipcMain.handle=(channel,handler)=>handle(channel,(event,...args)=>{if(['engine:getDetail','engine:getDetailUpdate','engine:setSettings'].includes(channel))calls.push({channel,id:typeof args[0]==='string'?args[0]:undefined});return handler(event,...args)})
app.whenReady().then(async()=>{
 while(!(win=BrowserWindow.getAllWindows()[0]))await delay(20)
 win.webContents.setBackgroundThrottling(false);win.setSize(1520,1040)
 await until('!!document.querySelector(".systembar")','boot');await delay(1000);await closeDialogs()
 const origin=http.createServer((_req,res)=>res.end('synthetic'));const port=await listen(origin)
 await js('window.proxy.engineRecording(true)')
 const transaction=await js(`window.proxy.engineCompose({method:'GET',url:'http://127.0.0.1:${port}/live-review',headers:[]})`)
 await js(`document.querySelector(${JSON.stringify('button[title="Show Split View"]')}).click()`)
 await until('!!document.querySelector("[data-traffic-pane=right]")','split')
 await setValue('[aria-label="Right pane filter"]','live-review');await until('document.querySelectorAll("[data-traffic-pane=right] .tt-row").length===1','row')
 await js('document.querySelector("[data-traffic-pane=right] .tt-row").click()');await delay(100)
 const samples=[]
 for(let iteration=0;iteration<3;iteration++) {
   const before=calls.length
   for(let batch=0;batch<20;batch++){const row={...transaction,id:'synthetic-'+batch,seq:100+batch,request:{...transaction.request,path:'/other/'+batch}};win.webContents.send('engine:rows',[row]);await delay(60)}
   samples.push(calls.slice(before).filter(call=>call.id===transaction.id).length)
 }
 const drags=[]
 for(let iteration=0;iteration<3;iteration++) {
   const before=calls.length
   await js('document.querySelector(".sidebar-resizer").dispatchEvent(new MouseEvent("mousedown",{bubbles:true,clientX:240}))')
   for(let step=0;step<20;step++){await js(`window.dispatchEvent(new MouseEvent('mousemove',{clientX:${240+step+iteration},bubbles:true}))`);await delay(20)}
   await js('window.dispatchEvent(new MouseEvent("mouseup",{bubbles:true}))');await delay(500)
   drags.push(calls.slice(before).filter(call=>call.channel==='engine:setSettings').length)
 }
 fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify({mode:process.env.OPX_REVIEW_MODE,iterations:3,batches:20,detailReads:samples,settingsWrites:drags},null,2))
 origin.closeAllConnections();origin.close();app.quit()
}).catch(error=>{fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify({failure:String(error.stack)},null,2));app.exit(1)})
setTimeout(()=>app.exit(2),60000).unref()
