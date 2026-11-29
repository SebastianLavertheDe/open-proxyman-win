import type { SSLProxyRule, Rules, AppSettings, TrafficRow, EngineStatus, Transaction, PendingBreakpoint, CertificateInfo } from './protocol'

export interface ProxyApi {
  mcpStatus(): Promise<{enabled:boolean;running:boolean;port:number;redact:boolean;command:string;args:string[];headless:boolean}>
  mcpConfigure(patch:{enabled?:boolean;redact?:boolean}): ReturnType<ProxyApi['mcpStatus']>
  terminalManualCommand(shell?:'powershell'|'bash'): Promise<{command:string;certificatePath:string;proxyUrl:string}>
  launchConfiguredTerminal(shell?:'powershell'|'bash'): Promise<{pid?:number;command:string;certificatePath:string;proxyUrl:string}>
  launchConfiguredElectron(executable:string): Promise<{pid?:number;proxyUrl:string;certificatePath:string}>
  composeWsOpen(input: { id: string; url: string; headers: { name: string; value: string }[] }): Promise<{ ok: boolean }>
  composeWsSend(id: string, data: string, opcode: number): Promise<void>
  composeWsClose(id: string): Promise<void>
  checkUpdates(): Promise<{ status: 'available' | 'current' | 'unconfigured'; version?: string; url?: string; notes?: string; message?: string }>
  factoryReset(): Promise<{ ok: boolean }>
  availablePort(port: number, host?: string): Promise<number>
  resetScriptState(): Promise<{ ok: boolean }>
  androidDevices(): Promise<{ id: string; model: string; emulator?: boolean }[]>
  androidAction(id: string, action: 'install' | 'proxy' | 'restore' | 'system-install' | 'system-restore' | 'status', host?: string, port?: number): Promise<{ message: string; systemCertificate?: boolean; canRestore?: boolean }>
  reportDiagnostic(kind: 'analytics' | 'crash', message?: string): Promise<{ sent: boolean }>
  readLogs(): Promise<string>

