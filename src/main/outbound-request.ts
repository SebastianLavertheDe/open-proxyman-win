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
    let settled = false
    const chunks: Buffer[] = []
    const timer = setTimeout(() => fail(new Error('Request timeout'), true), 30000)
    const fail = (error: Error, abort = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      chunks.length = 0
      reject(error)
      if (abort) request.abort()
    }
    request.on('login', (info, callback) => {
      if (info.isProxy && proxy?.enabled && proxy.authentication && !authenticated) {
        authenticated = true
        callback(proxy.username, proxy.password)
      } else callback()
    })
    request.on('error', (err) => fail(err))
    request.on('response', (response) => {
      let size = 0
      response.on('data', (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (size > 8 * 1024 * 1024) { fail(new Error('Response too large'), true); return }
        chunks.push(chunk)
      })
      response.on('error', (err) => fail(err))
      response.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        chunks.length = 0
      })
    })
    try { request.end(options?.body) } catch (error) { fail(error as Error, true) }
  }))
}
