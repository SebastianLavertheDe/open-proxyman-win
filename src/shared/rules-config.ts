// Pure adapters for Proxyman's CLI envelope, per-tool settings and our legacy
// flat configuration. Imported nodes are flattened in source order; disabled
// ancestors disable their descendants instead of silently activating them.
import type { Rules } from './protocol'

type Obj = Record<string, unknown>
export type ConfigTarget = 'all' | 'scripting' | 'sslProxyingList' | 'mapLocal' | 'mapRemote' | 'blockList' | 'allowList' | 'noCaching' | 'breakpoint' | 'networkConditions' | 'dnsOverride' | 'reverseProxy' | 'externalProxy' | 'rewrite' | 'redirect' | 'abort' | 'clientTLS'
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {}
const text = (v: unknown, fallback = ''): string => typeof v === 'string' ? v : fallback
const number = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined
const enabled = (v: Obj): boolean => v.enabled !== false && v.isEnabled !== false
const owns = (v: Obj, key: string): boolean => Object.prototype.hasOwnProperty.call(v, key)
const id = (v: Obj, scope: string, index: number): string => text(v.id) || `${scope}-${index}-${text(v.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`
const ARRAY_FIELDS = ['scripts', 'sslProxying', 'mapLocal', 'mapRemote', 'blockAllow', 'noCache', 'breakpoints', 'latency', 'dnsOverride', 'reverseProxy', 'rewrite', 'redirect', 'abort', 'clientTLSIdentities', 'environments', 'scriptFolders', 'networkProfiles'] as const

function method(v: unknown): string | undefined {
  if (typeof v === 'string') return ['ANY', '*', ''].includes(v.toUpperCase()) ? undefined : v.toUpperCase()
  const m = obj(v), exact = obj(m.exactHTTPMethod), list = Array.isArray(m.exact) ? m.exact : []
  const name = text(exact.name) || text(obj(list[0]).name)
  return name ? name.toUpperCase() : undefined
}
function regex(v: Obj): boolean {
  if (typeof v.isRegex === 'boolean') return v.isRegex
  return /regex/i.test(text(v.regex) || text(obj(v.regex).matchingMode))
}
function match(v: Obj): Obj {
  return {
    url: text(v.url) || text(v.mapFromURL) || '*', isRegex: regex(v), method: method(v.method),
    graphqlQueryName: text(v.graphqlQueryName) || text(v.graphQLQueryName) || undefined,
    includeSubpaths: typeof v.includeSubpaths === 'boolean' ? v.includeSubpaths : v.isIncludingPaths === true
  }
}

interface Flat { value: Obj; enabled: boolean; folder?: string; folderId?: string }
function flatten(rows: unknown[], ancestors = true, names: string[] = [], folderId?: string, out: Flat[] = []): Flat[] {
  rows.forEach((raw) => {
    const n = obj(raw), active = ancestors && enabled(n), children = Array.isArray(n.children) ? n.children : []
    const folder = /folder/i.test(text(n.ruleType)) || (!n.entry && children.length > 0)
    const nextNames = folder && text(n.name) ? [...names, text(n.name)] : names
    const nextFolder = folder ? text(n.id) || folderId : folderId
    if (n.entry && typeof n.entry === 'object') out.push({ value: obj(n.entry), enabled: active && enabled(obj(n.entry)), folder: names.join(' / ') || undefined, folderId })
    else if (!folder && (n.url !== undefined || n.mapFromURL !== undefined || n.host !== undefined || n.name !== undefined)) out.push({ value: n, enabled: active, folder: names.join(' / ') || undefined, folderId })
    if (children.length) flatten(children, active, nextNames, nextFolder, out)
  })
  return out
}

function rows(value: unknown): Flat[] | undefined {
  if (Array.isArray(value)) return flatten(value)
  const v = obj(value), list = Array.isArray(v.nodes) ? v.nodes : Array.isArray(v.entries) ? v.entries : undefined
  return list ? flatten(list) : undefined
}

