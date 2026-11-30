// Exercises the actual context-isolated app with a disposable profile.
const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')

const directory = process.env.OPX_STATE_LIFECYCLE_DIR
const root = path.resolve(__dirname, '../..')
app.setPath('userData', directory)
app.commandLine.appendSwitch('disable-background-networking')
fs.mkdirSync(path.join(directory, 'storage'), { recursive: true })
fs.writeFileSync(path.join(directory, 'storage/state.json'), JSON.stringify({ settings: {
  listenPort: 0, autoOverrideSystemProxy: false, autoStartRecording: true,
  showQuitAlert: false, updateManifestUrl: '', language: 'en', columns: ['id', 'url']
} }))
dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
app.on('browser-window-created', (_, win) => win.on('show', () => win.hide()))
// Drawing the shell does not mean this window's async listener startup has
// finished. Observe the real handler so closing a freshly opened view cannot
// leave its startup request racing the fixture's final app.quit().
const windowStarts = new Map()
const registerHandler = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => registerHandler(channel, channel === 'engine:start'
  ? async (event, ...args) => {
      const result = await listener(event, ...args)
      windowStarts.set(event.sender.id, result)
      return result
    }
  : listener)
require(path.join(root, 'out/main/index.js'))

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const evaluate = (win, code) => win.webContents.executeJavaScript(code)
async function until(win, code) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (await evaluate(win, code)) return
    await delay(25)
  }
  throw new Error('Timed out: ' + code)
}
async function waitForWindowStart(win) {
  const deadline = Date.now() + 10_000
  while (!windowStarts.has(win.webContents.id)) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for window engine startup')
    await delay(25)
  }
  assert.equal(windowStarts.get(win.webContents.id)?.ok, true, 'window listener startup succeeds')
}
async function extraWindow() {
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.join(root, 'out/preload/index.js'), contextIsolation: true,
    nodeIntegration: false, sandbox: false, backgroundThrottling: false
  } })
  await win.loadFile(path.join(root, 'out/renderer/index.html'))
  await until(win, '!!document.querySelector(".systembar")')
  await waitForWindowStart(win)
  // Clear this view only: the other window still owns the captured row.
  win.webContents.send('engine:reset')
  await until(win, 'document.querySelectorAll(".tt-row").length === 0')
  return win
}
async function mcpCreateRule() {
  let handshake
  for (let i = 0; i < 80 && !handshake; i++) {
    try { handshake = JSON.parse(fs.readFileSync(path.join(directory, 'mcp-handshake.json'), 'utf8')) }
    catch { await delay(25) }
  }
  assert(handshake, 'MCP handshake was created')
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'create_rule', arguments: { type: 'block_list', rule: { url: 'https://external.fixture.invalid/*' } }
  } })
  await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: handshake.port, path: '/mcp', method: 'POST', headers: {
      authorization: 'Bearer ' + handshake.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body)
    } }, response => { response.resume(); response.on('end', resolve) })
    request.on('error', reject)
    request.end(body)
  })
}

app.whenReady().then(async () => {
  let win
  while (!(win = BrowserWindow.getAllWindows()[0])) await delay(20)
  win.webContents.setBackgroundThrottling(false)
  await until(win, '!!document.querySelector(".systembar")')
  await waitForWindowStart(win)
  const headings = await evaluate(win, '[...document.querySelectorAll(".tt-hcell")].map(x => x.textContent.trim())')
  assert.deepEqual(headings, ['ID', 'URL'], 'modern ID columns must not restore the hidden status icon')

  const origin = http.createServer((_req, res) => res.end('synthetic-autosave-fixture'))
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  const response = await evaluate(win, `window.proxy.engineCompose({method:'GET',url:'http://127.0.0.1:${origin.address().port}/snapshot',headers:[]})`)
  await until(win, 'document.querySelectorAll(".tt-row").length > 0')
  origin.closeAllConnections()
  await new Promise(resolve => origin.close(resolve))

  await mcpCreateRule()
  await evaluate(win, 'window.dispatchEvent(new CustomEvent("open-rule-tool", {detail:"block-list"}))')
  await until(win, '!!document.querySelector(".rw-footer .rw-btn")')
  await until(win, '[...document.querySelectorAll(".rw-rows input[type=text]")].some(x => x.value === "https://external.fixture.invalid/*")')
  await evaluate(win, 'document.querySelector(".rw-footer .rw-btn").click()')
  await until(win, 'window.proxy.stateLoad().then(s => s.rules.blockAllow.length === 2)')
  const rules = await evaluate(win, 'window.proxy.stateLoad().then(s => s.rules.blockAllow.map(r => r.url))')
  assert(rules.includes('https://external.fixture.invalid/*'), 'UI edits preserve remotely created rules')

  const second = await extraWindow()
  await evaluate(second, 'window.proxy.windowClose()')
  while (!second.isDestroyed()) await delay(20)
  assert(!win.isDestroyed(), 'window controls close the sending window')
  await extraWindow()
  fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify({ transactionId: response.id, assertions: 4 }))
  // A second quit during the save must not bypass the outstanding handshake.
  app.quit()
  app.quit()
}).catch(error => {
  fs.writeFileSync(path.join(directory, 'error.txt'), String(error.stack || error))
  app.exit(1)
})
