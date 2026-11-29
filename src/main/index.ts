// OpenProxyman main process entry.
import type { AppSettings, CertificateInfo, EngineResultPayloads, Rules, Transaction } from '@shared/protocol'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, screen, shell, Tray } from 'electron'
import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { importClientIdentity } from './client-identity'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { runBackgroundTask, stopBackgroundTasks } from './background-tasks'
import { certificateOps } from './certificate'
import { createCliHandlers } from './cli-handlers'
import { CliServer } from './cli-server'
import { CustomCertStore, type ImportSource } from './custom-certs'
import { EngineHost } from './engine-host'
import { startEngineWithLifecycle, wireEngineExitRestore } from './engine-lifecycle'
import { StateStore, stripRetiredAccountSettings } from './state-store'
import { SystemProxyManager } from './system-proxy'
import { registerP2Ipc } from './p2-ipc'
import { resolvePac } from './pac-resolver'
import { outboundRequest } from './outbound-request'
import { createDefaultRules } from '../shared/defaultRules'
import { automationSettings, parseAutomationOptions } from './automation-options'
import { launchConfiguredElectron, launchConfiguredTerminal, terminalConfiguration } from './automation-setup'
import { McpServer } from './mcp-server'
import { createMcpDispatcher } from './mcp-tools'

const automationOptions = parseAutomationOptions(process.argv)
if (automationOptions.userData) app.setPath('userData', automationOptions.userData)
let headlessActive = automationOptions.headless

let mainWindow: BrowserWindow | null = null
let engine: EngineHost
let cliServer: CliServer | null = null
let mcpServer: McpServer | null = null
let mcpTransition: Promise<void> = Promise.resolve()
const pendingBreakpoints = new Map<string, import('../shared/protocol').PendingBreakpoint>()
let ownerMonitor: NodeJS.Timeout | undefined
let applicationQuitting = false
let tray: Tray | null = null
const systemProxy = new SystemProxyManager()
const stateStore = new StateStore(app.getPath('userData'))
const storageDir = path.join(app.getPath('userData'), 'storage')
fs.mkdirSync(storageDir, { recursive: true })
const customCertStore = new CustomCertStore(app.getPath('userData'))
let currentRules: Rules | null = createDefaultRules(stateStore.load().rules)
let currentSettings: AppSettings | null = automationSettings(stateStore.load().settings)
if (headlessActive && currentSettings) currentSettings.mcpEnabled = true
let caThumbprint = ''
let resetP2State: (() => void) | undefined
let quitConfirmed = false
let confirmingQuit = false

