import { randomUUID } from 'node:crypto'
import type { AppSettings, PendingBreakpoint, Rules, Transaction } from '../shared/protocol'
import type { McpDispatcher, McpTool } from './mcp-server'

type Args = Record<string, unknown>
export interface McpToolDependencies {
  engine: { request<T>(message: Args): Promise<T>; send(message: Args): void; lastStatus: unknown }
  getRules(): Rules; applyRules(rules: Rules): Promise<void>
  getSettings(): AppSettings; applySettings(settings: AppSettings): Promise<void>
  ensureEngine(): Promise<void>; startProxy(): Promise<unknown>; stopProxy(): Promise<unknown>
  pendingBreakpoints(): PendingBreakpoint[]
  certificateInfo(): Promise<unknown>; installCertificate(): Promise<unknown>; uninstallCertificate(): Promise<unknown>
  cli(command: string, params: Args): Promise<unknown>
  terminalCommand(shell: 'powershell' | 'bash'): Promise<unknown>; launchTerminal(shell: 'powershell' | 'bash'): Promise<unknown>; launchElectron(file: string): Promise<unknown>
  version(): string; quit(): Promise<void>
}
const string = (args: Args, key: string, optional = false): string => { const value = args[key]; if (optional && (value === undefined || value === '')) return ''; if (typeof value !== 'string' || !value.trim()) throw Error(`${key} must be a non-empty string`); return value }
const object = (value: unknown, name: string): Args => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${name} must be an object`); return value as Args }
const integer = (value: unknown, fallback: number, max: number): number => { if (value === undefined) return fallback; if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > max) throw Error(`Expected an integer between 0 and ${max}`); return Number(value) }
const sensitive = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token|password|passwd|pwd|passphrase|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?key|gistToken|gistTokenEncrypted)$/i

function redactEncodedPayload(value: string): string {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return value
  try {
    const bytes = Buffer.from(value, 'base64')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    let safe: string
    try { safe = JSON.stringify(redactMcpValue(JSON.parse(text))) }
    catch {
      if (!/^[^=&\s]+=[\s\S]*(?:&|$)/.test(text)) return value
      const form = new URLSearchParams(text)
      for (const name of form.keys()) if (sensitive.test(name)) form.set(name, '[REDACTED]')
      safe = form.toString()
    }
    return Buffer.from(safe).toString('base64')
  } catch { return value }
}

/** Keep the MCP preview independent of exports. Redaction never modifies the
 * capture store or a user's original export. Query/body key redaction is
 * conservative; arbitrary free text cannot be classified as credential-free. */
export function redactMcpValue(value: unknown, key = ''): unknown {
  if (sensitive.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map(item => redactMcpValue(item))
  if (value && typeof value === 'object') {
    const named = value as { name?: unknown }
    return Object.fromEntries(Object.entries(value).filter(([name]) => !/^(?:clientPath|executablePath)$/.test(name)).map(([name, part]) => [name,
      name === 'value' && typeof named.name === 'string' && sensitive.test(named.name) ? '[REDACTED]' : redactMcpValue(part, name)]))
  }
  if (typeof value === 'string' && /^(url|path|fullPath)$/i.test(key)) {
    try { const url = new URL(value, 'http://mcp.invalid'); for (const name of url.searchParams.keys()) if (sensitive.test(name)) url.searchParams.set(name, '[REDACTED]'); if (url.username || url.password) { url.username = ''; url.password = '' } return /^(?:https?|wss?):\/\//i.test(value) ? url.href : url.pathname + url.search } catch { return value }
  }
  if (typeof value === 'string' && ['body', 'data', 'payload'].includes(key)) return redactEncodedPayload(value)
  return value
}

const RULE_KEYS = { map_local: 'mapLocal', map_remote: 'mapRemote', breakpoint: 'breakpoints', scripting: 'scripts', block_list: 'blockAllow', allow_list: 'blockAllow', network_condition: 'latency', dns_spoofing: 'dnsOverride', reverse_proxy: 'reverseProxy', rewrite: 'rewrite', redirect: 'redirect', abort: 'abort' } as const
type RuleKind = keyof typeof RULE_KEYS
const ruleKinds = Object.keys(RULE_KEYS)
function ruleKey(type: unknown): (typeof RULE_KEYS)[RuleKind] { if (typeof type !== 'string' || !(type in RULE_KEYS)) throw Error(`type must be one of ${ruleKinds.join(', ')}`); return RULE_KEYS[type as RuleKind] }
function arrayRules(rules: Rules, type: unknown): Args[] { return rules[ruleKey(type)] as unknown as Args[] }
const property = { type: 'string' }
const schema = (properties: Args = {}, required: string[] = []): Args => ({ type: 'object', properties, required, additionalProperties: false })
const tool = (name: string, description: string, properties: Args = {}, required: string[] = [], readOnly = true): McpTool => ({ name, description, inputSchema: schema(properties, required), annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: !readOnly } })

function validateRule(type: string, value: Args): void {
  if (typeof value.enabled !== 'boolean') throw Error('Rule enabled must be boolean')
  if (type === 'scripting') { if (typeof value.code !== 'string' || !value.code.trim()) throw Error('A scripting rule needs JavaScript code') }
  if (['map_local', 'map_remote', 'breakpoint', 'scripting', 'block_list', 'allow_list', 'rewrite', 'redirect', 'abort'].includes(type) && typeof value.url !== 'string') throw Error('A URL matching pattern is required')
  if (type === 'map_remote' && !value.targetUrl && !value.target) throw Error('Map Remote requires targetUrl or target components')
  if (type === 'map_local' && !value.filePath && !value.responseMessage) throw Error('Map Local requires filePath or responseMessage')
  if (type === 'dns_spoofing' && (!value.host || !value.ip)) throw Error('DNS Spoofing requires host and ip')
  if (type === 'reverse_proxy' && (!value.listenPort || !value.targetHost || !value.targetPort)) throw Error('Reverse Proxy requires listenPort, targetHost and targetPort')
  if (value.method !== undefined && typeof value.method !== 'string') throw Error('method must be a string')
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw Error('enabled must be boolean')
}

export function createMcpDispatcher(deps: McpToolDependencies): McpDispatcher {
  const definitions: McpTool[] = [
    tool('get_version', 'Read the application version.'), tool('get_proxy_status', 'Read listener and recording status.'),
    tool('get_flows', 'List captured requests without body payloads; filter host, method and status.', { host_filter: property, method_filter: property, status_filter: { type: 'integer' }, limit: { type: 'integer', minimum: 1, maximum: 500 }, offset: { type: 'integer', minimum: 0 } }),
    tool('get_flow_detail', 'Read a captured request including bounded body previews. Set max_body_bytes for the preview limit.', { flow_id: property, max_body_bytes: { type: 'integer', minimum: 0, maximum: 1048576 } }, ['flow_id']),
    tool('get_traffic_overview', 'Read counts, status codes, domains and total transferred bytes.'),
    tool('list_rules', 'List debugging rules, optionally by type.', { type: { type: 'string', enum: ruleKinds } }),
    tool('create_rule', 'Create a debugging rule. Rule fields use the application rule model.', { type: { type: 'string', enum: ruleKinds }, rule: { type: 'object' } }, ['type', 'rule'], false),
    tool('update_rule', 'Patch an existing rule without changing its ID.', { type: { type: 'string', enum: ruleKinds }, rule_id: property, patch: { type: 'object' } }, ['type', 'rule_id', 'patch'], false),
    tool('delete_rule', 'Delete a debugging rule.', { type: { type: 'string', enum: ruleKinds }, rule_id: property }, ['type', 'rule_id'], false),
    tool('toggle_rule', 'Enable or disable a rule.', { type: { type: 'string', enum: ruleKinds }, rule_id: property, enabled: { type: 'boolean' } }, ['type', 'rule_id', 'enabled'], false),
    tool('get_settings', 'Read settings with credentials redacted.'), tool('update_settings', 'Apply application settings. Listener changes require stop/start.', { patch: { type: 'object' } }, ['patch'], false),
    tool('start_proxy', 'Start the local listener without changing the system proxy.', {}, [], false), tool('stop_proxy', 'Stop listeners and restore a system proxy previously taken over by the app.', {}, [], false),
    tool('set_system_proxy', 'Enable or restore Windows system proxy settings.', { enabled: { type: 'boolean' } }, ['enabled'], false),
    tool('toggle_recording', 'Enable or pause capture recording.', { enabled: { type: 'boolean' } }, ['enabled'], false),
    tool('clear_session', 'Clear captured requests.', {}, [], false),
    tool('get_ssl_proxying_list', 'Read SSL includes, excludes and app rules.'),
    tool('toggle_ssl_proxying_domain', 'Add or remove a host SSL decryption rule.', { host: property, enabled: { type: 'boolean' }, port: { type: 'integer', minimum: 1, maximum: 65535 } }, ['host', 'enabled'], false),
    tool('list_pending_breakpoints', 'List requests and responses currently paused at breakpoints.'),
    tool('resolve_breakpoint', 'Continue, drop or refuse an actual pending breakpoint. Body replacements use base64.', { pending_id: property, action: { type: 'string', enum: ['execute', 'drop', 'refuse'] }, headers: { type: 'array', items: { type: 'object' } }, body: property, url: property, method: property, status: { type: 'integer', minimum: 100, maximum: 599 } }, ['pending_id', 'action'], false),
    tool('compose_request', 'Send an HTTP request through the debugging engine.', { method: property, url: property, headers: { type: 'array', items: { type: 'object' } }, body: property, body_base64: property, timeout_ms: { type: 'integer', minimum: 1, maximum: 300000 }, follow_redirects: { type: 'boolean' } }, ['url'], false),
    tool('repeat_request', 'Repeat a captured request a bounded number of times.', { flow_id: property, times: { type: 'integer', minimum: 1, maximum: 1000 } }, ['flow_id'], false),
    tool('list_websocket_sessions', 'List captured WebSocket sessions.'), tool('get_websocket_messages', 'Read messages from a captured WebSocket session.', { flow_id: property, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500 } }, ['flow_id']),
    tool('close_websocket_session', 'Close a live WebSocket session and its peer connection.', { flow_id: property }, ['flow_id'], false),
    tool('get_certificate_status', 'Read CA information without installing it.'), tool('install_certificate', 'Install and trust this proxy CA for the current Windows user.', {}, [], false), tool('uninstall_certificate', 'Remove this proxy CA from the current user trust store.', {}, [], false),
    tool('export_log', 'Export captured traffic to an explicit file or directory.', { output: property, format: { type: 'string', enum: ['har', 'proxymanlogv2', 'raw'] }, domains: { type: 'array', items: property }, since: { type: 'integer' } }, ['output'], false),
    tool('get_terminal_manual_command', 'Get commands containing the real proxy URL and CA path.', { shell: { type: 'string', enum: ['powershell', 'bash'] } }),
    tool('inject_terminal', 'Open an interactive terminal configured for this proxy session.', { shell: { type: 'string', enum: ['powershell', 'bash'] } }, [], false),
    tool('inject_electron', 'Launch an explicitly selected Electron executable with proxy and CA settings.', { app_path: property }, ['app_path'], false),
    tool('quit_proxyman', 'Quit cleanly after restoring a proxy configuration owned by the app.', {}, [], false)
  ]
  const flows = async (): Promise<Transaction[]> => { await deps.ensureEngine(); return await deps.engine.request<Transaction[]>({ type: 'listFlows' }) ?? [] }
  const detail = async (id: string): Promise<Transaction> => { await deps.ensureEngine(); const flow = await deps.engine.request<Transaction | null>({ type: 'getDetail', id }); if (!flow) throw Error(`Flow not found: ${id}`); return flow }
  const mutateRule = async (name: string, args: Args): Promise<unknown> => {
    const rules = deps.getRules(), key = ruleKey(args.type), rows = arrayRules(rules, args.type)
    if (name === 'create_rule') {
      const input = object(args.rule, 'rule'), kind = String(args.type)
      const rule: Args = { enabled: true, ...input, id: 'mcp-' + randomUUID() }
      if (kind === 'block_list' || kind === 'allow_list') rule.kind = kind === 'block_list' ? 'block' : 'allow'
      if (kind === 'breakpoint') rule.scope ??= 'both'
      if (kind === 'scripting') rule.name ??= 'MCP Script'
      if (kind === 'network_condition') rule.latencyMs ??= 0
      validateRule(kind, rule); await deps.applyRules({ ...rules, [key]: [...rows, rule] }); return { rule }
    }
    const id = string(args, 'rule_id'), index = rows.findIndex(rule => rule.id === id)
    if (index < 0) throw Error(`Rule not found: ${id}`)
    if (name === 'delete_rule') { await deps.applyRules({ ...rules, [key]: rows.filter(rule => rule.id !== id) }); return { deleted: id } }
    const patch = name === 'toggle_rule' ? { enabled: args.enabled } : object(args.patch, 'patch')
    const rule = { ...rows[index], ...patch, id }; validateRule(String(args.type), rule)
    await deps.applyRules({ ...rules, [key]: rows.map((value, i) => i === index ? rule : value) }); return { rule }
  }
  async function execute(name: string, args: Args): Promise<unknown> {
    switch (name) {
      case 'get_version': return { version: deps.version() }
      case 'get_proxy_status': return deps.engine.lastStatus ?? { listening: false, recording: false }
      case 'start_proxy': return deps.startProxy()
      case 'stop_proxy': return deps.stopProxy()
      case 'get_flows': {
        const selected = (await flows()).filter(flow => (!args.host_filter || flow.request.host.toLowerCase().includes(string(args, 'host_filter').toLowerCase())) && (!args.method_filter || flow.request.method.toUpperCase() === string(args, 'method_filter').toUpperCase()) && (args.status_filter === undefined || flow.response?.status === args.status_filter))
        const offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER), limit = integer(args.limit, 50, 500)
        return { total: selected.length, offset, flows: selected.slice(offset, offset + limit).map(({ request, response, wsFrames: _ws, grpcMessages: _grpc, ...rest }) => { const { body: _rb, ...req } = request; const { body: _sb, ...res } = response ?? {}; return { ...rest, request: req, response: response ? res : undefined } }) }
      }
      case 'get_flow_detail': {
        const flow = structuredClone(await detail(string(args, 'flow_id'))), max = integer(args.max_body_bytes, 65536, 1048576), bodyPreview: Args = {}
        for (const side of ['request', 'response'] as const) { const part = flow[side]; if (part?.body) { const bytes = Buffer.from(part.body, 'base64'); if (bytes.length > max) { part.body = bytes.subarray(0, max).toString('base64'); bodyPreview[side] = { truncated: true, captured_bytes: bytes.length, returned_bytes: max } } } }
        return { flow, body_preview: bodyPreview }
      }
      case 'get_traffic_overview': { const all = await flows(), statuses: Args = {}, domains: Args = {}; let bytes = 0; for (const flow of all) { const status = String(flow.response?.status ?? 0); statuses[status] = Number(statuses[status] ?? 0) + 1; domains[flow.request.host] = Number(domains[flow.request.host] ?? 0) + 1; bytes += flow.request.bodySize + (flow.response?.bodySize ?? 0) } return { requests: all.length, bytes, statuses, domains } }
      case 'list_rules': return args.type ? { type: args.type, rules: arrayRules(deps.getRules(), args.type) } : { rules: Object.fromEntries(ruleKinds.map(kind => [kind, arrayRules(deps.getRules(), kind).filter(rule => !['block_list', 'allow_list'].includes(kind) || rule.kind === (kind === 'block_list' ? 'block' : 'allow'))])) }
      case 'create_rule': case 'update_rule': case 'delete_rule': case 'toggle_rule': return mutateRule(name, args)
      case 'get_settings': return redactMcpValue(deps.getSettings())
      case 'update_settings': {
        const patch = object(args.patch, 'patch'), current = deps.getSettings()
        for (const key of Object.keys(patch)) { if (!(key in current) && !['mcpEnabled', 'mcpRedact', 'socksEnabled', 'socksPort', 'tlsKeyLogPath', 'mapLocalDelayMs', 'requestTimeoutSeconds'].includes(key)) throw Error(`Unknown setting: ${key}`); const before = current[key as keyof AppSettings]; if (before !== undefined && typeof before !== typeof patch[key]) throw Error(`Invalid value type for setting ${key}`) }
        if (patch.listenPort !== undefined && (!Number.isInteger(patch.listenPort) || Number(patch.listenPort) < 1 || Number(patch.listenPort) > 65535)) throw Error('Invalid proxy port')
        await deps.applySettings({ ...current, ...patch }); return { settings: redactMcpValue(deps.getSettings()) }
      }
      case 'set_system_proxy': if (typeof args.enabled !== 'boolean') throw Error('enabled must be boolean'); return deps.cli('set_system_proxy', { enabled: args.enabled })
      case 'clear_session': return deps.cli('clear_session', {})
      case 'toggle_recording': if (typeof args.enabled !== 'boolean') throw Error('enabled must be boolean'); await deps.ensureEngine(); deps.engine.send({ type: 'recording', on: args.enabled }); return { recording: args.enabled }
      case 'get_ssl_proxying_list': { const rules = deps.getRules(); return { entries: rules.sslProxying, excluded_hosts: rules.sslBypassHosts, included_apps: rules.sslProxyingApps, excluded_apps: rules.sslBypassApps, disabled_excluded_apps: rules.sslBypassDisabledApps, wildcard: rules.sslProxyingWildcard, enabled: rules.sslProxyingEnabled !== false } }
      case 'toggle_ssl_proxying_domain': { const host = string(args, 'host'); if (typeof args.enabled !== 'boolean' || /[\s\/:?#]/.test(host)) throw Error('Use a host-only matching pattern and boolean enabled'); const rules = deps.getRules(), port = args.port === undefined ? undefined : integer(args.port, 443, 65535); const entries = rules.sslProxying.filter(entry => !(entry.host === host && entry.port === port)); if (args.enabled) entries.push({ host, port, enabled: true }); await deps.applyRules({ ...rules, sslProxying: entries }); return { host, enabled: args.enabled } }
      case 'list_pending_breakpoints': { const pending = []; for (const item of deps.pendingBreakpoints()) { try { const flow = await detail(item.transactionId); if (flow.state === 'breakpoint') pending.push(item) } catch { /* removed flow */ } } return { pending } }
      case 'resolve_breakpoint': { const pendingId = string(args, 'pending_id'); if (!['execute', 'drop', 'refuse'].includes(String(args.action))) throw Error('Invalid breakpoint action'); const pending = deps.pendingBreakpoints().find(item => item.id === pendingId); if (!pending || (await detail(pending.transactionId)).state !== 'breakpoint') throw Error('Breakpoint is no longer pending'); deps.engine.send({ type: 'breakpointResolve', ...args, pendingId }); return { resolved: pendingId, action: args.action } }
      case 'compose_request': { const url = string(args, 'url'); if (!['http:', 'https:'].includes(new URL(url).protocol)) throw Error('HTTP or HTTPS URL required'); await deps.ensureEngine(); return { flow: await deps.engine.request({ type: 'compose', method: String(args.method ?? 'GET').toUpperCase(), url, headers: Array.isArray(args.headers) ? args.headers : [], body: args.body, bodyBase64: args.body_base64, timeoutMs: integer(args.timeout_ms, 30000, 300000), followRedirects: args.follow_redirects === true }) } }
      case 'repeat_request': { const flow = await detail(string(args, 'flow_id')), times = integer(args.times, 1, 1000); if (times < 1) throw Error('times must be positive'); deps.engine.send({ type: 'repeat', id: flow.id, times }); return { queued: times, flow_id: flow.id } }
      case 'list_websocket_sessions': return { sessions: (await flows()).filter(flow => flow.request.scheme === 'ws' || flow.request.scheme === 'wss' || flow.wsFrames).map(flow => ({ flow_id: flow.id, host: flow.request.host, path: flow.request.path, state: flow.state, message_count: (flow as Transaction & { wsMessageCount?: number }).wsMessageCount ?? flow.wsFrames?.length ?? 0 })) }
      case 'get_websocket_messages': { const messages = (await detail(string(args, 'flow_id'))).wsFrames ?? [], offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER), limit = integer(args.limit, 100, 500); return { total: messages.length, offset, messages: messages.slice(offset, offset + limit) } }
      case 'close_websocket_session': { await detail(string(args, 'flow_id')); const result = await deps.engine.request<{ closed: boolean; error?: string }>({ type: 'closeWebSocket', id: args.flow_id }); if (!result?.closed) throw Error(result?.error ?? 'No live WebSocket for this flow'); return result }
      case 'get_certificate_status': return deps.certificateInfo()
      case 'install_certificate': return deps.installCertificate()
      case 'uninstall_certificate': return deps.uninstallCertificate()
      case 'export_log': return deps.cli('export_log', { ...args, output: string(args, 'output') })
      case 'get_terminal_manual_command': return deps.terminalCommand(args.shell === 'bash' ? 'bash' : 'powershell')
      case 'inject_terminal': return deps.launchTerminal(args.shell === 'bash' ? 'bash' : 'powershell')
      case 'inject_electron': return deps.launchElectron(string(args, 'app_path'))
      case 'quit_proxyman': setTimeout(() => { void deps.quit() }, 150); return { quitting: true }
      default: throw Error(`Unknown tool: ${name}`)
    }
  }
  return { tools: definitions, async call(name, args) { const def = definitions.find(item => item.name === name); if (!def) throw Error(`Unknown tool: ${name}`); const required = def.inputSchema.required as string[]; for (const field of required) if (args[field] === undefined) throw Error(`Missing required argument: ${field}`); const allowed = Object.keys(def.inputSchema.properties as Args); for (const key of Object.keys(args)) if (!allowed.includes(key)) throw Error(`Unknown argument: ${key}`); const result = await execute(name, args); return deps.getSettings().mcpRedact !== false ? redactMcpValue(result) : result } }
}
