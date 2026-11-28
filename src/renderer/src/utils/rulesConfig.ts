// Per-tool rules config export/import: JSON → gzip → `.config` file (same
// shape as Proxyman's per-tool Export/Import Settings).
import { api } from '../api'
import { decodeRulesConfig, encodeRulesConfig } from '../../../shared/rules-config'
import type { Rules } from '@shared/protocol'
import type { RulesTarget as WindowTarget } from '../components/rules/RulesWindow'
type RulesTarget = WindowTarget | 'scripting'

/** The rules slice owned by each tool window. */
export function payloadFor(target: RulesTarget, rules: Rules): Record<string, unknown> {
  switch (target) {
    case 'scripting': return { scripts: rules.scripts, scriptFolders: rules.scriptFolders, environments: rules.environments }
    case 'all':
      return {
        mapLocal: rules.mapLocal,
        mapRemote: rules.mapRemote,
        blockAllow: rules.blockAllow,
        noCache: rules.noCache,
        breakpoints: rules.breakpoints,
        latency: rules.latency,
        dnsOverride: rules.dnsOverride,
        reverseProxy: rules.reverseProxy,
        rewrite: rules.rewrite,
        redirect: rules.redirect,
        abort: rules.abort
      }
    case 'sslProxyingList':
      return { sslProxying: rules.sslProxying, sslProxyingWildcard: rules.sslProxyingWildcard, sslBypassHosts: rules.sslBypassHosts, sslBypassDisabledHosts: rules.sslBypassDisabledHosts, sslBypassApps: rules.sslBypassApps, sslBypassDisabledApps: rules.sslBypassDisabledApps, sslProxyingApps: rules.sslProxyingApps, bypassHosts: rules.bypassHosts }
    case 'mapLocal':
      return { mapLocal: rules.mapLocal }
    case 'mapRemote':
      return { mapRemote: rules.mapRemote }
    case 'blockList':
    case 'allowList':
      return { blockAllow: rules.blockAllow }
    case 'noCaching':
      return { noCache: rules.noCache }
    case 'breakpoint':
      return { breakpoints: rules.breakpoints }
    case 'networkConditions':
      return { latency: rules.latency, networkProfiles: rules.networkProfiles }
    case 'dnsOverride':
      return { dnsOverride: rules.dnsOverride }
    case 'reverseProxy':
      return { reverseProxy: rules.reverseProxy }
    case 'externalProxy':
      return { externalProxy: rules.externalProxy }
    case 'rewrite':
      return { rewrite: rules.rewrite }
    case 'redirect':
      return { redirect: rules.redirect }
    case 'abort':
      return { abort: rules.abort }
    case 'clientTLS':
      return { clientTLSIdentities: rules.clientTLSIdentities }
  }
}

/** Decode native trees and legacy flat settings, then scope the patch to the tool. */
export function patchFromPayload(target: RulesTarget, data: unknown): Partial<Rules> | null {
  const patch = decodeRulesConfig(data, target)
  if (!patch) return null
  const allowed = new Set(Object.keys(payloadFor(target, {} as Rules)))
  allowed.add('toolToggles')
  if (target === 'all') for (const key of Object.keys(patch)) allowed.add(key)
  if (target === 'scripting') allowed.add('scriptAssets')
  return Object.fromEntries(Object.entries(patch).filter(([key]) => allowed.has(key))) as Partial<Rules>
}

const SLUGS: Partial<Record<RulesTarget, string>> = {
  scripting: 'scripting',
  sslProxyingList: 'ssl_proxying',
  mapLocal: 'map_local',
  mapRemote: 'map_remote',
  blockList: 'block_list',
  allowList: 'allow_list',
  noCaching: 'no_caching',
  breakpoint: 'breakpoint',
  networkConditions: 'network_conditions',
  dnsOverride: 'dns_override',
  reverseProxy: 'reverse_proxy',
  externalProxy: 'external_proxy',
  rewrite: 'rewrite',
  redirect: 'redirect',
  abort: 'abort',
  clientTLS: 'client_tls'
}

export async function gzipBase64(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

export async function gunzipBase64(b64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return await new Response(stream).text()
}

/** Export one tool's rules to a gzipped .config file via the save dialog. */
export async function exportRulesConfig(target: RulesTarget, rules: Rules): Promise<void> {
  const slug = SLUGS[target] ?? 'tool'
  try {
    const native = encodeRulesConfig(rules).rules as Record<string, unknown>
    const nativeKeys: Partial<Record<RulesTarget, string>> = { scripting:'scripting', sslProxyingList:'sslProxying', mapLocal:'mapLocal', mapRemote:'mapRemote', breakpoint:'breakpoint', blockList:'blockList', allowList:'allowList', networkConditions:'networkConditions', externalProxy:'externalProxy' }
    const key = nativeKeys[target]
    const payload = target === 'all' ? native : key ? { [key]: native[key] } : payloadFor(target, rules)
    const gz = await gzipBase64(JSON.stringify(payload))
    const r = await api.saveData({ defaultName: `openproxyman_${slug}.config`, base64: gz })
    if (r.ok) window.alert(`Exported ${slug} config.`)
  } catch (err) {
    window.alert(`Export failed: ${(err as Error).message}`)
  }
}

/** Import a gzipped .config file and return the rules patch (null = invalid). */
export async function importRulesConfig(target: RulesTarget): Promise<Partial<Rules> | null> {
  const picked = await api.openData({ title: `Import ${SLUGS[target] ?? 'tool'} config`, extensions: ['config', 'json'] })
  if (!picked.ok || !picked.base64) return null
  try {
    let json: string
    try {
      json = await gunzipBase64(picked.base64)
    } catch {
      // plain (uncompressed) JSON file fallback
      json = new TextDecoder().decode(Uint8Array.from(atob(picked.base64), (c) => c.charCodeAt(0)))
    }
    return patchFromPayload(target, JSON.parse(json))
  } catch {
    window.alert('Could not import rules — unsupported file format.')
    return null
  }
}