async function requestQuit(): Promise<void> {
  if (confirmingQuit) return
  if (!headlessActive && currentSettings?.showQuitAlert && !quitConfirmed) {
    confirmingQuit = true
    const zh = currentSettings.language === 'zh'
    const result = await dialog.showMessageBox(mainWindow!, { type: 'question', buttons: zh ? ['退出', '取消'] : ['Quit', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'OpenProxyman', message: zh ? '退出 Proxyman？' : 'Quit Proxyman?', detail: zh ? '退出将停止捕获，并恢复系统代理设置。' : 'Your recording Request/Response data will be lost. System proxy settings will be restored.', checkboxLabel: zh ? '不再询问' : "Don’t ask again", checkboxChecked: false })
    confirmingQuit = false
    if (result.response !== 0) return
    if (result.checkboxChecked && currentSettings) { currentSettings = { ...currentSettings, showQuitAlert: false }; stateStore.update({ settings: currentSettings }); stateStore.flush() }
  }
  quitConfirmed = true
  app.quit()
}

async function loadAutosave(): Promise<{ transactions?: Transaction[] } | null> {
  try {
    const parsed = await runBackgroundTask('readJson', { filePath: path.join(storageDir, 'autosave.json') }) as { transactions?: Transaction[] }
    if (parsed && Array.isArray(parsed.transactions) && parsed.transactions.length > 0) return parsed
  } catch {
    /* no autosave yet */
  }
  return null
}

const gotSingleInstance = app.requestSingleInstanceLock()
if (!gotSingleInstance) {
  app.quit()
}

function dataDir(): string {
  const dir = path.join(app.getPath('userData'), 'data')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function forwardToRenderer(channel: string, ...args: unknown[]): void {
  if (channel === 'engine:breakpoint') { const pending = args[0] as import('../shared/protocol').PendingBreakpoint; pendingBreakpoints.set(pending.id, pending) }
  if (channel === 'engine:reset' || channel === 'engine-exit') pendingBreakpoints.clear()
  if (channel === 'engine:removed') for (const [id, pending] of pendingBreakpoints) if ((args[0] as string[]).includes(pending.transactionId)) pendingBreakpoints.delete(id)
  if (channel === 'engine:pacRequest') {
    const msg = args[0] as { id: number; pacUrl: string; url: string }
    void resolvePac(msg.pacUrl, msg.url).then(result => engine.send({ type: 'pacResolved', id: msg.id, result }), error => engine.send({ type: 'pacResolved', id: msg.id, error: String(error) }))
    return
  }
  // all live windows receive events (File -> New Window keeps them in sync)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args)
  }
}

async function applyRulesToEngine(rules: Rules): Promise<void> {
  const prevBypass = currentRules?.bypassHosts
  currentRules = rules
  engine.send({ type: 'rules', rules })
  stateStore.update({ rules })
  forwardToRenderer('state:rules', rules)
  // Bypass Proxy List changes apply live to the system proxy exclusion list
  if (systemProxy.isOverridden && JSON.stringify(prevBypass ?? []) !== JSON.stringify(rules.bypassHosts ?? [])) {
    await systemProxy.updateBypassList(rules.bypassHosts ?? [])
  }
}

async function applySettings(settings: AppSettings): Promise<void> {
  settings = stripRetiredAccountSettings(settings)
  const prevLang = currentSettings?.language
  currentSettings = settings
  engine.send({ type: 'settings', settings })
  stateStore.update({ settings })
  forwardToRenderer('state:settings', settings)
  for (const win of BrowserWindow.getAllWindows()) win.setAlwaysOnTop(settings.stayOnTop === true)
  // Defer transport shutdown until a settings-changing MCP call can return.
  setTimeout(() => { void syncMcp().catch(error => console.error('[mcp]', error)) }, 100)
  // language change is handled in the renderer (MenuBar i18n is reactive)
}

function buildCertificateInfo(): CertificateInfo {
  const pem = engine.caPem
  const certificate = new X509Certificate(pem)
  const { pemPath, thumbprintSha1 } = certificateOps.persistCa(pem, dataDir())
  caThumbprint = thumbprintSha1
  return {
    validNameEncoding: !/\uFFFD/.test(certificate.subject) && certificate.subject.trim().length > 0,
    subject: certificate.subject,
    issuer: certificate.issuer,
    serial: certificate.serialNumber,
    validFrom: Date.parse(certificate.validFrom),
    validTo: Date.parse(certificate.validTo),
    fingerprintSha256: certificate.fingerprint256,
    installed: false,
    trusted: false,
    pemPath
  }
}

function createWindow(): void {
  headlessActive = false
  // window size/position persisted to storage/window-state.json (upstream:
  // default = workArea -100/-50, min 800x600, size persisted on resize)
  const stateFile = path.join(storageDir, 'window-state.json')
  let saved: { width?: number; height?: number; x?: number; y?: number; maximized?: boolean } = {}
  try {
    saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as typeof saved
  } catch {
    /* first run */
  }
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const win = new BrowserWindow({
    width: saved.width ?? workArea.width - 100,
    height: saved.height ?? workArea.height - 50,
    x: saved.x,
    y: saved.y,
    minWidth: 800,
    minHeight: 600,
    show: false,
    alwaysOnTop: currentSettings?.stayOnTop ?? stateStore.load().settings?.stayOnTop ?? false,
    frame: false, // frameless window; renderer draws the h-7 title bar
    autoHideMenuBar: true,
    title: 'OpenProxyman',
    backgroundColor: darkWindowBg(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })
  mainWindow = win
  const windowOwner = win.webContents.id
  if (saved.maximized) win.maximize()
  win.once('ready-to-show', () => win.show())
  win.on('focus', () => { mainWindow = win })

  const devServerUrl = process.env.ELECTRON_RENDERER_URL || (process.env.OPENPROXYMAN_DEV ? process.env['VITE_DEV_SERVER_URL'] : undefined)
  if (devServerUrl) {
    // forward renderer console to the terminal (debug aid)
    win.webContents.on('console-message' as never, (...args: unknown[]) => {
      const first = args[0] as { message?: string } | number
      const msg = typeof first === 'object' && first !== null ? first.message : args[2]
      console.log('[renderer]', msg)
    })
    void win.loadURL(devServerUrl)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // persist size/position (debounced) + notify renderer about maximize state
  let saveTimer: NodeJS.Timeout | null = null
  const persistWindow = (): void => {
    if (win.isDestroyed()) return
    const bounds = win.getBounds()
    try {
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ ...bounds, maximized: win.isMaximized() }, null, 2),
        'utf8'
      )
    } catch {
      /* best-effort */
    }
  }
  const persistDebounced = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(persistWindow, 400)
  }
  let closingWindow = false
  let windowSavedForClose = false
  win.on('resize', persistDebounced)
  win.on('move', persistDebounced)
  win.on('close', (event) => {
    if (!finalizingQuit && !windowSavedForClose) {
      event.preventDefault()
      if (restoringQuit || closingWindow) return
      if (BrowserWindow.getAllWindows().length === 1) { void requestQuit(); return }
      closingWindow = true
      void flushWindowSession(win).finally(() => {
        windowSavedForClose = true
        if (!win.isDestroyed()) win.close()
      })
      return
    }
    if (saveTimer) clearTimeout(saveTimer)
    persistWindow()
  })
  const pushMaximized = (): void => win.webContents.send('window:maximized', win.isMaximized())
  win.on('maximize', pushMaximized)
  win.on('unmaximize', pushMaximized)

  win.on('closed', () => {
    autosaveWindows.delete(windowOwner)
    latestSessionSnapshots.delete(windowOwner)
    if (mainWindow === win) mainWindow = BrowserWindow.getAllWindows().find(other => other !== win) ?? null
  })
}

/** Background color matching the persisted theme so the frameless window has no white flash. */
function darkWindowBg(): string {
  const theme = currentSettings?.theme ?? stateStore.load().settings?.theme
  return theme === 'dark' ? '#1c2021' : '#ffffff'
}

async function startEngineInternal(opts: { port?: number; host?: string; overrideSystemProxy?: boolean }): Promise<{ ok: boolean; overridden: boolean }> {
  // the production lifecycle path (shared with the Electron startup probe —
  // see engine-lifecycle.ts): awaitable start, system-proxy takeover only
  // after the engine confirms its listener is up
  const r = await startEngineWithLifecycle(
    {
      engine,
      systemProxy,
      getSettings: () => currentSettings,
      dataDir,
      customCerts: () => customCertStore.enginePayload(),
      rules: () => currentRules,
      noSystemProxy: process.env.OPENPROXYMAN_NO_SYSTEM_PROXY === '1'
    },
    opts
  )
  if (!r.ok) console.error('[engine] start failed:', r.error)
  return { ok: r.ok, overridden: r.overridden }
}

async function ensureAutomationEngine(): Promise<void> {
  await engine.spawn({ port: currentSettings?.listenPort ?? 9090, host: currentSettings?.listenHost ?? '127.0.0.1', dataDir: dataDir() })
  engine.send({ type: 'settings', settings: currentSettings ?? automationSettings() })
  engine.send({ type: 'rules', rules: currentRules ?? createDefaultRules() })
  engine.send({ type: 'customCerts', payload: customCertStore.enginePayload() })
}

