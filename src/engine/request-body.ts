import { PassThrough, type Readable } from 'node:stream'
import type { RelayEnv } from './http-relay'
import type { UrlMatchInput } from './rules'
import type { CaptureStore } from './capture'
import type { EventEmitter } from 'node:events'

const TOOL_BODY_LIMIT = 32 * 1024 * 1024
const TOOL_BODY_BUDGET = 128 * 1024 * 1024
let bufferedBytes = 0

export function readRequestForTools(source: Readable, capture: CaptureStore, id: string, lifetime: EventEmitter): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = []
    let size = 0
    let released = false
    let settled = false
    const release = (): void => {
      if (released) return
      released = true
      bufferedBytes -= size
      lifetime.off('close', release)
    }
    lifetime.once('close', release)
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      source.off('data', data)
      source.off('end', ended)
      source.off('error', failed)
      source.off('close', closed)
      if (error) { chunks = []; release(); source.resume(); reject(error) }
      else { const body = Buffer.concat(chunks, size); chunks = []; resolve(body) }
    }
    const data = (chunk: Buffer): void => {
      if (released || size + chunk.length > TOOL_BODY_LIMIT || bufferedBytes + chunk.length > TOOL_BODY_BUDGET) {
        finish(new Error('Request body modification buffer limit exceeded (32 MiB per request / 128 MiB total)'))
        return
      }
      size += chunk.length
      bufferedBytes += chunk.length
      chunks.push(chunk)
      capture.bumpBodySize(id, 'request', size)
    }
    const ended = (): void => finish()
    const failed = (error: Error): void => finish(error)
    const closed = (): void => finish(new Error('Client closed the request body'))
    source.on('data', data)
    source.once('end', ended)
    source.once('error', failed)
    source.once('close', closed)
  })
}

/** Shared HTTP/1 and HTTP/2 decision: body tools alone require buffering. */
export function requestToolMatches(env: RelayEnv, match: UrlMatchInput) {
  return { blocked: env.rules.isBlocked(match), abort: env.rules.findAbort(match), redirect: env.rules.findRedirect(match), mapLocal: env.rules.findMapLocal(match) }
}
export function requiresRequestBuffering(env: RelayEnv, match: UrlMatchInput, url: string, method: string, tools = requestToolMatches(env, match)): boolean {
  return !!tools.blocked || !!tools.abort || !!tools.redirect ||
    !!tools.mapLocal || env.rules.needsRequestBuffering(match) || env.rules.needsOperationBuffering(match) ||
    !!env.breakpoint?.matchRequest(url, method) || !!env.scripts?.hasRequestScripts()
}

/** One source consumer, with capture charged to the store while uploading. */
export function captureRequestStream(source: Readable, capture: CaptureStore, id: string): PassThrough {
  const output = new PassThrough({ highWaterMark: 256 * 1024 })
  let bytes = 0
  let finished = false
  capture.beginRawBody(id)
  const data = (chunk: Buffer): void => {
    bytes += chunk.length
    capture.appendRawBody(id, 'request', chunk)
    capture.bumpBodySize(id, 'request', bytes)
    if (!output.write(chunk)) source.pause()
  }
  source.on('data', data)
  output.on('drain', () => { if (!source.destroyed) source.resume() })
  const finish = (): void => {
    if (finished) return
    finished = true
    capture.finishRawBody(id, 'request')
    capture.bumpBodySize(id, 'request', bytes)
  }
  source.once('end', () => { finish(); output.end() })
  source.once('error', () => { finish(); output.destroy() })
  source.once('close', () => { finish(); if (!source.readableEnded) output.destroy() })
  output.once('close', () => {
    if (!source.readableEnded && !source.destroyed) {
      source.off('data', data)
      finish()
      source.resume() // drain an upload when the origin rejects it early
    }
  })
  return output
}
