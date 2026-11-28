const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const directory = process.env.OPX_PERF_DIR
app.setPath('userData', path.join(directory, 'profile'))
app.commandLine.appendSwitch('disable-background-networking')
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, skipTaskbar: true, width: 1280, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  win.webContents.on('console-message', (_event, _level, message) => {
    if (/Uncaught|Error:|TypeError/.test(message)) fs.appendFileSync(path.join(directory, 'console-errors.txt'), message + '\n')
  })
  await win.loadFile(path.join(directory, 'fixture.html'))
  const result = await win.webContents.executeJavaScript('window.runRendererChecks()')
  fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(result, null, 2))
  win.destroy()
  app.quit()
}).catch((error) => {
  fs.writeFileSync(path.join(directory, 'error.txt'), String(error.stack || error))
  app.exit(1)
})
setTimeout(() => app.exit(2), 60000).unref()