async function stopAutomationProxy(): Promise<{ ok: boolean }> {
  if (engine.lastStatus) await engine.request({ type: 'stop' })
  if (systemProxy.isOverridden) await systemProxy.restore()
  engine.send({ type: 'systemProxy', overridden: false })
  return { ok: true }
}

async function setupConfiguration(): Promise<{ port: number; certificatePath: string; directory: string }> {
  if (!engine.lastStatus?.listening) { const started = await startEngineInternal({ overrideSystemProxy: false }); if (!started.ok) throw Error('Proxy listener could not start') }
  return { port: engine.lastStatus?.port ?? currentSettings?.listenPort ?? 9090, certificatePath: buildCertificateInfo().pemPath, directory: path.join(dataDir(), 'setup') }
}

async function ensureMcpBridge(): Promise<string> {
  const destination = path.join(storageDir, 'bin', 'opx-mcp.mjs')
  const source = [path.join(process.resourcesPath ?? '', 'automation', 'opx-mcp.mjs'), path.join(app.getAppPath(), 'Scripts', 'opx-mcp.mjs'), path.join(__dirname, '../../Scripts/opx-mcp.mjs')].find(file => fs.existsSync(file))
  if (!source) throw Error('The MCP bridge script is missing from this installation')
  await fs.promises.mkdir(path.dirname(destination), { recursive: true })
  await fs.promises.copyFile(source, destination)
  return destination
}

async function mcpStatus(): Promise<{ enabled: boolean; running: boolean; port: number; redact: boolean; command: string; args: string[]; headless: boolean }> {
  const bridge = await ensureMcpBridge()
  return { enabled: currentSettings?.mcpEnabled !== false, running: !!mcpServer?.port, port: mcpServer?.port ?? 0, redact: currentSettings?.mcpRedact !== false, command: 'node', args: [bridge, '--headless', '--app', process.execPath, ...(!app.isPackaged ? ['--entry', app.getAppPath()] : []), '--user-data-dir', app.getPath('userData')], headless: headlessActive }
}

function syncMcp(): Promise<void> {
  mcpTransition = mcpTransition.catch(() => undefined).then(async () => {
    if (applicationQuitting) return
    if (currentSettings?.mcpEnabled === false) { await mcpServer?.stop(); mcpServer = null; return }
    if (mcpServer?.port) return
    await ensureMcpBridge()
    const cli = createCliHandlers({ engine, systemProxy, getRules: () => currentRules ?? createDefaultRules(), applyRules: applyRulesToEngine, dataDir, listenPort: () => engine.lastStatus?.port ?? currentSettings?.listenPort ?? 9090, quitApp: async () => { quitConfirmed = true; app.quit() } })
    const dispatcher = createMcpDispatcher({
      engine, getRules: () => currentRules ?? createDefaultRules(), applyRules: applyRulesToEngine,
      getSettings: () => currentSettings ?? automationSettings(), applySettings,
      ensureEngine: ensureAutomationEngine, startProxy: () => startEngineInternal({ overrideSystemProxy: false }), stopProxy: stopAutomationProxy,
      pendingBreakpoints: () => [...pendingBreakpoints.values()],
      certificateInfo: async () => { await ensureAutomationEngine(); const info = buildCertificateInfo(); info.installed = await certificateOps.isInstalled(caThumbprint); info.trusted = info.installed; return info },
      installCertificate: async () => { await ensureAutomationEngine(); return certificateOps.install(buildCertificateInfo().pemPath) },
      uninstallCertificate: async () => { await ensureAutomationEngine(); buildCertificateInfo(); return certificateOps.remove(caThumbprint) },
      cli, terminalCommand: async shell => terminalConfiguration(await setupConfiguration(), shell), launchTerminal: async shell => launchConfiguredTerminal(await setupConfiguration(), shell), launchElectron: async file => launchConfiguredElectron(await setupConfiguration(), file),
      version: () => app.getVersion(), quit: async () => { quitConfirmed = true; app.quit() }
    })
    const server = new McpServer({ directory: app.getPath('userData'), dispatcher, headless: () => headlessActive })
    try { await server.start(); mcpServer = server } catch (error) { await server.stop(); throw error }
  })
  return mcpTransition
}

