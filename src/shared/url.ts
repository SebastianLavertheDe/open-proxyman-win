/** Authority formatting shared by the wire protocols and exported request URLs. */
export function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

export function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } {
  if (!authority || /[\s\/@?#\\]/.test(authority)) throw new Error('Invalid host authority')
  const raw = authority.split(':').length > 2 && !authority.startsWith('[') ? formatHost(authority) : authority
  const url = new URL(`http://${raw}`)
  const explicitPort = /:(\d+)$/.exec(raw)?.[1]
  const port = explicitPort ? Number(explicitPort) : defaultPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port')
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port }
}

/** Network destinations keep IPv6 addresses unbracketed; URL/header formatting
 * adds brackets only when an authority is serialized. */
export function parseHttpTarget(value: string): { scheme: 'http' | 'https'; host: string; port: number; path: string } | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const scheme = url.protocol === 'https:' ? 'https' : 'http'
    return { scheme, host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || (scheme === 'https' ? 443 : 80), path: url.pathname + url.search }
  } catch { return null }
}
