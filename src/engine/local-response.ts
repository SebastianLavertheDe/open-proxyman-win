import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HeaderEntry, Transaction } from '../shared/protocol'
import type { RelayEnv } from './http-relay'
import { applyScriptStyle, scriptFlow } from './script-flow'
import { fullUrl } from './rules'
import { decodeBodyAsync } from './decode'

export interface LocalResponse {status: number; statusMessage: string; headers: HeaderEntry[]; body: Buffer}
/** Local and upstream responses follow the same request → response script → response breakpoint contract. */
export async function processLocalResponse(env: RelayEnv, t: Transaction, initial: LocalResponse, requestBody: Buffer, requestHeaders: HeaderEntry[]): Promise<LocalResponse | null> {
  const url = fullUrl({scheme:t.request.scheme,host:t.request.host,port:t.request.port,path:t.request.path,method:t.request.method})
  const encoding = initial.headers.find(h => h.name.toLowerCase() === 'content-encoding')?.value ?? ''
  const decodedEncoding = !!encoding && encoding.split(',').every(name => ['identity','gzip','x-gzip','br','deflate','zstd'].includes(name.trim().toLowerCase()))
  let response = { ...initial, headers: [...initial.headers], body: decodedEncoding ? await decodeBodyAsync(encoding, initial.body) : initial.body }
  const paused = await env.hooks.resolveBreakpointRequest?.(t, requestHeaders, requestBody)
  if (env.hooks.resolveBreakpointRequest && paused === null) return null
  if (paused && 'refuse' in paused) response = {status:paused.status,statusMessage:paused.message,headers:[{name:'Content-Type',value:'text/plain'}],body:Buffer.from(paused.message)}
  else if (paused) {
    requestBody = paused.body; requestHeaders = paused.headers
    env.capture.setRequestBody(t.id, requestBody.length ? requestBody.toString('base64') : undefined, requestBody.length)
    if (paused.method) t.request.method = paused.method
    env.capture.update(t.id,{request:{...t.request,headers:requestHeaders}})
  }
  const out = await env.scripts?.runBeforeResponse({url,method:t.request.method,flow:scriptFlow(env.capture.get(t.id) ?? t),requestBody,requestHeaders,headers:response.headers,body:response.body,status:response.status,statusMessage:response.statusMessage})
  if (out?.ran) {
    response = {status:out.status,statusMessage:out.statusMessage,headers:out.headers,body:out.body}
    if (out.bodyFilePath) {
      const file = out.bodyFilePath.startsWith('~/') || out.bodyFilePath.startsWith('~\\') ? path.join(os.homedir(),out.bodyFilePath.slice(2)) : out.bodyFilePath
      const info = await fs.stat(file)
      if (info.size > 32 * 1024 * 1024) throw Error('Script body file exceeds 32 MiB tool buffer')
      response.body = await fs.readFile(file)
    }
    applyScriptStyle(env.capture,t.id,out.style)
    const prev = env.capture.get(t.id)
    env.capture.update(t.id,{tools:{breakpoint:prev?.tools?.breakpoint ?? false,blocked:false,repeated:prev?.tools?.repeated ?? false,scripted:true},...(out.customTabs?{customTabData:{...prev?.customTabData,response:out.customTabs}}:{})})
  }
  for (const line of out?.logs ?? []) env.capture.appendNote(t.id,`script: ${line}`)
  for (const error of out?.errors ?? []) env.capture.appendNote(t.id,`script error: ${error}`)
  const final = await env.hooks.resolveBreakpointResponse?.(t,response.status,response.statusMessage,response.headers,response.body)
  if (env.hooks.resolveBreakpointResponse && final === null) return null
  if (final && 'refuse' in final) response={status:final.status,statusMessage:final.message,headers:[{name:'Content-Type',value:'text/plain'}],body:Buffer.from(final.message)}
  else if (final) response={status:final.status,statusMessage:final.message,headers:final.headers,body:final.body}
  if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599) throw Error('Invalid local response status')
  const removed=new Set(['content-length','transfer-encoding',...(decodedEncoding ? ['content-encoding'] : [])])
  response.headers=response.headers.filter(h=>!removed.has(h.name.toLowerCase()))
  response.headers.push({name:'Content-Length',value:String(response.body.length)})
  return response
}