function registerIpc(): void {
  ipcMain.handle('mcp:status', () => mcpStatus())
  ipcMain.handle('mcp:configure', async (_e, patch: { enabled?: boolean; redact?: boolean }) => {
    if (!patch || typeof patch !== 'object' || patch.enabled !== undefined && typeof patch.enabled !== 'boolean' || patch.redact !== undefined && typeof patch.redact !== 'boolean') throw Error('Invalid MCP settings')
    await applySettings({ ...(currentSettings ?? automationSettings()), ...(patch.enabled === undefined ? {} : { mcpEnabled: patch.enabled }), ...(patch.redact === undefined ? {} : { mcpRedact: patch.redact }) })
    await syncMcp(); return mcpStatus()
  })
  ipcMain.handle('setup:terminalCommand', async (_e, shell?: 'powershell' | 'bash') => terminalConfiguration(await setupConfiguration(), shell))
  ipcMain.handle('setup:launchTerminal', async (_e, shell?: 'powershell' | 'bash') => launchConfiguredTerminal(await setupConfiguration(), shell))
  ipcMain.handle('setup:launchElectron', async (_e, executable: string) => launchConfiguredElectron(await setupConfiguration(), executable))
  ipcMain.handle('clientIdentity:import', (_e, input: Parameters<typeof importClientIdentity>[1]) => importClientIdentity(dataDir(), input))
  ipcMain.handle('clientIdentity:preview', async (_e, file: string) => { if(!/\.(pem|der|crt|cer)$/i.test(file))throw Error('Select a PEM/DER certificate'); const info=await fs.promises.stat(file);if(!info.isFile() || info.size>1024*1024)throw Error('Invalid certificate file size');const certificate = new X509Certificate(await fs.promises.readFile(file)); return { subject: certificate.subject, issuer: certificate.issuer, validFrom: certificate.validFrom, validTo: certificate.validTo, fingerprint: certificate.fingerprint256 } })
  const scriptImports = path.join(dataDir(), 'scripting-modules', 'imports')
  const assetPath = (name: string): string => {
    const resolved = path.resolve(scriptImports, name)
    if (!resolved.startsWith(path.resolve(scriptImports) + path.sep)) throw new Error('Invalid script asset path')
    return resolved
  }
  ipcMain.handle('scripting:importFile', async () => {
    const selected = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile'] })
    if (selected.canceled || !selected.filePaths[0]) return null
    await fs.promises.mkdir(scriptImports, { recursive: true })
    let name = path.basename(selected.filePaths[0])
    if (fs.existsSync(assetPath(name))) name = Date.now() + '-' + name
    await fs.promises.copyFile(selected.filePaths[0], assetPath(name), fs.constants.COPYFILE_EXCL)
    return './imports/' + name
  })
  ipcMain.handle('scripting:assets', async () => {
    const result: Record<string, string> = {}
    const walk = async (relative: string): Promise<void> => {
      const directory = relative ? assetPath(relative) : scriptImports
      for (const entry of await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => [])) {
        const name = path.join(relative, entry.name)
        if (entry.isDirectory()) await walk(name)
        else if (entry.isFile()) result[name] = (await fs.promises.readFile(assetPath(name))).toString('base64')
      }
    }
    await walk(''); return result
  })
  ipcMain.handle('scripting:restoreAssets', async (_e, files: Record<string, string>) => {
    for (const [name, data] of Object.entries(files)) { const file = assetPath(name); await fs.promises.mkdir(path.dirname(file), { recursive: true }); await fs.promises.writeFile(file, Buffer.from(data, 'base64')) }
  })
  ipcMain.handle('file:stat', async (_e, file: string) => { try { const stat = await fs.promises.stat(file.startsWith('~/') || file.startsWith('~\\') ? path.join(os.homedir(), file.slice(2)) : file); return { exists: true, isDirectory: stat.isDirectory() } } catch { return { exists: false, isDirectory: false } } })
  ipcMain.handle('app:request', (_e, url: string, options?: Parameters<typeof outboundRequest>[2]) => outboundRequest(url, currentSettings?.outboundProxy, options))
  ipcMain.handle('maplocal:createFile', async (_e, base64?: string) => {
    const folder = currentSettings?.mapLocalDirectory || path.join(dataDir(), 'map-local')
    await fs.promises.mkdir(folder, { recursive: true })
    const file = path.join(folder, `response-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`)
    await fs.promises.writeFile(file, Buffer.from(base64 ?? '', 'base64'), { flag: 'wx' })
    return file
  })
  ipcMain.handle('app:resources', () => ({ memoryMB: Math.round(app.getAppMetrics().reduce((total, metric) => total + metric.memory.workingSetSize, 0) / 1024) }))
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    dataDir: dataDir(),
    arch: process.arch,
    electron: process.versions.electron ?? '',
    node: process.versions.node ?? ''
  }))

  // Non-internal IPv4 addresses, for the toolbar proxy-info popover
  ipcMain.handle('app:networkInterfaces', () => {
    const out: string[] = []
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs ?? []) {
        if (a.family === 'IPv4' && !a.internal) out.push(a.address)
      }
    }
    return [...new Set(out)]
  })

  // Frameless-window controls (title bar buttons + F11 full screen)
  ipcMain.on('window:minimize', event => BrowserWindow.fromWebContents(event.sender)?.minimize())
  ipcMain.on('window:maximize', event => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.on('window:close', event => BrowserWindow.fromWebContents(event.sender)?.close())
  ipcMain.on('window:toggleFullScreen', event => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen())
  })
  // Proxyman→Close / File→Close = ON_CLOSE_APP: quit the whole app
  ipcMain.on('app:quit', () => { void requestQuit() })

  // Engine lifecycle
  ipcMain.handle('app:factoryReset', async () => {
    await engine.request({ type: 'stop' }).catch(() => undefined)
    if (systemProxy.isOverridden) await systemProxy.restore()
    stateStore.flush()
    const file = path.join(storageDir, 'state.json')
    if (fs.existsSync(file)) await fs.promises.copyFile(file, file + '.backup-' + Date.now())
    await fs.promises.writeFile(file, '{}')
    await fs.promises.rm(path.join(storageDir, 'autosave.json'), { force: true })
    await fs.promises.rm(path.join(storageDir, 'workspace-auth.json'), { force: true })
    resetP2State?.()
    currentRules = null; currentSettings = null
    return { ok: true }
  })
  ipcMain.handle('engine:start', async (_e, opts: { port?: number; host?: string; overrideSystemProxy?: boolean }) => startEngineInternal(opts))

  ipcMain.handle('engine:stop', async () => {
    // await the engine's stop (listeners + live tunnels closed) before
    // restoring the system proxy
    await engine.request<{ ok: boolean; error?: string }>({ type: 'stop' }).catch(() => ({ ok: false }))
    if (systemProxy.isOverridden) {
      await systemProxy.restore()
      engine.send({ type: 'systemProxy', overridden: false })
    }
    return { ok: true }
  })

  ipcMain.handle('engine:recording', (_e, on: boolean) => {
    engine.send({ type: 'recording', on })
    return { ok: true }
  })

  ipcMain.handle('engine:clear', (_e, keepComments: boolean) => {
    engine.send({ type: 'clear', keepComments })
    return { ok: true }
  })

  ipcMain.handle('engine:setRules', (_e, rules: Rules) => {
    void applyRulesToEngine(rules)
    return { ok: true }
  })

  ipcMain.handle('engine:setSettings', (_e, settings: AppSettings) => {
    void applySettings(settings)
    return { ok: true }
  })

  // request<T> types come from the ENGINE_RESULT_KEY / EngineResultPayloads
  // tables in @shared/protocol (engine-host resolves the declared field).
  ipcMain.handle('engine:getDetail', (_e, id: string, fullBodies?: boolean | 'request') => engine.request<EngineResultPayloads['getDetail']>({ type: 'getDetail', id, fullBodies }))
  ipcMain.handle('engine:getDetailUpdate', (_e, id: string, version?: number) =>
    engine.request<EngineResultPayloads['getDetailUpdate']>({ type: 'getDetailUpdate', id, version }))

  ipcMain.handle('engine:filterSearch', (_e, clauses: { field: string; op: string; value: string }[]) =>
    engine.request<EngineResultPayloads['filterSearch']>({ type: 'filterSearch', clauses })
  )

  ipcMain.handle('engine:composeCancel', (_e, composeId: string) => engine.send({ type: 'composeCancel', composeId }))
  ipcMain.handle('engine:compose', (_e, payload: { method: string; url: string; headers: { name: string; value: string }[]; body?: string }) =>
    engine.request<EngineResultPayloads['compose']>({ type: 'compose', ...payload })
  )

  ipcMain.handle('engine:repeat', (_e, payload: { id: string; times: number }) => {
    engine.send({ type: 'repeat', ...payload })
    return { ok: true }
  })

  ipcMain.handle('engine:breakpointResolve', (_e, payload: Record<string, unknown>) => {
    engine.send({ type: 'breakpointResolve', ...payload })
    return { ok: true }
  })

  // Annotations
  for (const kind of ['addComment', 'setHighlight', 'setStrike', 'setPinned', 'setSaved']) {
    ipcMain.handle(`engine:${kind}`, (_e, payload: Record<string, unknown>) => {
      engine.send({ type: kind, ...payload })
      return { ok: true }
    })
  }

  ipcMain.handle('accessControl:respond', (_e, id: number, allow: boolean) => {
    // Notification only — the engine never replies, so request() would leak a
    // 30s pending entry and eventually reject unhandled.
    engine.send({ type: 'accessControlPromptResponse', id, allow })
  })
  ipcMain.handle('engine:deleteTransaction', (_e, id: string) => {
    engine.send({ type: 'delete', id })
    return { ok: true }
  })

  ipcMain.handle('engine:dnsFlush', () => {
    engine.send({ type: 'dnsFlush' })
    return { ok: true }
  })

  // System proxy
  ipcMain.handle('systemProxy:override', async () => {
    if (process.env.OPENPROXYMAN_NO_SYSTEM_PROXY === '1') return false
    const status = engine.lastStatus
    const ok = await systemProxy.override('127.0.0.1', status?.listening ? status.port : currentSettings?.listenPort ?? 9090, currentRules?.bypassHosts)
    engine.send({ type: 'systemProxy', overridden: ok })
    return ok
  })
  ipcMain.handle('systemProxy:restore', async () => {
    await systemProxy.restore()
    engine.send({ type: 'systemProxy', overridden: false })
    return true
  })
  ipcMain.handle('systemProxy:status', () => ({ overridden: systemProxy.isOverridden }))

  // Certificates
  const ensureCertificateEngine = (): Promise<void> => engine.spawn({ port: currentSettings?.listenPort ?? 9090, host: currentSettings?.listenHost ?? '127.0.0.1', dataDir: dataDir() })
  ipcMain.handle('cert:generate', async () => {
    await ensureCertificateEngine()
    const confirmation = await dialog.showMessageBox(mainWindow!, { type: 'question', buttons: ['Generate', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Generate new certificate', message: 'Generate a new root certificate?', detail: 'Active connections will close. Install and trust the new certificate on your devices afterwards.' })
    if (confirmation.response !== 0) return { ok: false }
    const result = await engine.request<EngineResultPayloads['regenerateCertificate']>({ type: 'regenerateCertificate' })
    if (!result.pem) return { ok: false, message: result.error ?? 'Certificate generation failed' }
    engine.caPem = result.pem
    buildCertificateInfo()
    return { ok: true }
  })
  ipcMain.handle('cert:info', async () => {
    await ensureCertificateEngine()
    const info = buildCertificateInfo()
    info.installed = await certificateOps.isInstalled(caThumbprint)
    info.trusted = info.installed
    return info
  })
  ipcMain.handle('cert:install', async () => {
    await ensureCertificateEngine()
    const info = buildCertificateInfo()
    return certificateOps.install(info.pemPath)
  })
  ipcMain.handle('cert:remove', async () => certificateOps.remove(caThumbprint))
  ipcMain.handle('cert:export', async () => {
    await ensureCertificateEngine()
    const info = buildCertificateInfo()
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Export CA Certificate',
      defaultPath: 'openproxyman-ca.pem',
      filters: [{ name: 'PEM Certificate', extensions: ['pem', 'crt'] }]
    })
    if (result.canceled || !result.filePath) return { ok: false, message: 'canceled' }
    fs.copyFileSync(info.pemPath, result.filePath)
    return { ok: true, message: result.filePath }
  })

  // Export the CA in PEM / PKCS#12 (cert-only) / DER form (Proxyman
  // Certificate → Export submenu).
  ipcMain.handle('cert:exportFormat', async (_e, fmt: 'pem' | 'p12' | 'der') => {
    await ensureCertificateEngine()
    const info = buildCertificateInfo()
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: `Export CA Certificate as ${fmt.toUpperCase()}`,
      defaultPath: `openproxyman-ca.${fmt}`,
      filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }]
    })
    if (result.canceled || !result.filePath) return { ok: false, message: 'canceled' }
    try {
      const pem = fs.readFileSync(info.pemPath, 'utf8')
      if (fmt === 'pem') {
        fs.writeFileSync(result.filePath, pem, 'utf8')
      } else if (fmt === 'der') {
        const body = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(pem)?.[1] ?? ''
        fs.writeFileSync(result.filePath, Buffer.from(body.replace(/\s+/g, ''), 'base64'))
      } else {
        const forgeMod = (await import('node-forge')) as unknown as {
          pki: { certificateFromPem(pem: string): unknown }
          asn1: { toDer(obj: unknown): { data: string } }
          pkcs12: { toPkcs12Asn1(key: unknown, cert: unknown, password: string): unknown }
        }
        const cert = forgeMod.pki.certificateFromPem(pem)
        const p12 = forgeMod.pkcs12.toPkcs12Asn1(null, cert, '')
        fs.writeFileSync(result.filePath, Buffer.from(forgeMod.asn1.toDer(p12).data, 'binary'), 'binary')
      }
      return { ok: true, message: result.filePath }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  })

  // Client attribution (sidebar Apps + icons)
  ipcMain.handle('clients:list', () => engine.scanner.knownClients())
  ipcMain.handle('clients:details', (_e, processName: string) => engine.scanner.details(processName))

  // Custom certificates (Certificate window: Root → Custom root CA, Custom →
  // per-host certificates presented during MITM)
  const pushCustomCerts = (): void => {
    // Notification only — the engine never replies, so request() would leak a
    // 30s pending entry and eventually reject unhandled.
    engine.send({ type: 'customCerts', payload: customCertStore.enginePayload() })
  }
  ipcMain.handle('cert:customState', () => customCertStore.state())
  ipcMain.handle(
    'cert:importCustom',
    (_e, payload: { host: string; port: number } & ImportSource) => {
      try {
        if (!payload.host?.trim()) return { ok: false, message: 'Host is required' }
        const { entry, info } = customCertStore.importHostCert(payload.host.trim(), Number(payload.port) || 0, payload)
        pushCustomCerts()
        return { ok: true, entry, info }
      } catch (err) {
        return { ok: false, message: (err as Error).message }
      }
    }
  )
  ipcMain.handle('cert:removeCustom', (_e, id: string) => {
    const removed = customCertStore.removeHostCert(id)
    if (removed > 0) pushCustomCerts()
    return { ok: removed > 0 }
  })
  ipcMain.handle('cert:importRoot', (_e, payload: ImportSource) => {
    try {
      const { info } = customCertStore.importRoot(payload)
      pushCustomCerts()
      return { ok: true, info }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  })
  ipcMain.handle('cert:removeRoot', () => {
    customCertStore.removeRoot()
    pushCustomCerts()
    return { ok: true }
  })

  // File dialogs
  ipcMain.handle('dialog:save', async (_e, opts: { title?: string; defaultPath?: string; filters?: Electron.FileFilter[] }) => {
    const result = await dialog.showSaveDialog(mainWindow!, opts)
    return result.canceled ? null : result.filePath
  })
  ipcMain.handle('dialog:open', async (_e, opts: { title?: string; filters?: Electron.FileFilter[] }) => {
    const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile'], ...opts })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle('session:save', async (_e, filePath: string, payload: unknown) => {
    // async write: a multi-MiB session must not block the main process
    await runBackgroundTask('writeSession', { filePath, value: payload, pretty: true })
    return { ok: true }
  })
  // Charles CHLZ session archive (File → Open File *.chlz)
  ipcMain.handle('chlz:open', (_e, filePath: string) => runBackgroundTask('readChlz', { filePath }))

  ipcMain.handle('session:open', async (_e, filePath: string) => {
    return runBackgroundTask('readSession', { filePath })
  })

  ipcMain.handle('shell:openExternal', (_e, url: string) => { const parsed=new URL(url);if(!['http:','https:','mailto:'].includes(parsed.protocol))throw Error('Unsupported external URL protocol');return shell.openExternal(url) })
  ipcMain.handle('shell:showItemInFolder', (_e, p: string) => {
    shell.showItemInFolder(p)
    return true
  })

  ipcMain.handle('maplocal:readFile', (_e, p: string) => fs.readFileSync(p, 'utf8'))
  ipcMain.handle('maplocal:writeFile', (_e, p: string, content: string) => {
    fs.writeFileSync(p, content, 'utf8')
    return true
  })

  // Persistence: merged settings/rules snapshot for the renderer at boot
  ipcMain.handle('state:load', async () => {
    const persisted = stateStore.load()
    return {
      settings: currentSettings ?? persisted.settings ?? null,
      rules: currentRules ?? persisted.rules ?? null,
      autosave: await loadAutosave()
    }
  })

  // Session autosave: renderer periodically pushes a capped snapshot
  const autosaveFile = path.join(storageDir, 'autosave.json')
  ipcMain.handle('session:autosave', async (event, payload: unknown) => {
    try {
      latestSessionSnapshots.set(event.sender.id, payload as SessionSnapshot)
      if (quitSnapshots) {
        quitSnapshots.set(event.sender.id, payload as SessionSnapshot)
        return { ok: true }
      }
      await runBackgroundTask('writeJson', { filePath: autosaveFile, value: payload })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })

  // npm install into the scripting-modules sandbox (require() resolves here).
  // Injection hardening: every package name is strictly whitelisted and npm is
  // spawned without a shell. win32 cannot spawn npm.cmd directly (Node >= 20.12
  // refuses .cmd/.bat with shell:false, CVE-2024-27980), so cmd.exe is launched
  // with an argument array instead — combined with the whitelist below no
  // dynamic value can introduce shell metacharacters.
  const npmPackageRe = /^[A-Za-z0-9@][A-Za-z0-9@/._\-]*$/
  ipcMain.handle('scripting:npmInstall', async (_e, packages: string) => {
    const modulesDir = path.join(dataDir(), 'scripting-modules')
    fs.mkdirSync(modulesDir, { recursive: true })
    const requested = String(packages ?? '')
      .split(/\s+/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .slice(0, 20)
    const invalid = requested.filter((p) => !npmPackageRe.test(p))
    if (invalid.length > 0) {
      return { ok: false, message: `rejected package name(s): ${invalid.join(', ')}` }
    }
    const pkgs = requested
    if (pkgs.length === 0) return { ok: false, message: 'no packages given' }
    const isWin = process.platform === 'win32'
    const command = isWin ? 'cmd.exe' : 'npm'
    const commandArgs = isWin
      ? ['/d', '/s', '/c', 'npm', 'install', '--prefix', modulesDir, ...pkgs, '--no-audit', '--no-fund']
      : ['install', '--prefix', modulesDir, ...pkgs, '--no-audit', '--no-fund']
    return await new Promise<{ ok: boolean; message: string }>((resolve) => {
      const child = spawn(command, commandArgs, {
        shell: false,
        windowsHide: true
      })
      let output = ''
      const timer = setTimeout(() => {
        child.kill()
        resolve({ ok: false, message: `npm install timed out. Output so far:\n${output.slice(-800)}` })
      }, 120_000)
      child.stdout.on('data', (d: Buffer) => {
        output += d.toString('utf8')
      })
      child.stderr.on('data', (d: Buffer) => {
        output += d.toString('utf8')
      })
      child.on('error', (err: Error) => {
        clearTimeout(timer)
        resolve({ ok: false, message: `npm failed to start: ${err.message}` })
      })
      child.on('exit', (code: number | null) => {
        clearTimeout(timer)
        resolve({
          ok: code === 0,
          message: code === 0 ? `installed: ${pkgs.join(', ')}` : `npm exit ${code}:\n${output.slice(-800)}`
        })
      })
    })
  })

  // Windows startup (login item)
  ipcMain.handle('startup:get', () => app.getLoginItemSettings().openAtLogin)
  ipcMain.handle('startup:set', (_e, on: boolean) => {
    app.setLoginItemSettings({ openAtLogin: !!on, path: process.execPath })
    return app.getLoginItemSettings().openAtLogin
  })

  // Save a body (text or base64 bytes) chosen via the save dialog
  ipcMain.handle('file:saveData', async (_e, opts: { defaultName?: string; text?: string; base64?: string }) => {
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Save Content',
      defaultPath: opts.defaultName ?? 'body.txt'
    })
    if (result.canceled || !result.filePath) return { ok: false, message: 'canceled' }
    const data = opts.base64 !== undefined ? Buffer.from(opts.base64, 'base64') : Buffer.from(opts.text ?? '', 'utf8')
    fs.writeFileSync(result.filePath, data)
    return { ok: true, message: result.filePath }
  })

  // Open a file chosen via the open dialog, returned as base64 (rules .config import)
  ipcMain.handle('file:openData', async (_e, opts: { title?: string; extensions?: string[] }) => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: opts.title ?? 'Open File',
      properties: ['openFile'],
      ...(opts.extensions ? { filters: [{ name: 'Config', extensions: opts.extensions }] } : {})
    })
    if (result.canceled || result.filePaths.length === 0) return { ok: false }
    try {
      const buf = fs.readFileSync(result.filePaths[0])
      return { ok: true, base64: buf.toString('base64') }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  })

  // JSON view jq filter (Proxyman parity: jq compiles in the main process
  // with a per-expression pattern cache)
  ipcMain.handle('jsonfilter:processJqFilter', (_e, payload: { jqExpression: string; jsonData: unknown }) => {
    return runBackgroundTask('jq', { expression: payload?.jqExpression ?? '', data: payload?.jsonData })
      .catch((error: Error) => ({ ok: false, error: error.message }))
  })

  // Multi-host OpenAPI folder export: pick a directory, write one YAML per host
  ipcMain.handle('folder:export', async (_e, payload: { defaultName?: string; files: { name: string; text: string }[] }) => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Export folder',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return { ok: false }
    try {
      const dir = path.join(result.filePaths[0], payload.defaultName ?? 'export.folder')
      fs.mkdirSync(dir, { recursive: true })
      for (const f of payload.files) fs.writeFileSync(path.join(dir, f.name), f.text, 'utf8')
      return { ok: true, dir, count: payload.files.length }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  })

  ipcMain.handle('clipboard:readText', () => clipboard.readText())
}

