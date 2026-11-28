// Shared types for OpenProxyman: renderer <-> main <-> engine protocol.

export interface HeaderEntry {
  name: string
  value: string
}

export type TrafficState = 'request' | 'active' | 'complete' | 'failure' | 'pending' | 'breakpoint'

export type BodyEncoding = 'identity' | 'gzip' | 'deflate' | 'br' | 'zstd'

export interface WsFrameInfo {
  direction: 'send' | 'receive'
  opcode: number
  masked: boolean
  payloadLength: number
  data: string // base64 (decompressed when permessage-deflate was negotiated)
  timestamp: number
  /** payload was compressed on the wire and has been decompressed for display */
  inflated?: boolean
}

export interface GrpcMessageInfo {
  direction: 'send' | 'receive'
  compressed: boolean
  length: number
  data: string // base64
}

export interface TimingEntry {
  label: string
  start: number
  duration: number
}

export interface RequestSummary {
  bodyStorage?: BodyStorageInfo
  method: string
  /** URL without scheme/host when tunnelled; absolute when known */
  path: string
  scheme: 'http' | 'https' | 'ws' | 'wss' | 'tunnel' | 'socks' | 'unknown'
  host: string
  port?: number
  httpVersion: string
  headers: HeaderEntry[]
  /** base64 body (encoded content as transferred) */
  body?: string
  bodySize: number
}

export interface ResponseSummary {
  bodyStorage?: BodyStorageInfo
  status: number
  statusMessage: string
  httpVersion: string
  headers: HeaderEntry[]
  body?: string
  bodySize: number
  /** true when the response body is still streaming */
  incomplete?: boolean
}

export interface BodyStorageInfo {
  diskBacked: boolean
  bytes: number
  capturedBytes: number
  complete: boolean
  previewTruncated: boolean
  error?: string
}

export interface ClientInfo {
  executablePath?: string
  /** process name, e.g. chrome.exe */
  processName?: string
  pid?: number
  bundleId?: string
  displayName?: string
  /** base64 png icon */
  icon?: string
}

export interface EditedInfo {
  requestEdited: boolean
  responseEdited: boolean
  mapLocal: boolean
  mapRemote: boolean
}

export interface ToolsInfo {
  breakpoint: boolean
  scripted: boolean
  blocked: boolean
  repeated: boolean
}

/** User-defined body previewer tab (Tools -> Customize Previewer Tab). */
export interface UserCustomTabDef {
  id: string
  name: string
  location: 'request' | 'response'
  /** syntax highlighting for the tab content */
  syntax?: 'json' | 'javascript' | 'xml' | 'html' | 'css' | 'plain'
  /** auto-beautify minified content when rendering */
  beautify?: boolean
}

export interface Transaction {
  clientAddress?: string
  clientPort?: number
  remoteDeviceName?: string
  mapRemoteOriginalURL?: string
  nativeMetadata?: { flow?: Record<string, unknown>; connectionTraces?: unknown[]; sessionSource?: unknown; sessionOverview?: unknown }
  hidden?: boolean
  id: string
  seq: number
  state: TrafficState
  request: RequestSummary
  response?: ResponseSummary
  client?: ClientInfo
  /** server IP the connection resolved to */
  remoteAddress?: string
  startedAt: number
  completedAt?: number
  duration?: number
  error?: string
  /** script-written custom previewer tab data (name -> text) */
  customTabData?: { request?: Record<string, string>; response?: Record<string, string> }
  comment?: string
  highlight?: number // 0-5 palette index, undefined = none
  strike?: boolean
  pinned?: boolean
  saved?: boolean
  edited?: EditedInfo
  tools?: ToolsInfo
  timing?: TimingEntry[]
  wsFrames?: WsFrameInfo[]
  grpcMessages?: GrpcMessageInfo[]
  contentType?: string
  /** connection log lines (upstream protocol, ALPN, stream id) */
  notes?: string[]
}