function adapt(field: string, list: Flat[]): unknown[] {
  return list.map(({ value: v, enabled: active, folder, folderId }, i) => {
    const base = { ...v, ...match(v), id: id(v, field, i), enabled: active, name: text(v.name) || undefined }
    switch (field) {
      case 'mapLocal': {
        const local = obj(v.localFile)
        return { ...base, folder: text(v.folder) || folder, filePath: text(v.filePath) || text(local.path), isDirectory: v.isDirectory === true || local.isDirectory === true || /folder/i.test(text(obj(v.fileStatus).status)), responseMessage: typeof v.responseMessage === 'string' ? v.responseMessage : undefined }
      }
      case 'mapRemote': {
        const target = obj(v.target), native = obj(v.toURLComponent)
        const component = (key: string): string | undefined => {
          const value = native[key], r = obj(value)
          return text(value) || text(r.value) || text(r.groupMatching) || text(r.text) || undefined
        }
        return { ...base, targetUrl: text(v.targetUrl), target: Object.keys(target).length ? target : { protocol: component('scheme'), host: component('host'), port: number(component('port')), path: component('path'), query: component('query') }, preserveHostHeader: v.preserveHostHeader === true }
      }
      case 'breakpoints': {
        const request = v.isRequestEnabled ?? v.isRequestEnable ?? v.isEnableRequest ?? v.requestEnabled
        const response = v.isResponseEnabled ?? v.isResponseEnable ?? v.isEnableResponse ?? v.responseEnabled
        const scope = ['request', 'response', 'both', 'none'].includes(text(v.scope)) ? v.scope : request && response ? 'both' : response ? 'response' : request === false ? 'none' : 'request'
        return { ...base, scope }
      }
      case 'scripts': return { ...base, folderId: text(v.folderId) || folderId, code: text(v.code) || text(v.fileContent), runOnRequest: v.runOnRequest ?? v.isEnableRequest ?? true, runOnResponse: v.runOnResponse ?? v.isEnableResponse ?? true, runOnWebSocket: v.runOnWebSocket ?? v.isModifyWebSocketMessages ?? false, mockApi: v.mockApi ?? v.isMockResponse ?? false }
      case 'latency': {
        const p = obj(v.networkProfile), bytesPerSecond = (n: unknown): number | undefined => { const value = number(n); return value === undefined || value <= 0 ? undefined : value * 1_000_000 / 8 }
        return { ...base, host: text(v.host) || text(v.url) || undefined, latencyMs: number(v.latencyMs) ?? number(p.delay) ?? number(p.delayMilliseconds) ?? 0, bandwidthBytesPerSec: number(v.bandwidthBytesPerSec) ?? bytesPerSecond(p.downloadBandwidth), requestBandwidthBytesPerSec: number(v.requestBandwidthBytesPerSec) ?? bytesPerSecond(p.uploadBandwidth), packetLoss: number(v.packetLoss) ?? number(p.packetLoss) }
      }
      case 'blockAllow': {
        const action = text(v.action) || text(v.blockAction)
        return { ...base, kind: v.kind === 'allow' ? 'allow' : 'block', action: /hideonly|^hide$|hide_only/i.test(action) ? 'hideOnly' : /block.*hide/i.test(action) ? 'hide' : 'display' }
      }
      default: return base
    }
  })
}

