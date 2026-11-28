const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const assert = require('node:assert/strict')
const directory = process.env.OPX_REVIEW_UI_DIR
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
const initial=JSON.parse(fs.readFileSync(path.join(profile,'storage/state.json'),'utf8')); initial.rules={sslProxying:[{id:'included-a',host:'included-a.test',enabled:true},{id:'included-b',host:'included-b.test',enabled:true}],sslBypassHosts:['excluded-a.test','excluded-b.test'],mapLocal:[{id:'review-local',enabled:true,url:'https://review-rule.test/*',filePath:'not-used'}]};fs.writeFileSync(path.join(profile,'storage/state.json'),JSON.stringify(initial));
require('../../out/main/index.js')

app.whenReady().then(async()=>{
 while(!(win=BrowserWindow.getAllWindows()[0]))await delay(20)
 win.webContents.setBackgroundThrottling(false);win.setSize(1520,1040)
 win.webContents.on('console-message',(_e,_level,message)=>{if(/Uncaught|TypeError|Error:/.test(message))results.errors.push(message)})
 await until('!!document.querySelector(".systembar")','boot');await delay(1000);await closeDialogs()
 await js('window.prompt=()=>{throw Error("Native prompt used")};window.proxy.engineRecording(true)')
 let hits=0,lastRequest;const origin=http.createServer((request,response)=>{const chunks=[];request.on('data',chunk=>chunks.push(chunk));request.on('end',()=>{hits++;lastRequest={method:request.method,headers:request.headers,body:Buffer.concat(chunks).toString()};response.end('review response')})}),port=await listen(origin)
 await menu('Tools','Compose Request...');await setValue('.compose-url',`http://127.0.0.1:${port}/review`)
 await js('document.querySelector(".compose-url").focus();document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",code:"Enter",ctrlKey:true,bubbles:true}))')
 await until('document.querySelector(".compose-status")?.textContent.includes("200")','response');await delay(150);assert.equal(hits,1);await closeDialogs()
 results.network.push('Ctrl+Enter sends exactly one request from the URL field')
 await clickText('Raw','.compose-tabs button'); await setValue('.compose-raw',`POST http://127.0.0.1:${port}/review HTTP/1.1\nX-Compose: raw-test\nX-Layout-Long: ${'layout-demo-'.repeat(100)}\n\nraw body 中文`)
 await js('document.querySelector(".compose-raw").focus();document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}))')
 await until('document.querySelector(".compose-status")?.textContent.includes("200") && !document.querySelector(".compose-btn.primary").disabled','raw response'); await delay(100)
 assert.equal(hits,2); assert.equal(lastRequest.method,'POST'); assert.equal(lastRequest.headers['x-compose'],'raw-test'); assert.equal(lastRequest.body,'raw body 中文')
 results.network.push('Raw editor sends edited method, headers and Unicode body with Ctrl+Enter')

 await js('document.querySelector(".workspace-tab").click()'); await delay(100)
 assert(await js('document.querySelector(".compose-url").value.endsWith("/review")'), 'Compose draft retained after returning to traffic')
 await until('document.querySelectorAll(".tt-row").length >= 2','detail traffic')
 await js(`document.querySelector('button[title="Toggle Bottom Window"]').click()`); await delay(100)
 await js('(() => {const rows=document.querySelectorAll(".tt-row");rows[rows.length-1].click()})()')
 await until('document.querySelector(".detail-method")?.textContent === "POST"','detail method')
 assert.deepEqual(await js('[...document.querySelectorAll(".detail-side-title")].map(el=>el.textContent)'),['Request','Response'])
 await clickText('Header','.detail-side:first-child .mini-tab'); await clickText('Header','.detail-side:last-child .mini-tab')
 for (const layout of ['vertical','horizontal']) {
   await menu('OpenProxyman','Settings...'); await until('!!document.querySelector(".settings-window")','layout settings')
   await js(`document.querySelector('input[name="settings-content-layout"][value="${layout}"]').click()`); await closeDialogs()
   await until(`document.querySelector('.detail-root')?.dataset.contentLayout === '${layout}'`,'layout applied')
   const boxes = await js('[...document.querySelectorAll(".detail-side")].map(el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})');
   (results.detailLayouts ??= {})[layout] = boxes;
   if (layout === 'vertical') { assert.equal(boxes[0].x,boxes[1].x); assert(boxes[1].y + 1 >= boxes[0].y + boxes[0].height, JSON.stringify(boxes)) }
   else { assert.equal(boxes[0].y,boxes[1].y); assert(boxes[1].x + 1 >= boxes[0].x + boxes[0].width, JSON.stringify(boxes)) }
   assert(!(await js('document.querySelector(".detail-pane").classList.contains("right")')), 'content layout must not move the bottom dock')
   await screenshot('detail-'+layout)
 }
 const responseHeaderCount = await js('document.querySelectorAll(".detail-side:last-child .ht-row").length')
 assert(responseHeaderCount > 0)
 await js(`document.querySelector('[aria-label="Filter request headers"]').click()`); await setValue('.detail-side:first-child .ht-filter','X-Compose')
 assert.equal(await js('document.querySelectorAll(".detail-side:first-child .ht-row").length'),1)
 assert.equal(await js('document.querySelectorAll(".detail-side:last-child .ht-row").length'),responseHeaderCount)
 await js(`document.querySelector('[aria-label="Filter request headers"]').click()`)
 assert((await js('document.querySelector(".detail-side:first-child .ht-rows").textContent')).includes('X-Layout-Long'))
 const scroll = await js('(() => {const panes=document.querySelectorAll(".detail-side .ht-rows");panes[0].scrollTop=100;return {request:panes[0].scrollTop,response:panes[1].scrollTop}})()')
 assert(scroll.request > 0); assert.equal(scroll.response,0)
 await js(`document.querySelector('[aria-label="More request views"]').click()`); await clickText('Comment','.ctx-label')
 assert(await js('!!document.querySelector(".comment-input")'))
 await clickText('Header','.detail-side:first-child .mini-tab')
 results.menus.push('Vertical stacks Request/Response; Horizontal places them side by side; dock stays below traffic; header filtering and extra views work')

 await menu('Tools','SSL Proxying List...');await clickText('Exclude','.ssl-seg button')
 const before=(await js('window.proxy.stateLoad()')).rules.sslProxying
 await js('document.querySelector(".rw-editor .rw-row").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:350}))')
 assert(await js('[...document.querySelectorAll(".ctx-label")].find(el=>el.textContent==="Duplicate").closest(".ctx-item").classList.contains("disabled")'))
 await clickText('Disable Rule','.ctx-label');await delay(80)
 const after=(await js('window.proxy.stateLoad()')).rules
 assert.deepEqual(after.sslProxying,before);assert(after.sslBypassDisabledHosts.includes('excluded-a.test'))
 await setValue('.rules-filter','excluded-b');assert.equal(await js('document.querySelectorAll(".rw-editor .rw-row:not([hidden])").length'),1)
 await setValue('.rules-filter','');await js('document.querySelectorAll(".rw-editor .rw-row")[1].dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:350}))');await clickText('Delete','.ctx-label');await clickText('Delete','.modal-panel[aria-label="Delete selected rules?"] button');await delay(80)
 const removed=(await js('window.proxy.stateLoad()')).rules;assert.deepEqual(removed.sslProxying,before);assert.deepEqual(removed.sslBypassHosts,['excluded-a.test']);await screenshot('ssl-exclude');await closeDialogs()
 results.menus.push('SSL Exclude context actions and filtering never mutate Include rules')
 await js('window.dispatchEvent(new CustomEvent("rules-open-target",{detail:"all"}))');await until('!!document.querySelector(".rw-filter")','all rules')
 assert.equal(await js('document.querySelectorAll(".rules-filter").length'),0);await setValue('.rw-filter','review-rule');assert((await js('document.querySelectorAll(".rw-row:not([hidden])").length'))>0);await closeDialogs()
 results.menus.push('All Rules has one working filter')
 await js('window.dispatchEvent(new CustomEvent("rules-open-target",{detail:"mapLocal"}))'); await until('!!document.querySelector(".maplocal-editor")','map local')
 await clickText('New Folder'); await setValue('[aria-label="Folder name"]','Alignment QA Folder'); await clickText('Create Folder')
 await until('!!document.querySelector(".maplocal-folder-row")','folder created'); await closeDialogs()
 await js('window.dispatchEvent(new CustomEvent("rules-open-target",{detail:"mapLocal"}))'); await until('document.querySelector(".maplocal-folder-row")?.textContent.includes("Alignment QA Folder")','folder persisted')
 await js(`document.querySelector('[aria-label="Remove empty folder Alignment QA Folder"]').click()`); await until('!document.querySelector(".maplocal-folder-row")','empty folder removed'); await closeDialogs()
 results.menus.push('Map Local folders persist across reopening and empty folders can be removed')

 await until('!!document.querySelector(".tt-row")','traffic')
 await js('document.querySelector(".tt-header").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:210}))');await delay(70)
 assert((await js('document.querySelector(".ctx-menu").textContent')).includes('Request Body Size'))
 await js('[...document.querySelectorAll(".ctx-label")].find(el=>el.textContent==="Request Headers").closest(".ctx-item").dispatchEvent(new MouseEvent("mouseover",{bubbles:true}))');await until('!!document.querySelector(".ctx-sub")','headers submenu');await clickText('Add Header Column...','.ctx-sub .ctx-label')
 await inputValue('Request Header Name','X-Review');await clickText('Save','.modal-panel button');await delay(80);assert((await js('window.proxy.stateLoad()')).settings.customHeaderColumns.request.some(column=>column.key==='X-Review'))
 await js('document.querySelector(".sidebar-source-section[data-source-group=domains] > button").click()');await until('!!document.querySelector("#source-group-domains .sidebar-tree-item[title]")','domain tree')
 await js('document.querySelector("#source-group-domains .sidebar-tree-item[title]").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:130,clientY:350}))');await clickText('Set Device Nickname','.ctx-label');await inputValue('Device Nickname','Review Device');await clickText('Save','.modal-panel button');await delay(80)
 results.menus.push('header add and device nickname use app inputs without native prompt')
 const cacheBefore=(await js('window.proxy.stateLoad()')).rules
 await menu('View','Show Filter');await js('document.querySelector(".traffic-table").focus();document.querySelector(".traffic-table").dispatchEvent(new KeyboardEvent("keydown",{key:"N",code:"KeyN",ctrlKey:true,bubbles:true}))');await until('document.querySelectorAll(".filter-rule-line").length===1','global filter add')
 await setValue('[aria-label="Filter key"]','requestsize');assert(!(await js('document.querySelector("[aria-label=Matching]").textContent')).includes('Contains'))
 await js('document.querySelector(".traffic-table").focus();document.querySelector(".traffic-table").dispatchEvent(new KeyboardEvent("keydown",{key:"N",code:"KeyN",ctrlKey:true,shiftKey:true,bubbles:true}))');await until('document.querySelectorAll(".filter-rule-line").length===0','global filter delete')
 const cacheAfter=(await js('window.proxy.stateLoad()')).rules;assert.equal(cacheAfter.toolToggles?.noCaching,cacheBefore.toolToggles?.noCaching);assert.deepEqual(cacheAfter.noCache,cacheBefore.noCache);results.menus.push('filter view shortcuts retain priority outside the input and numeric fields exclude string operations')
 await screenshot('filter-shortcuts')
 await menu('OpenProxyman','Settings...');await until('!!document.querySelector(".settings-window")','settings');await settingsTab('Appearance','App');await until('!!document.querySelector(".settings-window select option[value=zh]")','language setting')
 await js('(()=>{const select=document.querySelector(".settings-window select option[value=zh]").parentElement;select.value="zh";select.dispatchEvent(new Event("change",{bubbles:true}))})()');await delay(100);await closeDialogs()
 assert((await js('document.querySelector(".filter-rule-toolbar").textContent')).includes('满足全部条件'))
 await js('document.querySelector(".filter-rule-toolbar button").click()');await until('!!document.querySelector(".filter-rule-line")','Chinese filter')
 await setValue('[aria-label="过滤字段"]','requestsize');const options=await js('Array.from(document.querySelector("[aria-label=匹配方式]").options).map(o=>({value:o.value,text:o.textContent}))');assert(options.some(o=>o.value==='Greater Than'&&o.text==='大于'));await screenshot('chinese-filter')
 await js('window.dispatchEvent(new CustomEvent("rules-open-target",{detail:"mapRemote"}))');await until('!!document.querySelector(".rw-footer button")','map remote')
 await js('document.querySelector(".rw-footer button").click()');await until('Array.from(document.querySelectorAll("input")).some(el=>el.getAttribute("aria-label")==="Target port")','target fields')
 assert.equal(await js('Array.from(document.querySelectorAll("input")).find(el=>el.getAttribute("aria-label")==="Target port").type'),'number');assert((await js('document.querySelector(".rules-shell").textContent')).includes('高级设置'));await screenshot('chinese-map-remote');await closeDialogs()
 results.settings.push('Chinese tool labels and filter options translate while stored values and numeric input types stay unchanged')
 assert.deepEqual(results.errors,[]);fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(results,null,2));origin.closeAllConnections();origin.close();app.quit()
}).catch(error=>{results.failure=error.stack||String(error);fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(results,null,2));app.exit(1)})
setTimeout(()=>app.exit(2),120000).unref()