/** Compact row sent for list rendering (bodies excluded) */
export type TrafficRow = Pick<
  Transaction,
  | 'id'
  | 'seq'
  | 'state'
  | 'request'
  | 'response'
  | 'client'
  | 'remoteAddress'
  | 'startedAt'
  | 'duration'
  | 'comment'
  | 'highlight'
  | 'strike'
  | 'pinned'
  | 'saved'
  | 'edited'
  | 'tools'
  | 'contentType'
> & { responseStatus?: number; responseIncomplete?: boolean }

export interface EngineStatus {
  host?: string
  socksPort?: number
  listening: boolean
  port: number
  recording: boolean
  systemProxyOverridden: boolean
  startedAt?: number
  requestCount: number
}

export interface SSLProxyRule {
  id?: string
  host: string // supports *.example.com and *
  port?: number
  enabled: boolean
  /** set when rule came from a client quick-action */
  client?: string
}

export interface RequestRuleMatch {
  method?: string
  graphqlQueryName?: string
  fullMatchingRegex?: boolean
  includeSubpaths?: boolean
}

export interface MapLocalRule extends RequestRuleMatch {
  /** Optional HTTP method restriction and visual folder, preserved in rule exports. */
  method?: string
  folder?: string
  name?: string
  responseMessage?: string
  autoSave?: boolean
  id: string
  enabled: boolean
  url: string // pattern: protocol://host:port/path with * wildcard
  /** url pattern is a regular expression instead of wildcard */
  isRegex?: boolean
  filePath: string
  contentType?: string
  statusCode?: number
  /** filePath is a directory; the URL sub-path under the pattern is appended */
  isDirectory?: boolean
}

export interface MapRemoteRule extends RequestRuleMatch {
  name?: string
  target?: { protocol?: 'http' | 'https'; host?: string; port?: number; path?: string; query?: string }
  preserveHostHeader?: boolean
  id: string
  enabled: boolean
  url: string
  isRegex?: boolean
  targetUrl: string // full destination
}

export interface BlockAllowRule extends RequestRuleMatch {
  name?: string
  action?: 'display' | 'hide' | 'hideOnly'
  id: string
  enabled: boolean
  kind: 'block' | 'allow'
  url: string
  isRegex?: boolean
  /** block mode returns this status (403) */
  statusCode?: number
}

export interface NoCacheRule extends RequestRuleMatch {
  id: string
  enabled: boolean
  url: string
  isRegex?: boolean
}

export interface DNSOverrideRule {
  id: string
  enabled: boolean
  host: string
  ip: string
  ttl?: number
}

export interface ReverseProxyRule {
  name?: string
  preserveHostHeader?: boolean
  id: string
  enabled: boolean
  listenHost: string
  listenPort: number
  targetHost: string
  targetPort: number
  tls: boolean
  /** serve TLS on the local listener using the OpenProxyman CA (SNI-based leaf certs) */
  listenTls?: boolean
  /** rewrite the request path before forwarding; regex when true */
  pathRewrite?: { from: string; to: string; regex?: boolean }
}

export interface RewriteAction {
  id: string
  type:
    | 'request-header-set'
    | 'request-header-add'
    | 'request-header-remove'
    | 'request-body-replace'
    | 'request-query-set'
    | 'request-query-remove'
    | 'response-header-set'
    | 'response-header-add'
    | 'response-header-remove'
    | 'response-body-replace'
    | 'response-status'
  headerName?: string
  headerValue?: string
  queryName?: string
  queryValue?: string
  search?: string
  replace?: string
  /** treat `search` as a regular expression */
  regex?: boolean
  /** case-sensitive matching for body replace (default false) */
  caseSensitive?: boolean
  status?: number
  statusMessage?: string
}

export interface RewriteRule {
  id: string
  enabled: boolean
  url: string
  /** url pattern is a regular expression instead of wildcard */
  isRegex?: boolean
  comment?: string
  actions: RewriteAction[]
}