  appInfo(): Promise<{ version: string; platform: string; dataDir: string; arch: string; electron: string; node: string }>
  networkInterfaces(): Promise<string[]>
  filePath(file: File): string
  fileStat(path: string): Promise<{ exists: boolean; isDirectory: boolean }>
  engineStart(opts: { port?: number; host?: string; overrideSystemProxy?: boolean }): Promise<{ ok: boolean; overridden: boolean; port?: number; error?: string }>
  engineStop(): Promise<{ ok: boolean }>
  engineRecording(on: boolean): Promise<{ ok: boolean }>
  engineClear(keepComments: boolean): Promise<{ ok: boolean }>
  engineSetRules(rules: Rules): Promise<{ ok: boolean }>
  engineSetSettings(settings: AppSettings): Promise<{ ok: boolean }>
  engineGetDetail(id: string, fullBodies?: boolean | 'request'): Promise<Transaction | null>
  engineGetDetailUpdate(id: string, version?: number): Promise<{ version: number; transaction?: Transaction | null } | null>
  engineFilterSearch(clauses: { field: string; op: string; value: string }[]): Promise<{ key: string; ids: string[] }[]>
  processJqFilter(jqExpression: string, jsonData: unknown): Promise<{ ok: boolean; values?: unknown[]; error?: string }>
  engineComposeCancel(composeId: string): Promise<void>
  engineCompose(payload: { composeId?: string; followRedirects?: boolean; method: string; url: string; headers: { name: string; value: string }[]; body?: string; bodyBase64?: string; timeoutMs?: number }): Promise<Transaction>
  engineRepeat(payload: { id: string; times: number; intervalMs?: number; concurrency?: number }): Promise<{ ok: boolean }>
  engineBreakpointResolve(payload: Record<string, unknown>): Promise<{ ok: boolean }>
  engineDelete(id: string): Promise<{ ok: boolean }>
  engineDnsFlush(): Promise<{ ok: boolean }>
  addComment(id: string, comment?: string): Promise<{ ok: boolean }>
  setHighlight(id: string, color?: number): Promise<{ ok: boolean }>
  setStrike(id: string, strike: boolean): Promise<{ ok: boolean }>
  setPinned(id: string, pinned: boolean): Promise<{ ok: boolean }>
  setSaved(id: string, saved: boolean): Promise<{ ok: boolean }>
  overrideSystemProxy(): Promise<boolean>
  restoreSystemProxy(): Promise<boolean>
  systemProxyStatus(): Promise<{ overridden: boolean }>
  certInfo(): Promise<CertificateInfo>
  clientIdentityImport(input: { id?: string; host: string; port: number; mode: 'p12' | 'pemder'; certPath: string; keyPath?: string; passphrase?: string }): Promise<import('./protocol').ClientTLSIdentity>
  clientIdentityPreview(certPath: string): Promise<{ subject: string; issuer: string; validFrom: string; validTo: string; fingerprint: string }>
  certInstall(): Promise<{ ok: boolean; message: string }>
  certRemove(): Promise<{ ok: boolean; message: string }>
  certExport(): Promise<{ ok: boolean; message: string }>
  certExportFormat(fmt: 'pem' | 'p12' | 'der'): Promise<{ ok: boolean; message: string }>
  clientsList(): Promise<ClientEntry[]>
  clientDetails(processName: string): Promise<ClientEntry | null>
  showSaveDialog(opts: { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>
  showOpenDialog(opts: { title?: string; defaultPath?: string; properties?: Array<'openFile' | 'openDirectory'>; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>
  appRequest(url: string, options?: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }>
  createMapLocalFile(base64?: string): Promise<string>
  resourceUsage(): Promise<{ memoryMB: number }>
  certGenerate(): Promise<{ ok: boolean; message?: string }>
  saveSession(filePath: string, payload: unknown): Promise<{ ok: boolean }>
  openSession(filePath: string): Promise<unknown>
  openChlz(p: string): Promise<Transaction[] | null>
  readFile(p: string): Promise<string>
  writeFile(p: string, content: string): Promise<boolean>
  shellOpenExternal(url: string): Promise<void>
  shellShowItemInFolder(p: string): Promise<void>
  stateLoad(): Promise<{ settings: Partial<AppSettings> | null; rules: Partial<Rules> | null; autosave: { transactions?: Transaction[] } | null }>
  startupGet(): Promise<boolean>
  startupSet(on: boolean): Promise<boolean>
  saveData(opts: { defaultName?: string; text?: string; base64?: string }): Promise<{ ok: boolean; message?: string }>
  exportFolder(payload: { defaultName?: string; files: { name: string; text: string }[] }): Promise<{ ok: boolean; dir?: string; count?: number; message?: string }>
  openData(opts: { title?: string; extensions?: string[] }): Promise<{ ok: boolean; base64?: string; message?: string }>
  clipboardReadText(): Promise<string>
  sessionAutosave(payload: unknown): Promise<{ ok: boolean }>
  sessionAutosaveReady(ready: boolean): void
  sessionPreparedQuit(id: number, error?: string): void
  scriptingNpmInstall(packages: string): Promise<{ ok: boolean; message: string }>
  scriptingImportFile(): Promise<string | null>
  scriptingAssets(): Promise<Record<string, string>>
  scriptingRestoreAssets(files: Record<string, string>): Promise<void>
  respondAccessControl(id: number, allow: boolean): Promise<void>
  certCustomState(): Promise<import('./protocol').CustomCertificatesState | null>
  certImportCustom(payload: { host: string; port: number; mode: 'p12' | 'pemder'; certBase64: string; keyBase64?: string; password?: string }): Promise<{
    ok: boolean
    message?: string
    entry?: import('./protocol').CustomHostCertificate
  }>
  certRemoveCustom(id: string): Promise<{ ok: boolean }>
  certImportRoot(payload: { mode: 'p12' | 'pemder'; certBase64: string; keyBase64?: string; password?: string }): Promise<{ ok: boolean; message?: string }>
  certRemoveRoot(): Promise<{ ok: boolean }>
  on(channel: string, listener: (...args: unknown[]) => void): () => void
  // frameless window controls
  windowMinimize(): void
  windowMaximize(): void
  windowClose(): void
  windowToggleFullScreen(): void
  appQuit(): void
}

export interface ClientEntry {
  pid?: number
  executablePath?: string
  processName: string
  displayName?: string
  icon?: string
}

export type { CertificateInfo } from './protocol'