/** Decode only fields present in input. Empty arrays are meaningful overrides. */
export function decodeRulesConfig(value: unknown, target: ConfigTarget = 'all'): Partial<Rules> | null {
  const envelope = obj(value)
  let data = obj(envelope.rules ?? value)
  if (Array.isArray(value)) {
    const field = target === 'scripting' ? 'scripts' : target === 'breakpoint' ? 'breakpoints' : target === 'networkConditions' ? 'latency' : target === 'blockList' || target === 'allowList' ? 'blockAllow' : target
    if (target === 'all') return null
    data = { [field]: value }
  }
  const patch: Obj = {}
  // Our flat settings contain extra tools not present in the original envelope.
  for (const key of ARRAY_FIELDS) if (Array.isArray(data[key])) patch[key] = data[key]
  for (const key of ['scriptExecutionMode', 'sslProxyingWildcard', 'sslProxyingEnabled', 'sslBypassHosts', 'sslBypassDisabledHosts', 'sslProxyingApps', 'sslBypassApps', 'sslBypassDisabledApps', 'bypassHosts', 'externalProxy', 'activeEnvironmentId', 'scriptAssets', 'h2Enabled', 'h2cUpstream', 'h2UpstreamEnabled']) if (owns(data, key)) patch[key] = data[key]
  const toggles: Obj = { ...obj(data.toolToggles) }
  const wrappers: [string, string, string][] = [['mapLocal','mapLocal','mapLocal'], ['mapRemote','mapRemote','mapRemote'], ['breakpoint','breakpoints','breakpoint'], ['scripting','scripts','scripting'], ['networkConditions','latency','networkConditions'], ['reverseProxy','reverseProxy','reverseProxy']]
  for (const [source, field, toggle] of wrappers) {
    const raw = owns(data, source) ? data[source] : data[field]
    const entries = rows(raw)
    if (entries) patch[field] = adapt(field, entries)
    const wrapper = obj(raw)
    if (typeof wrapper.isEnabled === 'boolean') toggles[toggle] = wrapper.isEnabled
  }
  if (Array.isArray(data.scripts) && !owns(data, 'scripting')) patch.scripts = adapt('scripts', flatten(data.scripts))
  if (Array.isArray(data.breakpoints) && !owns(data, 'breakpoint')) patch.breakpoints = adapt('breakpoints', flatten(data.breakpoints))
  const blocks: unknown[] = []
  let hasBlock = false
  for (const [key, kind] of [['blockList','block'], ['allowList','allow']] as const) {
    const entries = rows(data[key])
    if (entries) { hasBlock = true; blocks.push(...adapt('blockAllow', entries).map(v => ({ ...obj(v), kind }))) }
    const wrapper = obj(data[key]); if (typeof wrapper.isEnabled === 'boolean') toggles[key] = wrapper.isEnabled
  }
  if (hasBlock) patch.blockAllow = blocks
  else if (Array.isArray(data.blockAllow)) patch.blockAllow = adapt('blockAllow', flatten(data.blockAllow)).map(v => ({ ...obj(v), kind: target === 'allowList' ? 'allow' : obj(v).kind }))
  const sslValue = data.sslProxying
  if (sslValue !== undefined) {
    const ssl = obj(sslValue), entries = Array.isArray(sslValue) ? sslValue : Array.isArray(ssl.entries) ? ssl.entries : undefined
    if (entries) {
      const domains: Obj[] = [], apps: string[] = []
      entries.forEach((item, i) => { const e = obj(item), name = text(e.host) || text(e.name); if (!name) return; if (/client/i.test(text(e.type))) { if (enabled(e)) apps.push(name) } else domains.push({ id: id(e,'ssl',i), host: name, enabled: enabled(e), ...(number(e.port) !== undefined ? {port:number(e.port)} : {}) }) })
      patch.sslProxying = domains; patch.sslProxyingApps = apps
      if (!Array.isArray(sslValue)) patch.sslProxyingWildcard = false
    }
    if (Array.isArray(ssl.excludeEntries)) {
      const hosts: string[] = [], disabled: string[] = [], apps: string[] = [], disabledApps: string[] = []
      ssl.excludeEntries.forEach(item => { const e = obj(item), name = typeof item === 'string' ? item : text(e.host) || text(e.name); if (!name) return; if (/client/i.test(text(e.type))) { apps.push(name); if (!enabled(e)) disabledApps.push(name) } else { hosts.push(name); if (!enabled(e)) disabled.push(name) } })
      patch.sslBypassHosts = hosts; patch.sslBypassDisabledHosts = disabled; patch.sslBypassApps = apps; patch.sslBypassDisabledApps = disabledApps
    }
    if (typeof ssl.isEnabled === 'boolean') { patch.sslProxyingEnabled = ssl.isEnabled; toggles.sslProxying = ssl.isEnabled }
  }
  if (Object.keys(toggles).length) patch.toolToggles = toggles
  const external = obj(data.externalProxy)
  if (Object.keys(external).length) patch.externalProxy = { ...external, ...(typeof external.isEnabled === 'boolean' ? { enabled: external.isEnabled } : {}) }
  return Object.keys(patch).length ? patch as Partial<Rules> : null
}

/** Apply a decoded patch; only imported tool slices are replaced in override. */
export function applyRulesConfig(current: Rules, patch: Partial<Rules>, mode: 'append' | 'override'): Rules {
  const next = { ...current, ...patch, toolToggles: { ...current.toolToggles, ...patch.toolToggles } }
  if (patch.externalProxy) next.externalProxy = { ...current.externalProxy, ...patch.externalProxy }
  if (mode === 'override') return next
  for (const key of ARRAY_FIELDS) {
    const imported = patch[key]
    if (!Array.isArray(imported)) continue
    const previous = (current[key] ?? []) as unknown[]
    const merged = [...previous]
    const ids = new Set(previous.map(item => text(obj(item).id) || JSON.stringify(item)))
    for (const item of imported) { const identity = text(obj(item).id) || JSON.stringify(item); if (!ids.has(identity)) { ids.add(identity); merged.push(item) } }
    ;(next as unknown as Obj)[key] = merged
  }
  for (const key of ['sslBypassHosts','sslBypassDisabledHosts','sslProxyingApps','sslBypassApps','sslBypassDisabledApps','bypassHosts']) {
    if (Array.isArray((patch as Obj)[key])) (next as unknown as Obj)[key] = [...new Set([...(Array.isArray((current as unknown as Obj)[key]) ? (current as unknown as Obj)[key] as unknown[] : []), ...(patch as Obj)[key] as unknown[]])]
  }
  return next
}

