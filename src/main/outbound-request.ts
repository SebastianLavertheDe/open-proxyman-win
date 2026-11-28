import { ResourcePool } from './resource-pool'
import { net, session, type Session } from 'electron'
import type { AppSettings } from '../shared/protocol'
import { validPort, validProxyHost } from '../shared/preferences'

// An isolated session prevents this preference from changing the proxy engine
// or the renderer. Credentials are supplied only to proxy challenges.
const pool=new ResourcePool<Session>(index=>session.fromPartition(`openproxyman-outbound-slot-${index}`,{cache:false}))
export async function outboundRequest(url: string, proxy?: AppSettings['outboundProxy'], options?: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('Only HTTP/HTTPS URLs are supported')
  if (proxy?.enabled && (!validProxyHost(proxy.host) || !validPort(proxy.port))) throw new Error('Invalid outbound proxy')
  const signature = JSON.stringify(proxy ?? null)
  return pool.run(signature, async isolated => {
    await isolated.closeAllConnections()
    await isolated.clearAuthCache()
    await isolated.setProxy(proxy?.enabled ? {mode:'fixed_servers',proxyRules:`${proxy.protocol}://${proxy.host}:${proxy.port}`,proxyBypassRules:'<-loopback>'} : {mode:'direct'})
  }, selected => new Promise((resolve, reject) => {
    const request = net.request({ url, session: selected, redirect: 'follow', method: options?.method ?? 'GET', headers: options?.headers })
    let authenticated = false
    const timer = setTimeout(() => { reject(new Error('Request timeout')); request.abort() }, 30000)
    request.on('login', (info, callback) => {
      if (info.isProxy && proxy?.enabled && proxy.authentication && !authenticated) {
        authenticated = true
        callback(proxy.username, proxy.password)
      } else callback()
    })
    request.on('error', (err) => { clearTimeout(timer); reject(err) })
    request.on('response', (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 8 * 1024 * 1024) { clearTimeout(timer); reject(new Error('Response too large')); request.abort(); return }
        chunks.push(chunk)
      })
      response.on('error', (err) => { clearTimeout(timer); reject(err) })
      response.on('end', () => { clearTimeout(timer); resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }) })
    })
    request.end(options?.body)
  }))
}
