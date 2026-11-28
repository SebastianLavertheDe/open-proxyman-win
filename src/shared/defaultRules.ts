import type { Rules } from './protocol'

/** Enable all domains once for new and existing profiles, then retain user choices. */
export function createDefaultRules(saved?: Partial<Rules> | null): Rules {
  const defaults: Rules = {
    sslProxying: [],
    sslProxyingWildcard: true,
    sslBypassHosts: [],
    bypassHosts: [],
    mapLocal: [],
    mapRemote: [],
    blockAllow: [],
    noCache: [],
    dnsOverride: [],
    reverseProxy: [],
    latency: [],
    externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' },
    clientTLSIdentities: [],
    breakpoints: [],
    scripts: [],
    rewrite: [],
    redirect: [],
    abort: [],
    environments: [],
    h2Enabled: false,
    h2cUpstream: false,
    h2UpstreamEnabled: false
  }
  const rules = { ...defaults, ...saved }
  if (saved?.sslProxyingDefaultsVersion !== 1) {
    rules.sslProxyingWildcard = true
    rules.sslProxyingEnabled = true
    rules.toolToggles = { ...rules.toolToggles, sslProxying: true }
  }
  return { ...rules, sslProxyingDefaultsVersion: 1 }
}
