import type { ExternalProxyConfig } from '@shared/protocol'

let resolver: ((pacUrl: string, url: string) => Promise<string>) | undefined
const cache=new Map<string,{expires:number;value:Promise<string>}>()
export function configurePacResolver(value: typeof resolver): void { resolver = value; cache.clear() }
export function parsePacResult(result: string, config: ExternalProxyConfig): (ExternalProxyConfig | null)[] {
  return result.split(';').flatMap((part): (ExternalProxyConfig | null)[] => {
    if (part.trim().toUpperCase() === 'DIRECT') return [null]
    const match = /^\s*(PROXY|HTTP|HTTPS|SOCKS5?|SOCKS)\s+(\[[^\]]+\]|[^:\s]+):(\d+)\s*$/i.exec(part)
    if (!match || +match[3] < 1 || +match[3] > 65535) return []
    return [{ ...config, pacUrl: undefined, host: match[2].replace(/^\[|\]$/g, ''), port: +match[3], protocol: /^SOCKS/i.test(match[1]) ? 'socks5' : match[1].toUpperCase() === 'HTTPS' ? 'https' : 'http' }]
  })
}
export async function pacCandidates(config: ExternalProxyConfig, url: string): Promise<(ExternalProxyConfig | null)[]> {
  if (!config.pacUrl?.trim()) return [config]
  if (!resolver) throw new Error('PAC resolver is unavailable')
  const key=config.pacUrl.trim()+'\0'+url
  let entry=cache.get(key)
  if (!entry || entry.expires<Date.now()) {
    const value=resolver(config.pacUrl.trim(),url);entry={expires:Date.now()+2000,value};cache.delete(key);cache.set(key,entry)
    if(cache.size>512) cache.delete(cache.keys().next().value!)
    value.catch(()=>{if(cache.get(key)?.value===value)cache.delete(key)})
  }
  const candidates = parsePacResult(await entry.value, config)
  if (!candidates.length) throw new Error('PAC returned no supported proxy')
  return candidates
}