export interface RedirectRule {
  id: string
  enabled: boolean
  url: string
  isRegex?: boolean
  /** 301/302/303/307/308 */
  statusCode: number
  location: string
}

export interface AbortRule {
  id: string
  enabled: boolean
  url: string
  isRegex?: boolean
  /** 'drop' destroys the client connection; 'refuse' answers 502 immediately */
  mode: 'drop' | 'refuse'
}

export interface LatencyCondition {
  name?: string
  profileId?: string
  applySystemWide?: boolean
  id: string
  enabled: boolean
  host?: string
  /** treat `host` as a regular expression */
  hostIsRegex?: boolean
  latencyMs: number
  /** downstream (response) bandwidth cap in bytes/sec */
  bandwidthBytesPerSec?: number
  /** upstream (request) bandwidth cap in bytes/sec */
  requestBandwidthBytesPerSec?: number
  /** random bandwidth fluctuation, percent of the cap (0-90) */
  bandwidthJitterPercent?: number
  jitterMs?: number
  packetLoss?: number
  disconnectAfterMs?: number
  chunkPauseMs?: number
}

export interface ExternalProxyConfig {
  pacUrl?: string
  authentication?: boolean
  enabled: boolean
  host: string
  port: number
  protocol: 'http' | 'https' | 'socks5'
  username?: string
  password?: string
  /** wildcard host[:port] patterns that never use the external proxy */
  bypassList?: string[]
  /** when non-empty, ONLY matching host[:port] patterns use the external proxy */
  includeList?: string[]
  /** always bypass the external proxy for localhost targets */
  alwaysBypassLocalhost?: boolean
}

export interface ClientTLSIdentity {
  port?: number
  enabled?: boolean
  id: string
  host: string
  certPath: string
  keyPath: string
  passphrase?: string
}

export interface BreakpointRule extends RequestRuleMatch {
  name?: string
  graphqlQueryName?: string
  fullMatchingRegex?: boolean
  includeSubpaths?: boolean
  delayResponseMs?: number
  id: string
  enabled: boolean
  url: string
  isRegex?: boolean
  method?: string
  /** which direction to pause */
  scope: 'request' | 'response' | 'both' | 'none'
}

export interface PendingBreakpoint {
  id: string
  transactionId: string
  direction: 'request' | 'response'
  url: string
  method: string
  headers: HeaderEntry[]
  body?: string
  status?: number
  statusMessage?: string
  createdAt: number
}

export interface ScriptEntry extends RequestRuleMatch {
  folderId?: string
  runOnRequest?: boolean
  runOnResponse?: boolean
  runOnWebSocket?: boolean
  mockApi?: boolean
  id: string
  name: string
  enabled: boolean
  /** JS source implementing onBeforeRequest / onBeforeResponse / onConnect */
  code: string
  /** only run for URLs matching this pattern (wildcard or regex) */
  url?: string
  isRegex?: boolean
}

export interface ScriptEnvironment {
  id: string
  name: string
  vars: Record<string, string>
}

/** Access Control modes (Proxyman Tools → Access Control). */
export type AccessControlMode = 'allowAll' | 'disallowAll' | 'allowList' | 'prompt'

export interface AccessControlEntry {
  id: string
  ip: string
  enabled: boolean
}

export interface AccessControlConfig {
  mode: AccessControlMode
  entries: AccessControlEntry[]
}

/** Engine → renderer ask: may this remote IP connect? (prompt mode) */
export interface AccessControlPrompt {
  id: number
  ip: string
}

/** Imported per-host certificate presented during MITM (Certificate window → Custom). */
export interface CustomHostCertificate {
  id: string
  host: string
  /** 0 = accept all ports (Proxyman "Use 0 to accept all ports") */
  port: number
  certPem: string
  keyPem: string
  /** display info */
  subject?: string
  notBefore?: number
  notAfter?: number
}

export interface CustomCertificatesState {
  root: { subject: string; notBefore: number; notAfter: number; fingerprintSha256: string } | null
  hostCerts: CustomHostCertificate[]
}

