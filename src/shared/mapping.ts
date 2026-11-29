import type { MapRemoteRule } from './protocol'
export function mapRemoteDestination(rule: MapRemoteRule, original: string): { scheme: 'http' | 'https'; host: string; port: number; path: string } | null {
  try {
  const source = new URL(original)
  let target = rule.target
  if (!target && rule.targetUrl) {
    const url = new URL(rule.targetUrl)
    target = { protocol: url.protocol === 'https:' ? 'https' : 'http', host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80 }
    if (/^https?:\/\/[^/]+\//.test(rule.targetUrl) && url.pathname !== '/') target.path = url.pathname
    if (rule.targetUrl.includes('?')) target.query = url.search.slice(1)
  }
  const scheme = target?.protocol ?? (source.protocol === 'https:' ? 'https' : 'http')
  const query = target?.query !== undefined ? (target.query ? '?' + target.query.replace(/^\?/, '') : '') : source.search
  return { scheme, host: (target?.host || source.hostname).replace(/^\[|\]$/g, ''), port: target?.port ?? (source.port ? Number(source.port) : scheme === 'https' ? 443 : 80), path: (target?.path || source.pathname || '/') + query }
  } catch { return null }
}