/** Original CLI-compatible envelope, with a flat extension for our extra tools. */
export function encodeRulesConfig(rules: Rules, mode: 'all' | 'enabledRules' = 'all'): Obj {
  const keep = (e: {enabled?:boolean}): boolean => mode === 'all' || e.enabled !== false
  const matching = (value: unknown): Obj => {
    const v = obj(value), name = method(v.method)
    return { ...v, isEnabled: enabled(v), isIncludingPaths: v.includeSubpaths === true, method: { exactHTTPMethod: name ? { name } : undefined }, regex: { matchingMode: v.isRegex ? 'useRegex' : 'useWildcard' }, graphQLQueryName: v.graphqlQueryName }
  }
  const nodes = (items: unknown[], type: string): Obj[] => items.filter(e=>keep(obj(e))).map((e, i) => {
    const v = obj(e), entry = matching(e)
    if (type === 'MAP_LOCAL') entry.localFile = { path:v.filePath, name:text(v.filePath).split(/[\\/]/).pop() || '', isDirectory:v.isDirectory === true }
    if (type === 'SCRIPTING') Object.assign(entry, { fileContent:v.code, code:v.code, isEnableRequest:v.runOnRequest !== false, isEnableResponse:v.runOnResponse !== false, isModifyWebSocketMessages:v.runOnWebSocket === true, isMockResponse:v.mockApi === true })
    if (type === 'BREAKPOINT') Object.assign(entry, {isRequestEnabled:v.scope==='request'||v.scope==='both',isResponseEnabled:v.scope==='response'||v.scope==='both'})
    return {id:id(v,type,i),name:v.name,isEnabled:enabled(v),entry,children:[],entryType:`ENTRY_TYPE_${type}`,ruleType:'RULE_TREE_NODE_TYPE_NODE',path:[id(v,type,i)],isExpanded:false}
  })
  const list = <T extends {enabled:boolean}>(items:T[]): Obj[] => items.filter(keep).map(matching)
  const remoteComponents = (e: Rules['mapRemote'][number]): Obj => {
    if (e.target) return { ...e.target, scheme: e.target.protocol }
    try {
      const url = new URL(e.targetUrl ?? '')
      return { scheme: url.protocol.slice(0,-1), host: url.hostname, port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80, path: url.pathname === '/' ? undefined : url.pathname, query: e.targetUrl?.includes('?') ? url.search.slice(1) : undefined }
    } catch { return {} }
  }
  const r = rules as unknown as Obj
  return { format:'proxyman-mcp-config', version:1, exportedAt:new Date().toISOString(), mode, rules:{
    // Flat extra fields preserve no-cache, DNS, reverse proxies, etc. Consumers
    // of the original envelope ignore fields they do not understand.
    ...rules,
    sslProxying:{isEnabled:rules.sslProxyingEnabled!==false,entries:[...rules.sslProxying.filter(keep).map(e=>({isEnabled:e.enabled,name:e.host,type:/[*?]/.test(e.host)?'WILDCARD':'DOMAIN',port:e.port})),...(rules.sslProxyingWildcard?[{isEnabled:true,name:'*',type:'WILDCARD'}]:[]),...(rules.sslProxyingApps??[]).map(name=>({isEnabled:true,name,type:'CLIENT'}))],excludeEntries:[...rules.sslBypassHosts.filter(name=>mode==='all'||!rules.sslBypassDisabledHosts?.includes(name)).map(name=>({isEnabled:!rules.sslBypassDisabledHosts?.includes(name),name,type:/[*?]/.test(name)?'WILDCARD':'DOMAIN'})),...(Array.isArray(r.sslBypassApps)?r.sslBypassApps as string[]:[]).map(name=>({isEnabled:!(r.sslBypassDisabledApps as string[]|undefined)?.includes(name),name,type:'CLIENT'}))]},
    breakpoint:{isEnabled:rules.toolToggles?.breakpoint!==false,nodes:nodes(rules.breakpoints,'BREAKPOINT')},
    mapLocal:{isEnabled:rules.toolToggles?.mapLocal!==false,nodes:nodes(rules.mapLocal,'MAP_LOCAL')},
    mapRemote:{isEnabled:rules.toolToggles?.mapRemote!==false,entries:rules.mapRemote.filter(keep).map(e=>({...matching(e),mapFromURL:e.url,toURLComponent:remoteComponents(e),preserveHostHeader:e.preserveHostHeader}))},
    scripting:{isEnabled:rules.toolToggles?.scripting!==false,nodes:nodes(rules.scripts,'SCRIPTING')},
    blockList:{isEnabled:rules.toolToggles?.blockList!==false,entries:list(rules.blockAllow.filter(e=>e.kind==='block'))},
    allowList:{isEnabled:rules.toolToggles?.allowList!==false,entries:list(rules.blockAllow.filter(e=>e.kind==='allow'))},
    networkConditions:{isEnabled:rules.toolToggles?.networkConditions!==false,entries:list(rules.latency)},
    externalProxy:{...rules.externalProxy,isEnabled:rules.externalProxy.enabled}
  } }
}