export interface Rules {
  scriptExecutionMode?: 'first' | 'all'
  sslBypassApps?: string[]
  sslBypassDisabledApps?: string[]
  /** One-time migration to decrypt all domains by default; later choices persist. */
  sslProxyingDefaultsVersion?: 1
  /** master switch for the whole SSL Proxying tool (Proxyman window checkbox); absent = enabled */
  sslProxyingEnabled?: boolean
  sslProxying: SSLProxyRule[]
  sslProxyingApps?: string[]
  sslProxyingWildcard: boolean
  sslBypassHosts: string[]
  sslBypassDisabledHosts?: string[]
  /**
   * Bypass Proxy List: hosts that never go through the proxy (wildcard
   * patterns like *.example.com). Merged into the Windows system-proxy
   * override exclusion list while the system proxy is taken over.
   */
  bypassHosts: string[]
  mapLocal: MapLocalRule[]
  mapRemote: MapRemoteRule[]
  blockAllow: BlockAllowRule[]
  noCache: NoCacheRule[]
  dnsOverride: DNSOverrideRule[]
  reverseProxy: ReverseProxyRule[]
  latency: LatencyCondition[]
  networkProfiles?: Array<{ id: string; name: string; latencyMs: number; bandwidthBytesPerSec?: number; requestBandwidthBytesPerSec?: number; packetLoss?: number }>
  externalProxy: ExternalProxyConfig
  clientTLSIdentities: ClientTLSIdentity[]
  breakpoints: BreakpointRule[]
  scripts: ScriptEntry[]
  scriptFolders?: Array<{ id: string; name: string }>
  rewrite: RewriteRule[]
  redirect: RedirectRule[]
  abort: AbortRule[]
  /** named variable groups for scripting; ctx.environment exposes the active one */
  environments: ScriptEnvironment[]
  activeEnvironmentId?: string
  h2Enabled: boolean
  h2cUpstream: boolean
  /** upgrade https upstreams to HTTP/2 when the server negotiates it (ALPN) */
  h2UpstreamEnabled: boolean
  /** per-tool master switches (CLI `scripting|maplocal|breakpoint on|off`); absent = enabled */
  toolToggles?: Partial<
    Record<'scripting' | 'mapLocal' | 'mapRemote' | 'networkConditions' | 'breakpoint' | 'noCaching' | 'allowList' | 'blockList' | 'reverseProxy' | 'sslProxying', boolean>
  >
  /** remote-device access gating (Tools → Access Control) */
  accessControl?: AccessControlConfig
}

export interface AppSettings {
  mcpEnabled?: boolean
  mcpRedact?: boolean
  captureStorageEnabled?: boolean
  captureDiskLimitMiB?: number
  captureMaxTransactions?: number
  capturePreviewKiB?: number
  panels?: { left: boolean; bottom: boolean; right: boolean; sidebarWidth: number; detailHeight: number; detailWidth: number; split: boolean }
  autoSelectAvailablePort?: boolean
  autoSelectPortAtLaunch?: boolean
  socksAutoSelectPort?: boolean
  httpMode?: 'system' | 'all' | 'localhost'
  analyticsEnabled?: boolean
  crashReportsEnabled?: boolean
  telemetryEndpoint?: string
  adbPath?: string

