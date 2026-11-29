// Preload: expose typed bridge to renderer.
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { ProxyApi } from '@shared/proxy-api'
import type { Transaction } from '@shared/protocol'

const api = {
  mcpStatus: (): ReturnType<ProxyApi['mcpStatus']> => ipcRenderer.invoke('mcp:status'),
  mcpConfigure: (patch: Parameters<ProxyApi['mcpConfigure']>[0]): ReturnType<ProxyApi['mcpConfigure']> => ipcRenderer.invoke('mcp:configure', patch),
  terminalManualCommand: (shell?: 'powershell' | 'bash'): ReturnType<ProxyApi['terminalManualCommand']> => ipcRenderer.invoke('setup:terminalCommand', shell),
  launchConfiguredTerminal: (shell?: 'powershell' | 'bash'): ReturnType<ProxyApi['launchConfiguredTerminal']> => ipcRenderer.invoke('setup:launchTerminal', shell),
  launchConfiguredElectron: (executable: string): ReturnType<ProxyApi['launchConfiguredElectron']> => ipcRenderer.invoke('setup:launchElectron', executable),
  composeWsOpen: (input: Parameters<ProxyApi['composeWsOpen']>[0]) => ipcRenderer.invoke('compose:wsOpen', input),
  composeWsSend: (id: string, data: string, opcode: number) => ipcRenderer.invoke('compose:wsSend', id, data, opcode),
  composeWsClose: (id: string) => ipcRenderer.invoke('compose:wsClose', id),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  factoryReset: () => ipcRenderer.invoke('app:factoryReset'),
  availablePort: (port: number, host?: string) => ipcRenderer.invoke('proxy:availablePort', port, host),
  resetScriptState: () => ipcRenderer.invoke('scripting:resetState'),
  androidDevices: () => ipcRenderer.invoke('android:devices'),
  androidAction: (id: string, action: Parameters<ProxyApi['androidAction']>[1], host?: string, port?: number) => ipcRenderer.invoke('android:action', id, action, host, port),
  reportDiagnostic: (kind: 'analytics' | 'crash', message?: string) => ipcRenderer.invoke('privacy:report', kind, message),
  readLogs: () => ipcRenderer.invoke('logs:read'),

  clientIdentityImport: (input: Parameters<ProxyApi['clientIdentityImport']>[0]): ReturnType<ProxyApi['clientIdentityImport']> => ipcRenderer.invoke('clientIdentity:import', input),
  clientIdentityPreview: (file: string): ReturnType<ProxyApi['clientIdentityPreview']> => ipcRenderer.invoke('clientIdentity:preview', file),
  scriptingImportFile: (): Promise<string | null> => ipcRenderer.invoke('scripting:importFile'),
  scriptingAssets: (): Promise<Record<string, string>> => ipcRenderer.invoke('scripting:assets'),
  scriptingRestoreAssets: (files: Record<string, string>): Promise<void> => ipcRenderer.invoke('scripting:restoreAssets', files),
  fileStat: (path: string): ReturnType<ProxyApi['fileStat']> => ipcRenderer.invoke('file:stat', path),
  clientDetails: (processName: string): ReturnType<ProxyApi['clientDetails']> => ipcRenderer.invoke('clients:details', processName),
  filePath: (file: File): string => webUtils.getPathForFile(file),
  // app info
  appInfo: (): Promise<{ version: string; platform: string; dataDir: string; arch: string; electron: string; node: string }> =>
    ipcRenderer.invoke('app:info'),
  networkInterfaces: (): Promise<string[]> => ipcRenderer.invoke('app:networkInterfaces'),

  // engine
  engineStart: (opts: { port?: number; host?: string; overrideSystemProxy?: boolean }): Promise<{ ok: boolean; overridden: boolean }> =>
    ipcRenderer.invoke('engine:start', opts),
  engineStop: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:stop'),
  engineRecording: (on: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:recording', on),
  engineClear: (keepComments: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:clear', keepComments),
  engineSetRules: (rules: unknown): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:setRules', rules),
  engineSetSettings: (settings: unknown): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:setSettings', settings),
  engineGetDetail: (id: string, fullBodies?: boolean | 'request'): ReturnType<ProxyApi['engineGetDetail']> => ipcRenderer.invoke('engine:getDetail', id, fullBodies),
  engineGetDetailUpdate: (id: string, version?: number) => ipcRenderer.invoke('engine:getDetailUpdate', id, version),
  engineFilterSearch: (clauses: { field: string; op: string; value: string }[]): Promise<{ key: string; ids: string[] }[]> =>
    ipcRenderer.invoke('engine:filterSearch', clauses),
  processJqFilter: (jqExpression: string, jsonData: unknown): Promise<{ ok: boolean; values?: unknown[]; error?: string }> =>
    ipcRenderer.invoke('jsonfilter:processJqFilter', { jqExpression, jsonData }),
  engineComposeCancel: (composeId: string) => ipcRenderer.invoke('engine:composeCancel', composeId),
  engineCompose: (payload: Parameters<ProxyApi['engineCompose']>[0]): Promise<Transaction> =>
    ipcRenderer.invoke('engine:compose', payload),
  engineRepeat: (payload: Parameters<ProxyApi['engineRepeat']>[0]): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:repeat', payload),
  engineBreakpointResolve: (payload: Record<string, unknown>): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('engine:breakpointResolve', payload),
  engineDelete: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:deleteTransaction', id),
  engineDnsFlush: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:dnsFlush'),

  // annotations
  addComment: (id: string, comment?: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:addComment', { id, comment }),
  setHighlight: (id: string, color?: number): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:setHighlight', { id, color }),
  setStrike: (id: string, strike: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:setStrike', { id, strike }),
  setPinned: (id: string, pinned: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:setPinned', { id, pinned }),
  setSaved: (id: string, saved: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:setSaved', { id, saved }),

  // system proxy
  overrideSystemProxy: (): Promise<boolean> => ipcRenderer.invoke('systemProxy:override'),
  restoreSystemProxy: (): Promise<boolean> => ipcRenderer.invoke('systemProxy:restore'),
  systemProxyStatus: (): Promise<{ overridden: boolean }> => ipcRenderer.invoke('systemProxy:status'),

  // certificates
  certInfo: (): ReturnType<ProxyApi['certInfo']> => ipcRenderer.invoke('cert:info'),
  certInstall: (): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('cert:install'),
  certRemove: (): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('cert:remove'),
  certExport: (): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('cert:export'),
  certExportFormat: (fmt: 'pem' | 'p12' | 'der'): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('cert:exportFormat', fmt),

  // clients
  clientsList: (): Promise<{ processName: string; displayName?: string; icon?: string }[]> => ipcRenderer.invoke('clients:list'),

  // dialogs + session
  showSaveDialog: (opts: { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null> =>
    ipcRenderer.invoke('dialog:save', opts),
  appRequest: (...args: Parameters<ProxyApi['appRequest']>): ReturnType<ProxyApi['appRequest']> => ipcRenderer.invoke('app:request', ...args),
  createMapLocalFile: (base64?: string): Promise<string> => ipcRenderer.invoke('maplocal:createFile', base64),
  resourceUsage: (): ReturnType<ProxyApi['resourceUsage']> => ipcRenderer.invoke('app:resources'),
  certGenerate: (): ReturnType<ProxyApi['certGenerate']> => ipcRenderer.invoke('cert:generate'),
  showOpenDialog: (opts: Parameters<ProxyApi['showOpenDialog']>[0]): Promise<string | null> =>
    ipcRenderer.invoke('dialog:open', opts),
  saveSession: (filePath: string, payload: unknown): Promise<{ ok: boolean }> => ipcRenderer.invoke('session:save', filePath, payload),
  openChlz: (p: string): ReturnType<ProxyApi['openChlz']> => ipcRenderer.invoke('chlz:open', p),
  openSession: (filePath: string): Promise<unknown> => ipcRenderer.invoke('session:open', filePath),

  // local files for map local editor
  readFile: (p: string): Promise<string> => ipcRenderer.invoke('maplocal:readFile', p),
  writeFile: (p: string, content: string): Promise<boolean> => ipcRenderer.invoke('maplocal:writeFile', p, content),

  shellOpenExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  shellShowItemInFolder: (p: string): Promise<void> => ipcRenderer.invoke('shell:showItemInFolder', p),

  // persistence + misc
  stateLoad: (): ReturnType<ProxyApi['stateLoad']> => ipcRenderer.invoke('state:load'),
  startupGet: (): Promise<boolean> => ipcRenderer.invoke('startup:get'),
  startupSet: (on: boolean): Promise<boolean> => ipcRenderer.invoke('startup:set', on),
  saveData: (opts: { defaultName?: string; text?: string; base64?: string }): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('file:saveData', opts),
  exportFolder: (payload: { defaultName?: string; files: { name: string; text: string }[] }): Promise<{ ok: boolean; dir?: string; count?: number; message?: string }> =>
    ipcRenderer.invoke('folder:export', payload),
  openData: (opts: { title?: string; extensions?: string[] }): Promise<{ ok: boolean; base64?: string; message?: string }> =>
    ipcRenderer.invoke('file:openData', opts),
  clipboardReadText: (): Promise<string> => ipcRenderer.invoke('clipboard:readText'),
  sessionAutosave: (payload: unknown): Promise<{ ok: boolean }> => ipcRenderer.invoke('session:autosave', payload),
  sessionAutosaveReady: (ready: boolean): void => ipcRenderer.send('session:autosaveReady', ready),
  sessionPreparedQuit: (id: number, error?: string): void => ipcRenderer.send('session:preparedQuit', id, error),
  scriptingNpmInstall: (packages: string): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('scripting:npmInstall', packages),
  respondAccessControl: (id: number, allow: boolean): Promise<void> => ipcRenderer.invoke('accessControl:respond', id, allow),
  certCustomState: (): ReturnType<ProxyApi['certCustomState']> => ipcRenderer.invoke('cert:customState'),
  certImportCustom: (payload: Parameters<ProxyApi['certImportCustom']>[0]): ReturnType<ProxyApi['certImportCustom']> =>
    ipcRenderer.invoke('cert:importCustom', payload),
  certRemoveCustom: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('cert:removeCustom', id),
  certImportRoot: (payload: { mode: 'p12' | 'pemder'; certBase64: string; keyBase64?: string; password?: string }): Promise<{ ok: boolean; message?: string; info?: unknown }> =>
    ipcRenderer.invoke('cert:importRoot', payload),
  certRemoveRoot: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('cert:removeRoot'),

  // frameless window controls
  windowMinimize: (): void => ipcRenderer.send('window:minimize'),
  windowMaximize: (): void => ipcRenderer.send('window:maximize'),
  windowClose: (): void => ipcRenderer.send('window:close'),
  windowToggleFullScreen: (): void => ipcRenderer.send('window:toggleFullScreen'),
  appQuit: (): void => ipcRenderer.send('app:quit'),

  // events from main
  on: (channel: string, listener: (...args: unknown[]) => void): (() => void) => {
    const wrapped = (_event: unknown, ...args: unknown[]): void => listener(...args)
    const allowed = [
      'state:rules',
      'state:settings',
      'session:prepareQuit',
      'compose:ws',
      'engine:cleanup',
      'engine:status',
      'engine:rows',
      'engine:clients',
      'engine:removed',
      'engine:reset',
      'engine:breakpoint',
      'engine:log',
      'engine:scriptLog',
      'engine:accessControlPrompt',
      'window:maximized'
    ]
    if (!allowed.includes(channel)) throw new Error('channel not allowed: ' + channel)
    ipcRenderer.on(channel, wrapped)
    return () => ipcRenderer.removeListener(channel, wrapped)
  }
}

contextBridge.exposeInMainWorld('proxy', api satisfies ProxyApi)

export type { ProxyApi } from '@shared/proxy-api'