/** Open the directory holding the persisted CA pem (Explorer). */
function openCertificateDirectory(): void {
  try {
    const { pemPath } = certificateOps.persistCa(engine.caPem || '', dataDir())
    shell.showItemInFolder(pemPath)
  } catch {
    shell.openPath(dataDir())
  }
}

// (native application menu removed: the renderer draws its own HTML menubar;
// see TitleBar/MenuBar components and the renderer shortcut registry)


function createTray(): void {
  try {
    const iconPath = path.join(__dirname, '../../build/icon.png')
    const icon = nativeImage.createFromPath(iconPath)
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }))
    const menu = Menu.buildFromTemplate([
      {
        label: 'Show OpenProxyman',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show()
            mainWindow.focus()
          } else {
            createWindow()
          }
        }
      },
      { type: 'separator' },
      { role: 'quit', label: 'Exit' }
    ])
    tray.setToolTip('OpenProxyman — HTTP debugging proxy')
    tray.setContextMenu(menu)
    tray.on('double-click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
    })
  } catch {
    /* tray is optional */
  }
}

app.whenReady().then(async () => {
  engine = new EngineHost(forwardToRenderer, dataDir)
  // engine crash while the system proxy points at us: restore automatically
  wireEngineExitRestore({
    engine,
    systemProxy,
    getSettings: () => currentSettings,
    dataDir
  })
  registerIpc()
  resetP2State = registerP2Ipc(() => currentSettings, () => currentRules, () => buildCertificateInfo().pemPath, () => engine.request({ type: 'scriptResetState' }))
  // Frameless window: the renderer draws its own HTML menubar; the native menu
  // is removed so its accelerators can't double-fire with the renderer's
  // central shortcut registry.
  Menu.setApplicationMenu(null)
  if (!headlessActive) { createWindow(); createTray() }

  // CLI IPC server (proxyman-cli parity): handshake file + POST /cli
  cliServer = new CliServer({
    userDataDir: app.getPath('userData'),
    pid: process.pid,
    handlers: createCliHandlers({
      engine,
      systemProxy,
      getRules: () => {
        if (!currentRules) throw new Error('rules not loaded yet')
        return currentRules
      },
      applyRules: (r) => applyRulesToEngine(r),
      dataDir,
      listenPort: () => currentSettings?.listenPort ?? 9090,
      quitApp: async () => {
        if (systemProxy.isOverridden) await systemProxy.restore().catch(() => undefined)
        app.quit()
      }
    })
  })
  cliServer
    .start()
    .then(() => console.log(`[cli] listening on 127.0.0.1:${cliServer!.port}`))
    .catch((err) => console.error('[cli] start failed:', err))

  await syncMcp().catch(error => console.error('[mcp] start failed:', error))
  if (headlessActive) {
    const result = await startEngineInternal({ overrideSystemProxy: false })
    if (!result.ok) { console.error('[headless] proxy listener could not start'); app.exit(1); return }
    engine.send({ type: 'recording', on: true })
    if (automationOptions.ownerPid) {
      ownerMonitor = setInterval(() => {
        if (!headlessActive || (mcpServer?.sessionCount ?? 0) > 0) return
        try { process.kill(automationOptions.ownerPid!, 0) } catch { quitConfirmed = true; app.quit() }
      }, 1000)
      ownerMonitor.unref()
    }
  }

  // Automated/test harness: start listening without touching system proxy.
  if (process.env.OPENPROXYMAN_AUTOSTART === '1') {
    setTimeout(() => {
      void startEngineInternal({ overrideSystemProxy: false }).catch((err) => console.error('autostart failed:', err))
    }, 1000)
  }

  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--headless')) return
    if (headlessActive) { headlessActive = false; createWindow(); createTray(); return }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.on('activate', () => {
    if (!headlessActive && BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}).catch(error => { console.error('[startup]', error); app.quit() })

app.on('window-all-closed', () => {
  if (!headlessActive && process.platform !== 'darwin') app.quit()
})

/**
 * Quit only after the system proxy has been restored — a fire-and-forget
 * restore could lose the race against process exit and leave Windows without
 * working network settings.
 */
let restoringQuit = false
let finalizingQuit = false
interface SessionSnapshot { savedAt: number; transactions: Transaction[]; truncated?: boolean }
let quitSnapshots: Map<number, SessionSnapshot> | null = null
const latestSessionSnapshots = new Map<number, SessionSnapshot>()
const autosaveWindows = new Set<number>()
let quitSaveId = 0
const pendingQuitSaves = new Map<number, { id: number; done: (error?: string) => void; promise: Promise<void> }>()
ipcMain.on('session:autosaveReady', (event, ready: boolean) => {
  if (ready) autosaveWindows.add(event.sender.id)
  else {
    autosaveWindows.delete(event.sender.id)
    pendingQuitSaves.get(event.sender.id)?.done('Session view was closed before autosave completed')
  }
})
ipcMain.on('session:preparedQuit', (event, id: number, error?: string) => {
  const pending = pendingQuitSaves.get(event.sender.id)
  if (pending?.id === id) pending.done(error)
})
function flushWindowSession(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed() || !autosaveWindows.has(win.webContents.id)) return Promise.resolve()
  const owner = win.webContents.id
  const existing = pendingQuitSaves.get(owner)
  if (existing) return existing.promise
  let complete!: () => void
  const promise = new Promise<void>(resolve => { complete = resolve })
  {
    const id = ++quitSaveId
    const timer = setTimeout(() => done('Session autosave timed out'), 10_000)
    const done = (error?: string): void => {
      clearTimeout(timer)
      pendingQuitSaves.delete(owner)
      win.webContents.removeListener('destroyed', destroyed)
      if (error) console.warn('[autosave]', error)
      complete()
    }
    const destroyed = (): void => done('Session window was destroyed before autosave completed')
    win.webContents.once('destroyed', destroyed)
    pendingQuitSaves.set(owner, { id, done, promise })
    win.webContents.send('session:prepareQuit', id)
  }
  return promise
}
async function flushSessionsBeforeQuit(): Promise<void> {
  // Include a save already in progress for a closing view; its existing
  // handshake may finish without issuing a second snapshot during shutdown.
  quitSnapshots = new Map(latestSessionSnapshots)
  try {
    await Promise.all(BrowserWindow.getAllWindows().map(flushWindowSession))
    if (!quitSnapshots.size) return
    // Each view can contain different local imports. Merge before writing so
    // the last (possibly empty) window cannot erase another window's session.
    const transactions = new Map<string, Transaction>()
    let truncated = false
    for (const snapshot of [...quitSnapshots.values()].sort((a, b) => a.savedAt - b.savedAt)) {
      truncated ||= snapshot.truncated === true
      for (const transaction of snapshot.transactions ?? []) transactions.set(transaction.id, transaction)
    }
    const bounded: Transaction[] = []
    let bytes = 0
    const sorted = [...transactions.values()].sort((a, b) => b.startedAt - a.startedAt)
    for (const transaction of sorted) {
      const size = Buffer.byteLength(JSON.stringify(transaction), 'utf8')
      if (bounded.length >= 300 || bytes + size > 48 * 1024 * 1024) { truncated = true; continue }
      bounded.push(transaction)
      bytes += size
    }
    await runBackgroundTask('writeJson', { filePath: path.join(storageDir, 'autosave.json'), value: { savedAt: Date.now(), transactions: bounded.reverse(), truncated } })
  } catch (error) {
    console.warn('[autosave]', error)
  } finally { quitSnapshots = null }
}
app.on('before-quit', (e) => {
  if (restoringQuit) { if (!finalizingQuit) e.preventDefault(); return }
  if (!headlessActive && currentSettings?.showQuitAlert && !quitConfirmed) { e.preventDefault(); void requestQuit(); return }
  e.preventDefault()
  restoringQuit = true
  applicationQuitting = true
  quitConfirmed = true
  if (ownerMonitor) clearInterval(ownerMonitor)
  stateStore.flush()
  void flushSessionsBeforeQuit().then(() => Promise.allSettled([cliServer?.stop(), mcpServer?.stop(), engine?.lastStatus ? engine.request({ type: 'stop' }) : Promise.resolve()]))
    .then(async () => { if (systemProxy.isOverridden) await systemProxy.restore(currentSettings?.restorePreviousProxy !== false).catch(() => undefined) })
    .finally(() => { engine?.kill(); stopBackgroundTasks(); finalizingQuit = true; app.quit() })
})