  listenHost: string
  listenPort: number
  autoOverrideSystemProxy: boolean
  lanProxyEnabled: boolean
  lanAllowedIps: string[]
  bodySizeLimit: number // truncate display beyond
  autoSelectLatest: boolean
  theme: 'light' | 'dark' | 'system'
  keepCommentsOnClear: boolean
  showConnectTunnels: boolean
  fonts: { ui: string; mono: string }
  columns: string[] // visible column ids
  columnWidths?: Record<string, number>
  columnOrder?: string[]
  trafficSort?: { field: string; direction: 'asc' | 'desc' }
  editorDefaults?: { fontFamily: string; fontSize: number; tabSize: number; wordWrap: boolean; minimap: boolean; renderWhitespace: boolean; scrollBeyondLastLine: boolean; useMonospacedFont: boolean; bodyTab: 'body' | 'raw' }
  tlsKeyLogEnabled: boolean
  tlsKeyLogPath?: string
  /** named advanced-filter expressions */
  savedFilters?: SavedFilter[]
  filterRules?: import('./filter-rules').FilterRule[]
  filterLogic?: 'AND' | 'OR'
  /** last advanced-filter expression (restored at startup) */
  lastFilterText?: string
  /** UI language */
  language?: 'en' | 'zh'
  /** optional manifest URL for update checks ({version, url}); empty disables */
  updateManifestUrl?: string
  /** custom traffic-table columns showing a request/response header value */
  customHeaderColumns?: CustomHeaderColumns
  /** inbound SOCKS5 listener (CONNECT only, no auth) */
  socksEnabled?: boolean
  /** inbound SOCKS5 port (default 8889) */
  socksPort?: number
  /** user-defined body previewer tabs (Tools -> Customize Previewer Tab) */
  userCustomTabs?: UserCustomTabDef[]
  /** traffic-table font preference in px (10-30); row height = value + 20 (upstream mapping) */
  tableFontSize?: number
  /** start engine recording at launch (Proxyman default is paused) */
  autoStartRecording?: boolean
  contentLayout?: 'horizontal' | 'vertical'
  truncationStyle?: 'head' | 'tail'
  stayOnTop?: boolean
  showQuitAlert?: boolean
  restorePreviousProxy?: boolean
  use24HourTime?: boolean
  displayFullTime?: boolean
  autoCleanupMemory?: boolean
  showResourceUsage?: boolean
  showUpdateNotification?: boolean
  appendToolHeaders?: boolean
  curlShell?: 'bash' | 'powershell'
  curlIncludeProxy?: boolean
  requestTimeoutSeconds?: number
  mapLocalDirectory?: string
  mapLocalDelayMs?: number
  leafCertificateValidityDays?: number
  outboundProxy?: {
    enabled: boolean
    protocol: 'http' | 'https'
    host: string
    port: number
    authentication: boolean
    username: string
    password: string
  }
}

export interface CustomColumnDef {
  /** header name (displayed as-is, matched case-insensitively) */
  key: string
  enabled: boolean
}

export interface CustomHeaderColumns {
  request: CustomColumnDef[]
  response: CustomColumnDef[]
}

export interface SavedFilter {
  id: string
  name: string
  expr: string
}

export interface AppSummary {
  processName: string
  displayName?: string
  icon?: string
  count: number
}

export interface DomainSummary {
  host: string
  count: number
}

export interface ExportedSession {
  version: number
  createdAt: number
  transactions: Transaction[]
}

export interface CertificateInfo {
  validNameEncoding?: boolean
  subject: string
  issuer: string
  serial: string
  validFrom: number
  validTo: number
  fingerprintSha256: string
  installed: boolean
  trusted: boolean
  pemPath: string
}

/* ------------------------------------------------------------------ */
/* Protocol messages                                                   */
/* ------------------------------------------------------------------ */

export interface EngineEventMap {
  'engine:cleanup': { count: number }
  'engine:status': EngineStatus
  'engine:rows': TrafficRow[] // batched new/updated rows
  'engine:clients': { pid?: number; processName: string; displayName?: string; icon?: string }[]
  'engine:removed': string[] // ids cleared
  'engine:reset': void
  'engine:breakpoint': PendingBreakpoint
  'engine:log': { level: 'info' | 'warn' | 'error'; message: string }
}

export interface EngineCommandMap {
  'engine:scriptResetState': void
  'engine:pacResolved': { id: number; result?: string; error?: string }
  'engine:composeCancel': { composeId: string }
  'engine:regenerateCertificate': void
  'engine:start': { port?: number; host?: string }
  'engine:stop': void
  'engine:recording': boolean
  'engine:clear': { keepComments: boolean }
  'engine:rules': Rules
  'engine:settings': AppSettings
  'engine:getDetail': { id: string; fullBodies?: boolean | 'request' }
  'engine:listFlows': void
  'engine:closeWebSocket': { id: string }
  'engine:getDetailUpdate': { id: string; version?: number }
  'engine:breakpointResolve': {
    pendingId: string
    action: 'drop' | 'execute' | 'refuse'
    headers?: HeaderEntry[]
    body?: string
    status?: number
    statusMessage?: string
    /** replacement request URL (scheme://host[:port]/path); request direction only */
    url?: string
    /** replacement request method; request direction only */
    method?: string
  }
  'engine:addComment': { id: string; comment?: string }
  'engine:setHighlight': { id: string; color?: number }
  'engine:setStrike': { id: string; strike: boolean }
  'engine:setPinned': { id: string; pinned: boolean }
  'engine:setSaved': { id: string; saved: boolean }
  'engine:repeat': { id: string; times: number; intervalMs?: number; concurrency?: number }
  'engine:composeExecute': {
    method: string
    url: string
    headers: HeaderEntry[]
    /** UTF-8 body (legacy convenience) */
    body?: string
    /** raw body bytes, base64 (preferred; binary-safe) */
    bodyBase64?: string
    useProxy: boolean
    /** abort the request after this many ms (compose timeout) */
    timeoutMs?: number
  }
  'engine:exportHar': { ids: string[] | 'all' }
  'engine:importHar': { path: string }
  'engine:saveSession': { path: string }
  'engine:openSession': { path: string }
  'engine:dnsFlush': void
  'engine:delete': { id: string }
  /** engine-side filter search: body / header.<name> / query.<name> clauses */
  'engine:filterSearch': { clauses: { field: string; op: string; value: string }[] }
}

/* ------------------------------------------------------------------ */
/* Engine request/reply result fields                                  */
/* ------------------------------------------------------------------ */

/** One engine-side filter-search clause result ("engine:filterSearch" reply). */
export interface EngineFilterSearchHit {
  /** clause identity (JSON of the {field, op, value} clause) */
  key: string
  /** transaction ids matching the clause */
  ids: string[]
}

/**
 * Reply payload field for each engine command that answers a request()
 * (the engine posts the reply back carrying the request's `requestId`).
 * Table-driven replacement for engine-host's former guess chain
 * (`msg.transaction ?? msg.detail ?? msg.results ?? msg.transactions`):
 * engine-host.request() reads the reply payload from the field declared
 * here. The wire format is unchanged — engine/index.ts keeps posting its
 * per-command reply shapes (E2E suites assert them). Fire-and-forget
 * commands that never reply (e.g. `customCerts`) must NOT be listed;
 * tests/unit/ipc-contract.test.ts asserts every requestId-replying engine
 * command has an entry here.
 */
export const ENGINE_RESULT_KEY = {
  listFlows:'transactions',
  closeWebSocket:'result',
  scriptResetState: 'result',
  regenerateCertificate: 'result',
  getDetail: 'transaction',
  getDetailUpdate: 'update',
  compose: 'transaction',
  filterSearch: 'results',
  exportLogFlows: 'transactions',
  start: 'result',
  stop: 'result'
} as const

/** Commands that resolve an engine-host.request() with a declared result field. */
export type EngineResultCommand = keyof typeof ENGINE_RESULT_KEY

/** Typed result payload per command, for typed request() call sites. */
export interface EngineResultPayloads {
  listFlows:Transaction[]
  closeWebSocket:{closed:boolean}
  scriptResetState: { ok: boolean; error?: string }
  regenerateCertificate: { pem?: string; error?: string }
  getDetail: Transaction | null
  getDetailUpdate: { version: number; transaction?: Transaction | null } | null
  compose: Transaction | null
  filterSearch: EngineFilterSearchHit[]
  exportLogFlows: Transaction[]
  start: { ok: boolean; error?: string }
  stop: { ok: boolean; error?: string }
}
