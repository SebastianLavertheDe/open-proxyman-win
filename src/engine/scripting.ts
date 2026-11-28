// Script runner core: user scripts compiled once with node:vm and executed in
// a sandbox exposing the scripting hooks. Hooks may be sync or async (awaited
// with a hard timeout). This module is the in-worker execution core; it runs
// inside a dedicated worker_threads Worker (entry: scripting-worker.ts) driven
// over RPC by the ScriptRunner facade in scripting-host.ts — a sync
// `while (true) {}` inside a hook body therefore blocks only the worker
// thread, which the host kills and respawns while the proxy keeps flowing.
// Available hooks:
//   onConnect(ctx)             — retarget the upstream before connecting
//   onBeforeRequest(ctx)       — edit the outgoing request
//   onBeforeResponse(ctx)      — edit the response before write-back
//   onWebSocketMessage(ctx)    — inspect/edit/drop WS messages (rewrite mode)
// ctx.environment exposes the active environment variables; `require` resolves
// from the user's scripting-modules directory (npm install target) with
// @libs/…, @addons/… and @users/… prefix shortcuts into the addons folders.
// The sandbox injects Proxyman-style globals: Buffer, fs, atob/btoa,
// TextEncoder/TextDecoder, URL/URLSearchParams, setTimeout, sleep(), abort(),
// sharedState/clearSharedState(). Script exceptions never propagate; they are
// collected as error strings.
import * as vm from 'node:vm'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as http from 'node:http'
import * as https from 'node:https'
import { TextEncoder, TextDecoder } from 'node:util'
import { createRequire } from 'node:module'
import type { HeaderEntry, ScriptEntry, ScriptEnvironment } from '@shared/protocol'
import { urlPatternToRegExp } from './rules'
import { matchesRequestRule } from './rule-match'
// vendored @libs sources (byte-exact npm dist files, inlined at build time via
// Vite's ?raw — no runtime resource paths; see scripting-libs/ and the
// "Third-party notices" section in README.md)
import pakoLibSrc from './scripting-libs/pako.min.js?raw'
import cryptoJsLibSrc from './scripting-libs/crypto-js.min.js?raw'
import lodashLibSrc from './scripting-libs/lodash.min.js?raw'

type ScriptFn = (ctx: unknown) => unknown

interface CompiledScript {
  entry: ScriptEntry
  mockApi?: boolean
  id: string
  name: string
  /** only run for URLs matching this compiled pattern (undefined = all) */
  urlMatcher?: RegExp
  onBeforeRequest?: ScriptFn
  onBeforeResponse?: ScriptFn
  onConnect?: ScriptFn
  onWebSocketMessage?: ScriptFn
  /** original source (WS scopes re-evaluate it per connection) */
  source: string
  /** the vm global object (Proxyman alias plumbing injects per-call globals) */
  sandbox?: Record<string, unknown>
}

/** How long a single (async) hook invocation may run before being abandoned. */
export const HOOK_TIMEOUT_MS = 5_000

export interface HeaderOps {
  setHeader(name: string, value: string): void
  removeHeader(name: string): void
}

export interface ScriptRequestPart extends HeaderOps {
  method: string
  url: string
  headers: Record<string, string>
  body: string
  /** byte-exact body accessor (binary-safe); set replaces the body bytes */
  rawBody?: unknown
  /** parsed URL query parameters (request.url) */
  queries?: Record<string, string>
  /** parsed JSON body, or undefined when the body is not valid JSON */
  json(): unknown
}

export interface ScriptResponsePart extends HeaderOps {
  status: number
  statusMessage: string
  headers: Record<string, string>
  body: string
  /** byte-exact body accessor (binary-safe); set replaces the body bytes */
  rawBody?: unknown
  /** map a local file as the response body (Proxyman response.bodyFilePath) */
  bodyFilePath: string
  replaceInBody(search: string, replace: string): void
  /** parsed JSON body, or undefined when the body is not valid JSON */
  json(): unknown
}

interface ScriptPmRuntime {
  pmMetadata?: ScriptWsMetadata
  pmSharedState?: Record<string, unknown>
  pmStyle?: ScriptFlowStyle
  pmBodyFilePath?: string
  pmPreserveHostHeader?: boolean
}
export interface ScriptRequestContext extends ScriptPmRuntime {
  request: ScriptRequestPart
  environment: Record<string, string>
  /** Proxyman customPreviewerTabs dict (facade writes here) */
  pmCustomTabs?: Record<string, string>
  log(msg: unknown): void
  /** convenience passthroughs to ctx.request (kept for short scripts) */
  setHeader(name: string, value: string): void
  removeHeader(name: string): void
}

export interface ScriptResponseContext extends ScriptPmRuntime {
  request: ScriptRequestPart
  response: ScriptResponsePart
  environment: Record<string, string>
  /** Proxyman customPreviewerTabs dict (facade writes here) */
  pmCustomTabs?: Record<string, string>
  log(msg: unknown): void
  /** convenience passthroughs to ctx.response */
  setHeader(name: string, value: string): void
  removeHeader(name: string): void
  replaceInBody(search: string, replace: string): void
}

export interface ScriptConnectPart {
  url: string
  host: string
  port: number
  scheme: string
}

export interface ScriptConnectContext {
  request: ScriptConnectPart
  environment: Record<string, string>
  log(msg: unknown): void
}

/** A script-injected WS message (sendToClient/sendToServer). */
export interface WsInject {
  data: Buffer
  binary: boolean
}

export interface ScriptWsMessageContext {
  pmMetadata?: ScriptWsMetadata
  pmSharedState?: Record<string, unknown>
  direction: 'send' | 'receive'
  isBinary: boolean
  /** message payload: utf8 text for text frames, base64 for binary */
  payload: string
  setPayload(next: string): void
  drop(): void
  environment: Record<string, string>
  log(msg: unknown): void
  /** WS request URL (Proxyman passes it as the 2nd hook argument) */
  url?: string
  /* Proxyman alias plumbing (wrapPmWebsocket): injected frames + close ask */
  pmToClient?: WsInject[]
  pmToServer?: WsInject[]
  pmClose?: boolean
}

export interface ScriptFlowContext {
  id: string
  clientName?: string
  clientPath?: string
  remoteDeviceName?: string
  remoteDeviceIP?: string
  clientIpAddress?: string
  clientPort?: number
  serverIpAddress?: string
  serverPort?: number
  mapRemoteOriginalURL?: string
}

export interface ScriptFlowStyle { color?: string; comment?: string }
export interface ScriptWsMetadata {
  flow?: ScriptFlowContext
  handshake?: {
    method?: string
    headers?: HeaderEntry[]
    body?: Buffer
    status?: number
    statusMessage?: string
    responseHeaders?: HeaderEntry[]
    responseBody?: Buffer
  }
}

export interface ScriptRunInput {
  flow?: ScriptFlowContext
  method: string
  url: string
  headers: HeaderEntry[]
  body: Buffer
}

export interface ScriptRunOutput {
  style?: ScriptFlowStyle
  bodyFilePath?: string
  preserveHostHeader?: boolean
  ran: boolean
  headers: HeaderEntry[]
  body: Buffer
  /** script-driven retarget (Proxyman request.scheme/host/port/path/url) */
  url?: string
  /** script-driven method change (Proxyman request.method) */
  method?: string
  /** request.customPreviewerTabs written by scripts (name -> text) */
  customTabs?: Record<string, string>
  logs: string[]
  errors: string[]
}

export interface ScriptConnectInput {
  url: string
  host: string
  port: number
  scheme: string
}

export interface ScriptConnectOutput {
  ran: boolean
  host: string
  port: number
  scheme: string
  logs: string[]
  errors: string[]
}

export interface ScriptWsMessageInput extends ScriptWsMetadata {
  direction: 'send' | 'receive'
  isBinary: boolean
  payload: Buffer
  /** WS request URL (url matcher + Proxyman hook argument) */
  url?: string
}

export interface ScriptWsMessageOutput {
  ran: boolean
  dropped: boolean
  payload: Buffer
  logs: string[]
  errors: string[]
  /** abort() was called: close the WebSocket on both sides */
  close?: boolean
  /** sendToClient()/sendToServer() injected new messages */
  toClient?: WsInject[]
  toServer?: WsInject[]
}

export interface ScriptResponseRunInput extends ScriptRunInput {
  mockOnly?: boolean
  requestBody?: Buffer
  requestHeaders?: HeaderEntry[]
  status: number
  statusMessage: string
}

export interface ScriptResponseRunOutput {
  style?: ScriptFlowStyle
  ran: boolean
  status: number
  statusMessage: string
  headers: HeaderEntry[]
  body: Buffer
  /** response.bodyFilePath set by a script (map local file as body) */
  bodyFilePath?: string
  /** response.customPreviewerTabs written by scripts (name -> text) */
  customTabs?: Record<string, string>
  logs: string[]
  errors: string[]
}

/** HeaderEntry[] -> Record (duplicate names joined with ', '). */
export function entriesToRecord(entries: HeaderEntry[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of entries) {
    const prev = out[h.name]
    out[h.name] = prev !== undefined ? prev + ', ' + h.value : h.value
  }
  return out
}

/** Record -> HeaderEntry[] (insertion order preserved). */
export function recordToEntries(record: Record<string, string>): HeaderEntry[] {
  return Object.entries(record).map(([name, value]) => ({ name, value }))
}

function deleteHeader(record: Record<string, string>, name: string): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === lower) delete record[key]
  }
}

function makeHeaderOps(record: Record<string, string>): HeaderOps {
  return {
    setHeader(name: string, value: string): void {
      deleteHeader(record, name)
      record[name] = String(value)
    },
    removeHeader(name: string): void {
      deleteHeader(record, name)
    }
  }
}

function asFn(value: unknown): ScriptFn | undefined {
  return typeof value === 'function' ? (value as ScriptFn) : undefined
}

/* Proxyman hook aliases: onRequest/onResponse/onWebsocket take
 * (context, url, request[, response][, message]) and mutate the same parts
 * our native hooks expose, so Proxyman scripts run unchanged. */
function pmContext(entry: ScriptEntry, ctx: { log(msg: unknown): void; environment: Record<string, string> }): Record<string, unknown> {
  const runtime = ctx as typeof ctx & { pmMetadata?: ScriptWsMetadata; pmSharedState?: Record<string, unknown> }
  return {
    scriptName: entry.name, matchingRule: entry.url || '*',
    matchingMethod: (entry as ScriptEntry & { method?: string }).method || 'ANY',
    isEnableOnRequest: entry.runOnRequest !== false, isEnableOnResponse: entry.runOnResponse !== false,
    filePath: (entry as ScriptEntry & { filePath?: string }).filePath,
    flow: { ...(runtime.pmMetadata?.flow ?? { id: '' }) },
    urlEncoding: true, sharedState: runtime.pmSharedState,
    log: ctx.log, environment: ctx.environment
  }
}

type AnyFn = (...args: unknown[]) => unknown

/** Byte-exact + URL plumbing shared by the Proxyman request/response facades. */
interface PmFacadeSource {
  method: string
  headers: Record<string, string>
  getUrl(): string
  setUrl(next: string): void
  getBytes(): Buffer
  setBytes(next: Buffer): void
}

/** Preserve JSON numeric tokens which a JavaScript Number cannot represent.
 * Kept as numeric values on serialization, rather than silently rounding IDs. */
export class LosslessScriptNumber {
  readonly isLosslessNumber = true
  constructor(readonly value: string) {}
  toString(): string { return this.value }
  valueOf(): number {
    const value = Number(this.value)
    if (!Number.isFinite(value) || !sameNumericValue(this.value, String(value))) throw new RangeError('Cannot convert a lossless JSON number without losing precision; use .value or .toString()')
    return value
  }
}

function normalizedNumericToken(token: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token)
  if (!match) return token
  let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, '') || '0'
  let exponent = BigInt(match[4] ?? '0') - BigInt((match[3] ?? '').length)
  if (digits === '0') return '0'
  while (digits.endsWith('0')) { digits = digits.slice(0, -1); exponent++ }
  return match[1] + digits + 'e' + exponent
}
function sameNumericValue(a: string, b: string): boolean { return normalizedNumericToken(a) === normalizedNumericToken(b) }

export function parseScriptJson(text: string): unknown {
  const numbers: string[] = []
  // String literals are matched first, so digits and escapes inside text stay intact.
  const marker = `__opx_number_${Math.random().toString(36).slice(2)}_`
  const transformed = text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (token.startsWith('"')) return token
    const value = Number(token)
    if (Number.isFinite(value) && sameNumericValue(token, String(value))) return token
    numbers.push(token)
    return JSON.stringify(marker + (numbers.length - 1))
  })
  return JSON.parse(transformed, (_key, value: unknown) => {
    if (typeof value === 'string' && value.startsWith(marker)) {
      const index = Number(value.slice(marker.length))
      if (Number.isInteger(index) && index >= 0 && index < numbers.length) return new LosslessScriptNumber(numbers[index])
    }
    return value
  }) as unknown
}

export function stringifyScriptJson(value: unknown): string {
  const ancestors = new Set<object>()
  const encode = (item: unknown, inArray = false): string | undefined => {
    if (item instanceof LosslessScriptNumber) return item.value
    if (typeof item === 'bigint') return item.toString()
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') return inArray ? 'null' : undefined
    if (item === null || typeof item !== 'object') return JSON.stringify(item)
    if (ancestors.has(item)) throw new TypeError('Converting circular structure to JSON')
    if (typeof (item as { toJSON?: unknown }).toJSON === 'function') return encode((item as { toJSON(): unknown }).toJSON(), inArray)
    ancestors.add(item)
    try {
      if (Array.isArray(item)) return '[' + Array.from(item, child => encode(child, true) ?? 'null').join(',') + ']'
      return '{' + Object.keys(item).flatMap(key => { const encoded = encode((item as Record<string, unknown>)[key]); return encoded === undefined ? [] : [JSON.stringify(key) + ':' + encoded] }).join(',') + '}'
    } finally { ancestors.delete(item) }
  }
  return encode(value) ?? 'null'
}

/** Rewrite one component of an absolute URL (Proxyman host/port/scheme/path). */
function withUrlPart(url: string, part: 'host' | 'port' | 'scheme' | 'path', value: string): string {
  try {
    const u = new URL(url)
    if (part === 'host') u.hostname = value.replace(/^\[|\]$/g, '')
    else if (part === 'port') u.port = value === '' || value === '0' ? '' : String(Math.abs(parseInt(value, 10) || 0))
    else if (part === 'scheme') u.protocol = value.endsWith(':') ? value : value + ':'
    else u.pathname = '/' + value.replace(/^\/+/, '')
    return u.toString()
  } catch {
    return url
  }
}

/** Live query-parameter view over the URL (mutations rewrite the URL). */
function queriesProxy(getUrl: () => string, setUrl: (u: string) => void): Record<string, string> {
  const read = (): Record<string, string> => {
    const o: Record<string, string> = {}
    try {
      for (const [k, v] of new URL(getUrl()).searchParams) o[k] = v
    } catch {
      /* invalid url: empty */
    }
    return o
  }
  return new Proxy(read(), {
    get(_t, key) {
      return read()[key as string]
    },
    set(_t, key, value) {
      try {
        const u = new URL(getUrl())
        u.searchParams.set(String(key), String(value))
        setUrl(u.toString())
      } catch {
        /* ignore */
      }
      return true
    },
    deleteProperty(_t, key) {
      try {
        const u = new URL(getUrl())
        u.searchParams.delete(String(key))
        setUrl(u.toString())
      } catch {
        /* ignore */
      }
      return true
    }
  })
}

/** Proxyman typed body semantics: JSON object / form object / text / Uint8Array. */
function pmBodyAccessors(source: PmFacadeSource): { get(): unknown; set(v: unknown): void; flush(): void } {
  const ct = (): string => String(Object.entries(source.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1] ?? '')
  const isJson = (): boolean => ct().toLowerCase().includes('json')
  const isForm = (): boolean => ct().toLowerCase().includes('application/x-www-form-urlencoded')
  const isBinary = (): boolean => {
    const c = ct().toLowerCase()
    if (!c || isJson() || isForm()) return false
    return c.startsWith('image/') || c.includes('octet-stream') || c.includes('protobuf') || c.includes('font') || c.includes('pdf') || c.includes('zip') || c.includes('msdownload')
  }
  let cachedBytes: Buffer | undefined, cachedType = '', cachedValue: unknown, baseline = ''
  const formString = (value: unknown): string => {
    const sp = new URLSearchParams()
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (Array.isArray(item)) for (const child of item) sp.append(key, String(child))
      else sp.append(key, String(item))
    }
    return sp.toString()
  }
  const serialize = (value: unknown): string => isForm() ? formString(value) : stringifyScriptJson(value)
  return {
    get(): unknown {
      if (isBinary()) return new Uint8Array(source.getBytes())
      const bytes = source.getBytes()
      if (!isJson() && !isForm()) return bytes.toString('utf8')
      if (cachedBytes && cachedBytes.equals(bytes) && cachedType === ct()) return cachedValue
      cachedBytes = Buffer.from(bytes); cachedType = ct()
      try {
        if (isJson()) cachedValue = parseScriptJson(bytes.toString('utf8'))
        else {
          const form: Record<string, string | string[]> = {}
          for (const [key, value] of new URLSearchParams(bytes.toString('utf8'))) {
            const previous = form[key]
            form[key] = previous === undefined ? value : [...(Array.isArray(previous) ? previous : [previous]), value]
          }
          cachedValue = form
        }
        baseline = serialize(cachedValue)
        return cachedValue
      } catch { cachedValue = undefined; baseline = ''; return undefined }
    },
    set(v: unknown): void {
      cachedBytes = undefined
      if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
        source.setBytes(Buffer.from(v as Uint8Array))
        return
      }
      if (v == null) {
        source.setBytes(Buffer.alloc(0))
        return
      }
      if (isJson() && typeof v !== 'string') {
        source.setBytes(Buffer.from(stringifyScriptJson(v), 'utf8'))
        return
      }
      if (isForm() && typeof v === 'object') {
        source.setBytes(Buffer.from(formString(v), 'utf8'))
        return
      }
      source.setBytes(Buffer.from(String(v), 'utf8'))
    },
    flush(): void {
      if (!cachedBytes || cachedValue === undefined || !cachedBytes.equals(source.getBytes()) || cachedType !== ct()) return
      const serialized = serialize(cachedValue)
      if (serialized !== baseline) source.setBytes(Buffer.from(serialized, 'utf8'))
    }
  }
}

const PM_FLUSH = '__opxFlushBody'
function flushFacade(facade: Record<string, unknown>): void { (facade[PM_FLUSH] as (() => void) | undefined)?.() }
function applyReturnedFacade(facade: Record<string, unknown>, result: unknown): void {
  if (!result || typeof result !== 'object' || result === facade) return
  const object = result as Record<string, unknown>
  if (object.headers && typeof object.headers === 'object') {
    const entries = Object.entries(object.headers)
    const target = facade.headers as Record<string, string>
    for (const key of Object.keys(target)) delete target[key]
    for (const [key, value] of entries) target[key] = String(value)
  }
  for (const key of ['url', 'host', 'port', 'scheme', 'path', 'method', 'statusCode', 'statusMessage', 'rawBody', 'body', 'bodyFilePath', 'preserveHostHeader', 'isURLEncoding', 'comment', 'color']) {
    if (Object.prototype.hasOwnProperty.call(object, key)) facade[key] = object[key]
  }
  if (object.customPreviewerTabs && typeof object.customPreviewerTabs === 'object') Object.assign(facade.customPreviewerTabs as object, object.customPreviewerTabs)
}
function facadeStyle(facade: Record<string, unknown>): ScriptFlowStyle {
  return { ...(typeof facade.color === 'string' ? { color: facade.color } : {}), ...(typeof facade.comment === 'string' ? { comment: facade.comment } : {}) }
}

/** Proxyman-shaped request facade over the runner's live body/URL state. */
function pmRequestFacade(source: PmFacadeSource, customPreviewerTabs: Record<string, string>): Record<string, unknown> {
  const body = pmBodyAccessors(source)
  const facade: Record<string, unknown> = {
    customPreviewerTabs,
    context: { flow: {} },
    get method(): string {
      return source.method
    },
    set method(v: unknown) {
      source.method = String(v ?? '').toUpperCase() || source.method
    },
    get url(): string {
      return source.getUrl()
    },
    set url(v: unknown) {
      source.setUrl(String(v ?? ''))
    },
    headers: source.headers,
    get queries(): Record<string, string> {
      return queriesProxy(() => source.getUrl(), (u) => source.setUrl(u))
    },
    get rawBody(): Uint8Array {
      return new Uint8Array(source.getBytes())
    },
    set rawBody(v: unknown) {
      source.setBytes(toBufferLike(v))
    },
    json(): unknown {
      try {
        return JSON.parse(source.getBytes().toString('utf8')) as unknown
      } catch {
        return undefined
      }
    },
    setHeader(name: string, value: string): void {
      source.headers[name] = String(value)
    },
    removeHeader(name: string): void {
      deleteHeader(source.headers, name)
    }
  }
  Object.defineProperty(facade, 'body', { get: body.get, set: body.set, enumerable: true, configurable: true })
  Object.defineProperty(facade, PM_FLUSH, { value: body.flush })
  for (const part of ['host', 'port', 'scheme', 'path'] as const) {
    Object.defineProperty(facade, part, {
      enumerable: true,
      configurable: true,
      get: () => {
        try {
          const u = new URL(source.getUrl())
          if (part === 'host') return u.hostname
          if (part === 'port') return Number(u.port || (u.protocol === 'https:' ? 443 : 80))
          if (part === 'scheme') return u.protocol.replace(/:$/, '')
          return u.pathname + u.search
        } catch {
          return ''
        }
      },
      set: (v: unknown) => {
        if (v == null) return
        source.setUrl(withUrlPart(source.getUrl(), part, String(v)))
      }
    })
  }
  return facade
}

/** Proxyman-shaped response facade (statusCode/typed body/bodyFilePath). */
function pmResponseFacade(
  source: PmFacadeSource,
  state: { statusCode: number; statusMessage: string; bodyFilePath: string },
  customPreviewerTabs: Record<string, string>
): Record<string, unknown> {
  const body = pmBodyAccessors(source)
  const facade: Record<string, unknown> = {
    customPreviewerTabs,
    get statusCode(): number {
      return state.statusCode
    },
    set statusCode(v: unknown) {
      const n = parseInt(String(v), 10)
      if (Number.isFinite(n)) state.statusCode = n
    },
    get statusMessage(): string {
      return state.statusMessage
    },
    set statusMessage(v: unknown) {
      state.statusMessage = String(v ?? '')
    },
    headers: source.headers,
    get bodyFilePath(): string {
      return state.bodyFilePath
    },
    set bodyFilePath(v: unknown) {
      state.bodyFilePath = String(v ?? '')
    },
    get rawBody(): Uint8Array {
      return new Uint8Array(source.getBytes())
    },
    set rawBody(v: unknown) {
      source.setBytes(toBufferLike(v))
    },
    json(): unknown {
      try {
        return JSON.parse(source.getBytes().toString('utf8')) as unknown
      } catch {
        return undefined
      }
    },
    replaceInBody(search: string, replace: string): void {
      const text = source.getBytes().toString('utf8').split(String(search)).join(String(replace))
      source.setBytes(Buffer.from(text, 'utf8'))
    },
    setHeader(name: string, value: string): void {
      source.headers[name] = String(value)
    },
    removeHeader(name: string): void {
      deleteHeader(source.headers, name)
    }
  }
  Object.defineProperty(facade, 'body', { get: body.get, set: body.set, enumerable: true, configurable: true })
  Object.defineProperty(facade, PM_FLUSH, { value: body.flush })
  return facade
}

/** Non-enumerable plumbing fields on the native ctx (PM wrappers read them). */
const PM_SOURCE = '__pmSource'
const PM_STATE = '__pmState'

interface PmResponseState {
  statusCode: number
  statusMessage: string
  bodyFilePath: string
}

function attachPm(ctx: object, source: PmFacadeSource, state?: PmResponseState): void {
  Object.defineProperty(ctx, PM_SOURCE, { value: source, enumerable: false, configurable: true })
  if (state) Object.defineProperty(ctx, PM_STATE, { value: state, enumerable: false, configurable: true })
}

function readPmSource(ctx: unknown): PmFacadeSource | null {
  const v = (ctx as Record<string, unknown> | null)?.[PM_SOURCE]
  return v != null ? (v as PmFacadeSource) : null
}

function readPmState(ctx: unknown): PmResponseState | null {
  const v = (ctx as Record<string, unknown> | null)?.[PM_STATE]
  return v != null ? (v as PmResponseState) : null
}

function wrapPmRequest(entry: ScriptEntry, fn: ScriptFn | undefined): ScriptFn | undefined {
  if (!fn) return undefined
  return async (ctx: unknown) => {
    const c = ctx as ScriptRequestContext
    const source = readPmSource(c) ?? {
      method: c.request.method,
      headers: c.request.headers,
      getUrl: () => c.request.url,
      setUrl: (u) => {
        c.request.url = u
      },
      getBytes: () => Buffer.from(String(c.request.body ?? ''), 'utf8'),
      setBytes: (b) => {
        c.request.body = b.toString('utf8')
      }
    }
    const tabs: Record<string, string> = c.pmCustomTabs ?? {}
    const facade = pmRequestFacade(source, tabs)
    facade.context = pmContext(entry, c)
    const result = await (fn as unknown as AnyFn)(pmContext(entry, c), source.getUrl(), facade)
    applyReturnedFacade(facade, result)
    flushFacade(facade)
    c.pmStyle = { ...c.pmStyle, ...facadeStyle(facade) }
    if (typeof facade.bodyFilePath === 'string') c.pmBodyFilePath = facade.bodyFilePath
    if (typeof facade.preserveHostHeader === 'boolean') c.pmPreserveHostHeader = facade.preserveHostHeader
    return result
  }
}

function wrapPmResponse(entry: ScriptEntry, fn: ScriptFn | undefined): ScriptFn | undefined {
  if (!fn) return undefined
  return async (ctx: unknown) => {
    const c = ctx as ScriptResponseContext
    const source = readPmSource(c) ?? {
      method: c.request.method,
      headers: c.response.headers,
      getUrl: () => c.request.url,
      setUrl: (u) => {
        c.request.url = u
      },
      getBytes: () => Buffer.from(String(c.response.body ?? ''), 'utf8'),
      setBytes: (b) => {
        c.response.body = b.toString('utf8')
      }
    }
    const state: PmResponseState = readPmState(c) ?? {
      statusCode: c.response.status,
      statusMessage: c.response.statusMessage,
      bodyFilePath: c.response.bodyFilePath ?? ''
    }
    const tabs: Record<string, string> = c.pmCustomTabs ?? {}
    const requestSource = (c as unknown as { __pmRequestSource?: PmFacadeSource }).__pmRequestSource ?? source
    const requestFacade = pmRequestFacade(requestSource, tabs)
    const responseFacade = pmResponseFacade(source, state, tabs)
    requestFacade.context = pmContext(entry, c)
    const rv = await (fn as unknown as AnyFn)(pmContext(entry, c), source.getUrl(), requestFacade, responseFacade)
    applyReturnedFacade(responseFacade, rv)
    flushFacade(responseFacade)
    c.pmStyle = { ...c.pmStyle, ...facadeStyle(responseFacade) }
    if (!readPmState(c)) {
      // fallback path (no runner plumbing): write the state back to the parts
      c.response.status = state.statusCode
      c.response.statusMessage = state.statusMessage
      c.response.bodyFilePath = state.bodyFilePath
    }
    return rv
  }
}

/** Coerce a script value (String text / Uint8Array binary / Buffer) into a WS inject. */
function toWsInject(value: unknown): WsInject | null {
  if (typeof value === 'string') return { data: Buffer.from(value, 'utf8'), binary: false }
  if (Buffer.isBuffer(value)) return { data: value, binary: true }
  if (value instanceof Uint8Array) return { data: Buffer.from(value), binary: true }
  return null
}

function toBufferLike(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  return Buffer.from(String(value ?? ''), 'utf8')
}

/**
 * Proxyman onWebsocket(context, url, request, response, message) alias. The
 * message facade follows the Proxyman contract:
 *   message.type   "text" | "binary" (ping/pong/close never reach scripts)
 *   message.from   "client" | "server"
 *   message.data   the text message (settable)
 *   message.rawData  Uint8Array of a binary message (settable)
 *   return message → send with changes; return null → drop; no return → original
 *   abort()        → close the WebSocket on both sides
 *   sendToClient(data) / sendToServer(data) → inject a new message
 */
function wrapPmWebsocket(entry: ScriptEntry, fn: ScriptFn | undefined, sandbox?: Record<string, unknown>): ScriptFn | undefined {
  if (!fn) return undefined
  return async (ctx: unknown) => {
    const c = ctx as ScriptWsMessageContext
    const from = c.direction === 'send' ? 'client' : 'server'
    let data = c.isBinary ? '' : c.payload
    let rawData: Uint8Array | null = c.isBinary ? new Uint8Array(Buffer.from(c.payload, 'base64')) : null
    const message = {
      get type(): string {
        return c.isBinary ? 'binary' : 'text'
      },
      from,
      get data(): string {
        return data
      },
      set data(v: unknown) {
        data = v == null ? '' : String(v)
        c.setPayload(data)
      },
      get rawData(): Uint8Array | null {
        return rawData
      },
      set rawData(v: unknown) {
        const b = toBufferLike(v)
        rawData = new Uint8Array(b)
        c.setPayload(b.toString('base64'))
      },
      closeCode: undefined as number | undefined
    }
    if (sandbox) {
      sandbox['sendToClient'] = (d: unknown): void => {
        const inj = toWsInject(d)
        if (inj) (c.pmToClient ??= []).push(inj)
      }
      sandbox['sendToServer'] = (d: unknown): void => {
        const inj = toWsInject(d)
        if (inj) (c.pmToServer ??= []).push(inj)
      }
    }
    try {
      const handshake = c.pmMetadata?.handshake
      const requestSource: PmFacadeSource = { method: handshake?.method ?? 'GET', headers: entriesToRecord(handshake?.headers ?? []), getUrl: () => c.url ?? '', setUrl: () => {}, getBytes: () => Buffer.from(handshake?.body ?? []), setBytes: () => {} }
      const responseSource: PmFacadeSource = { ...requestSource, headers: entriesToRecord(handshake?.responseHeaders ?? []), getBytes: () => Buffer.from(handshake?.responseBody ?? []) }
      const request = pmRequestFacade(requestSource, {})
      const response = pmResponseFacade(responseSource, { statusCode: handshake?.status ?? 101, statusMessage: handshake?.statusMessage ?? 'Switching Protocols', bodyFilePath: '' }, {})
      const rv = await (fn as unknown as AnyFn)(pmContext(entry, c), c.url ?? '', request, response, message)
      if (rv === null) c.drop()
      else if (rv && typeof rv === 'object') {
        const returned = rv as Record<string, unknown>
        if (c.isBinary && returned.rawData != null) c.setPayload(toBufferLike(returned.rawData).toString('base64'))
        else if (!c.isBinary && returned.data !== undefined) c.setPayload(String(returned.data))
      }
    } catch (err) {
      if ((err as Error).message === '__script_abort__') c.pmClose = true
      else throw err
    }
  }
}

/** Expand a leading "~" to the user home (Proxyman's getResolvedPath). */
function expandScriptPath(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/**
 * Minimal axios subset for the sandbox (Proxyman injects axios too): the
 * get/post/put/patch/delete/request methods returning
 * { status, statusText, headers, data }. Objects are sent as JSON.
 */
function makeAxios(): Record<string, unknown> {
  const request = (method: string, url: string, data?: unknown, config?: Record<string, unknown>): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      let u: URL
      try {
        u = new URL(String(url))
      } catch {
        reject(new Error('axios: invalid URL: ' + String(url)))
        return
      }
      const mod = u.protocol === 'https:' ? https : http
      const headers: Record<string, string> = {}
      const cfg = (config ?? {}) as { headers?: Record<string, string> }
      if (cfg.headers) Object.assign(headers, cfg.headers)
      let body: Buffer | undefined
      if (data !== undefined) {
        if (Buffer.isBuffer(data)) body = data
        else if (typeof data === 'string') {
          body = Buffer.from(data, 'utf8')
          headers['Content-Type'] ??= 'text/plain'
        } else {
          body = Buffer.from(JSON.stringify(data), 'utf8')
          headers['Content-Type'] ??= 'application/json'
        }
        headers['Content-Length'] = String(body.length)
      }
      const req = mod.request(
        { protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method, headers },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed: unknown = text
            try {
              parsed = JSON.parse(text) as unknown
            } catch {
              /* keep text */
            }
            resolve({ status: res.statusCode, statusText: res.statusMessage, headers: res.headers, data: parsed, config: {} })
          })
        }
      )
      req.on('error', reject)
      if (body) req.write(body)
      req.end()
    })
  }
  const cfgUrl = (config?: Record<string, unknown>): string => String((config ?? {})['url'] ?? '')
  return {
    request: (config?: Record<string, unknown>) =>
      axiosInner('GET', cfgUrl(config), (config ?? {})['data'], config),
    get: (url: string, config?: Record<string, unknown>) => axiosInner('GET', url, undefined, config),
    post: (url: string, data?: unknown, config?: Record<string, unknown>) => axiosInner('POST', url, data, config),
    put: (url: string, data?: unknown, config?: Record<string, unknown>) => axiosInner('PUT', url, data, config),
    patch: (url: string, data?: unknown, config?: Record<string, unknown>) => axiosInner('PATCH', url, data, config),
    delete: (url: string, config?: Record<string, unknown>) => axiosInner('DELETE', url, undefined, config)
  }
  function axiosInner(method: string, url: string, data?: unknown, config?: Record<string, unknown>): Promise<unknown> {
    if (method === 'GET' && (config ?? {})['method'] != null) method = String((config ?? {})['method']).toUpperCase()
    return request(method, url, data, config)
  }
}

function toLogLine(msg: unknown): string {
  if (typeof msg === 'string') return msg
  try {
    return JSON.stringify(msg) ?? String(msg)
  } catch {
    return String(msg)
  }
}

function makeSandboxConsole(
  scriptName: string,
  sink?: ((level: 'log' | 'warn' | 'error', script: string, text: string) => void) | null
): Record<string, (...args: unknown[]) => void> {
  const line = (level: 'log' | 'warn' | 'error', ...args: unknown[]): void => {
    const text = args.map(toLogLine).join(' ')
    try {
      sink?.(level, scriptName, text)
    } catch {
      /* ignore */
    }
    try {
      console.log('[script]', ...args)
    } catch {
      /* ignore */
    }
  }
  return {
    log: (...a) => line('log', ...a),
    info: (...a) => line('log', ...a),
    debug: (...a) => line('log', ...a),
    trace: () => undefined,
    warn: (...a) => line('warn', ...a),
    error: (...a) => line('error', ...a)
  }
}

/** Await a hook result with a hard timeout; rejects into the caller's catch. */
function withTimeout<T>(p: T | Promise<T>, ms: number, scriptName: string, hook: string): Promise<T> {
  const inner = Promise.resolve(p)
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${scriptName} ${hook} timed out after ${ms}ms`)), ms)
    inner.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/* Hook hard-kill plumbing: the vm {timeout} interrupt can only stop the
 * *synchronous* execution started inside runInContext, so every hook call is
 * routed through a tiny precompiled invoker script (compiled once; the hook
 * reference and its argument travel via the invoker context slots). A sync
 * `while(true){}` in a hook then raises the vm execution-timeout error
 * (ERR_SCRIPT_EXECUTION_TIMEOUT / _INTERRUPTED depending on the Node version)
 * instead of pinning the single-threaded utilityProcess forever. A hook that
 * only awaits forever still falls through to the caller's withTimeout, which
 * abandons the await. */
const hookInvokerScript = new vm.Script('__opxHook.apply(null, __opxArgs)', { filename: 'scripting:hook-invoker' })
const hookInvokerContext = vm.createContext({ __opxHook: null, __opxArgs: null })

/** Run `fn(...args)` under the vm execution interrupt; returns the hook's
 *  result (or its promise) and only throws when the synchronous segment was
 *  interrupted or the hook itself threw before its first await. */
function invokeHook(fn: AnyFn, args: unknown[], timeoutMs: number): unknown {
  const slots = hookInvokerContext as unknown as Record<string, unknown>
  slots['__opxHook'] = fn
  slots['__opxArgs'] = args
  return hookInvokerScript.runInContext(hookInvokerContext, { timeout: timeoutMs })
}

/** True when the vm execution interrupt killed the script (sync endless loop).
 *  Node >= 22 reports ERR_SCRIPT_EXECUTION_TIMEOUT, older ERR_SCRIPT_EXECUTION_INTERRUPTED. */
function isVmInterrupt(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || code === 'ERR_SCRIPT_EXECUTION_INTERRUPTED'
}

/**
 * Wrap a hook so each call is executed through vm with a hard execution
 * timeout: a synchronous endless loop in the script is interrupted and the
 * caller's catch turns it into the usual fail-open hook error, where a plain
 * `fn(ctx)` could never be stopped once it stopped yielding. The vm timeout
 * bounds only the synchronous segment; async hangs remain withTimeout's job.
 */
function hardenHook(scriptName: string, hook: string, fn: ScriptFn, timeoutMs: number): ScriptFn {
  return async (ctx: unknown) => {
    let pending: unknown
    try {
      pending = invokeHook(fn as unknown as AnyFn, [ctx], timeoutMs)
    } catch (err) {
      if (isVmInterrupt(err)) throw new Error(`timed out after ${timeoutMs}ms (synchronous execution interrupted by vm)`)
      throw err
    }
    return await pending
  }
}

export class ScriptRunnerCore {
  private executionMode: 'first' | 'all' = 'first'
  setExecutionMode(mode: 'first' | 'all'): void { this.executionMode = mode === 'all' ? 'all' : 'first' }
  private compiled: CompiledScript[] = []
  private compileErrors: string[] = []
  private environments: ScriptEnvironment[] = []
  private activeEnvironmentId?: string
  /** root of the npm-installed scripting modules (require resolves here) */
  private modulesDir: string | null = null
  private sandboxRequire: NodeJS.Require | null = null
  /** persistent state shared across scripts and invocations (in-memory) */
  resetSharedState(): void { for (const key of Object.keys(this.sharedState)) delete this.sharedState[key] }
  private sharedState: Record<string, unknown> = {}
  /** receives sandbox console output for the UI Console Log panel */
  private logSink: ((level: 'log' | 'warn' | 'error', script: string, text: string) => void) | null = null
  /** fired right before each hook invocation (worker host attributes hangs) */
  private hookStartNotify: ((script: string, hook: string) => void) | null = null

  /**
   * Wire a callback fired immediately before every hook invocation. The RPC
   * worker host uses it to know which script/hook was last entered, so a sync
   * hang (which kills the worker before any result is posted) can still be
   * reported with the exact "script "X" <hook>: X <hook> timed out…" string
   * the in-process withTimeout path produced.
   */
  setHookStartListener(fn: ((script: string, hook: string) => void) | null): void {
    this.hookStartNotify = fn
  }

  /** Snapshot of which hook kinds exist among compiled scripts (toolEnabled excluded). */
  hookCounts(): { total: number; request: boolean; response: boolean; ws: boolean } {
    return {
      total: this.compiled.length,
      request: this.compiled.some((s) => s.onBeforeRequest || s.mockApi),
      response: this.compiled.some((s) => s.onBeforeResponse),
      ws: this.compiled.some((s) => s.onWebSocketMessage)
    }
  }

  /** Notify + never throw (listener failures must not affect hook dispatch). */
  private notifyHookStart(script: string, hook: string): void {
    try {
      this.hookStartNotify?.(script, hook)
    } catch {
      /* ignore */
    }
  }
  /** hook execution budget (vm interrupt + withTimeout abandon); default 5s */
  private hookTimeoutMs = HOOK_TIMEOUT_MS

  constructor(modulesDir?: string) {
    if (modulesDir) this.setModulesDir(modulesDir)
  }

  /** Wire the sink that receives script console.log output (Console Log panel). */
  setLogSink(sink: ((level: 'log' | 'warn' | 'error', script: string, text: string) => void) | null): void {
    this.logSink = sink
  }

  /** Configure the hook execution budget (vm interrupt + withTimeout guard). */
  setHookTimeoutMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.hookTimeoutMs = Math.floor(ms)
  }

  /** Wire the directory that `require()` resolves user modules from. */
  setModulesDir(dir: string): void {
    this.modulesDir = dir
    try {
      // anchor resolution inside the modules dir (createRequire walks
      // node_modules upward from the given file path)
      this.sandboxRequire = createRequire(path.join(dir, '_resolve_anchor_.js'))
    } catch {
      this.sandboxRequire = null
    }
    this.ensureBuiltinLibs(dir)
  }

  /**
   * Create the @libs / @addons folders with the built-in library files.
   * The @libs set mirrors Proxyman's 8-file layout (atob, base64, btoa,
   * crypto-js, hashes, lodash, pako, vkBeautify — the same list its main
   * bundle enumerates; our crypto-js ships as crypto-js.js rather than its
   * `crypto-js.min.js` so `require('@libs/crypto-js')` resolves under plain
   * Node rules). pako/lodash/crypto-js are the vendored npm dist builds from
   * ./scripting-libs/ (see "Third-party notices" in README.md). User files
   * under @users survive; user files under @addons are left untouched.
   */
  private ensureBuiltinLibs(dir: string): void {
    try {
      const libsDir = path.join(dir, '@libs')
      const addonsDir = path.join(dir, '@addons')
      fs.mkdirSync(libsDir, { recursive: true })
      fs.mkdirSync(addonsDir, { recursive: true })
      // pre-parity internal helpers (btoa_helper/uuid/vkbeautify) are not part
      // of Proxyman's 8-file set — remove stale copies from older installs so
      // the directory always lands on exactly Proxyman's file list
      for (const legacy of ['btoa_helper.js', 'uuid.js', 'vkbeautify.js']) {
        try {
          fs.unlinkSync(path.join(libsDir, legacy))
        } catch {
          /* absent — nothing to clean */
        }
      }
      const writeOnce = (file: string, content: string): void => {
        const p = path.join(libsDir, file)
        if (!fs.existsSync(p)) fs.writeFileSync(p, content, 'utf8')
      }
      writeOnce('atob.js', `module.exports = (s) => Buffer.from(String(s), 'base64').toString('binary');\n`)
      writeOnce('btoa.js', `module.exports = (s) => Buffer.from(String(s), 'binary').toString('base64');\n`)
      writeOnce(
        'base64.js',
        `module.exports = {
  encode: (s) => Buffer.from(String(s), 'utf8').toString('base64'),
  decode: (s) => Buffer.from(String(s), 'base64').toString('utf8')
}\n`
      )
      writeOnce(
        'hashes.js',
        `const crypto = require('node:crypto');
const hash = (algo) => (s) => crypto.createHash(algo).update(String(s)).digest('hex');
module.exports = { md5: hash('md5'), sha1: hash('sha1'), sha256: hash('sha256'), sha512: hash('sha512') };
`
      )
      writeOnce(
        'vkBeautify.js',
        `const pretty = (text, pad) => {
  pad = pad || '  ';
  return text.replace(/>([^<])/g, '>\\n$1').replace(/([^>])</g, '$1\\n<').split('\\n').reduce((acc, line) => {
    const close = /^<\\//.test(line);
    const open = /^<[^/!?]/.test(line) && !/\\/$/.test(line) && !/<\\/.>$/.test(line);
    if (close) acc.level = Math.max(0, acc.level - 1);
    acc.out.push(pad.repeat(acc.level) + line);
    if (open) acc.level += 1;
    return acc;
  }, { out: [], level: 0 }).out.join('\\n');
};
module.exports = { xml: pretty, json: (t, pad) => JSON.stringify(JSON.parse(t), null, pad ? Number(pad) || 2 : 2), css: (t) => t, sql: (t) => t };
`
      )
      // vendored third-party libs — byte-exact npm dist files (MIT/Zlib), so
      // scripts can require('@libs/pako' | '@libs/lodash' | '@libs/crypto-js')
      writeOnce('pako.js', pakoLibSrc)
      writeOnce('lodash.js', lodashLibSrc)
      writeOnce('crypto-js.js', cryptoJsLibSrc)
      const addon = (file: string, meta: { name: string; description: string; author?: string }, code: string): void => {
        const p = path.join(addonsDir, file)
        if (fs.existsSync(p)) return
        const header = JSON.stringify(meta, null, 2)
        fs.writeFileSync(p, `/**\n  ${header.split('\n').join('\n  ')}\n**/\n${code}\n`, 'utf8')
      }
      addon('HelloWorld.js', { name: 'Hello World', description: 'Minimal addon exporting sayHello()' }, `exports.sayHello = (name) => \`Hello, \${name ?? 'world'}!\`;`)
      addon('Base64.js', { name: 'Base64', description: 'Encode/decode Base64 strings' }, `const b64 = require('../@libs/base64.js');\nexports.encode = b64.encode;\nexports.decode = b64.decode;`)
      addon('MD5.js', { name: 'MD5', description: 'MD5 hash of a string' }, `const h = require('../@libs/hashes.js');\nexports.md5 = h.md5;`)
      addon('SHA1.js', { name: 'SHA1', description: 'SHA-1 hash of a string' }, `const h = require('../@libs/hashes.js');\nexports.sha1 = h.sha1;`)
      addon('SHA256.js', { name: 'SHA256', description: 'SHA-256 hash of a string' }, `const h = require('../@libs/hashes.js');\nexports.sha256 = h.sha256;`)
      addon('SHA512.js', { name: 'SHA512', description: 'SHA-512 hash of a string' }, `const h = require('../@libs/hashes.js');\nexports.sha512 = h.sha512;`)
      addon(
        'CryptoJS.js',
        { name: 'CryptoJS', description: 'Hash and AES encrypt/decrypt strings (crypto-js)' },
        `const CryptoJS = require('../@libs/crypto-js.js');
const hex = (fn) => (s) => fn(String(s)).toString();
exports.md5 = hex(CryptoJS.MD5);
exports.sha1 = hex(CryptoJS.SHA1);
exports.sha256 = hex(CryptoJS.SHA256);
exports.sha512 = hex(CryptoJS.SHA512);
exports.encryptAES = (s, key) => CryptoJS.AES.encrypt(String(s), String(key)).toString();
exports.decryptAES = (cipher, key) => CryptoJS.AES.decrypt(String(cipher), String(key)).toString(CryptoJS.enc.Utf8);`
      )
      addon('UUID.js', { name: 'UUID', description: 'Generate a random UUID' }, `const { randomUUID } = require('node:crypto');\nexports.uuid = () => randomUUID();`)
      addon('EncodeURI.js', { name: 'Encode URI', description: 'encodeURIComponent helper' }, `exports.encode = (s) => encodeURIComponent(String(s));`)
      addon('DecodeURI.js', { name: 'Decode URI', description: 'decodeURIComponent helper' }, `exports.decode = (s) => decodeURIComponent(String(s));`)
      addon(
        'QueryToJson.js',
        { name: 'Query to JSON', description: 'Convert a URL query string to a JSON object' },
        `exports.parse = (qs) => { const o = {}; for (const part of String(qs).replace(/^\\?/, '').split('&')) { if (!part) continue; const i = part.indexOf('='); const k = decodeURIComponent(i >= 0 ? part.slice(0, i) : part); const v = i >= 0 ? decodeURIComponent(part.slice(i + 1).replace(/\\+/g, ' ')) : ''; o[k] = v; } return o; };`
      )
      addon(
        'JsonToQuery.js',
        { name: 'JSON to Query', description: 'Convert a JSON object to a URL query string' },
        `exports.stringify = (o) => Object.entries(o ?? {}).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&');`
      )
      addon(
        'FormatJSON.js',
        { name: 'Format JSON', description: 'Pretty-print a JSON string' },
        `exports.format = (t, indent) => JSON.stringify(JSON.parse(String(t)), null, Number(indent) || 2);`
      )
      addon(
        'BeautifyJSON.js',
        { name: 'Beautify JSON', description: 'Pretty-print with 4-space indent' },
        `exports.beautify = (t) => JSON.stringify(JSON.parse(String(t)), null, 4);`
      )
      addon(
        'UglifyJSON.js',
        { name: 'Uglify JSON', description: 'Minify a JSON string' },
        `exports.uglify = (t) => JSON.stringify(JSON.parse(String(t)));`
      )
      addon(
        'MinifyJSON.js',
        { name: 'Minify JSON', description: 'Minify a JSON string (alias of UglifyJSON)' },
        `exports.minify = (t) => JSON.stringify(JSON.parse(String(t)));`
      )
      addon(
        'FormatCSS.js',
        { name: 'Format CSS', description: 'Format a CSS string' },
        `exports.format = (t) => String(t).replace(/\\s*\\{\\s*/g, ' {\\n  ').replace(/;\\s*/g, ';\\n  ').replace(/\\s*\\}\\s*/g, '\\n}\\n').trim() + '\\n';`
      )
      addon(
        'MinifyCSS.js',
        { name: 'Minify CSS', description: 'Minify a CSS string' },
        `exports.minify = (t) => String(t).replace(/\\/\\*[\\s\\S]*?\\*\\//g, '').replace(/\\s+/g, ' ').replace(/\\s*([{}:;,])\\s*/g, '$1').trim();`
      )
      addon(
        'FormatXML.js',
        { name: 'Format XML', description: 'Pretty-print an XML string' },
        `const vk = require('../@libs/vkBeautify.js');\nexports.format = (t) => vk.xml(String(t), 2);`
      )
      addon(
        'MinifyXML.js',
        { name: 'Minify XML', description: 'Minify an XML string' },
        `exports.minify = (t) => String(t).replace(/>\\s+</g, '><').trim();`
      )
      addon(
        'Pako.js',
        { name: 'Pako', description: 'Compress/decompress strings with pako (deflate, gzip); strings travel as Base64' },
        `const pako = require('../@libs/pako.js');
exports.deflate = (s) => Buffer.from(pako.deflate(String(s))).toString('base64');
exports.inflate = (b64) => pako.inflate(Buffer.from(String(b64), 'base64'), { to: 'string' });
exports.gzip = (s) => Buffer.from(pako.gzip(String(s))).toString('base64');
exports.ungzip = (b64) => pako.ungzip(Buffer.from(String(b64), 'base64'), { to: 'string' });`
      )
      addon(
        'CamelCase.js',
        { name: 'Camel Case', description: 'Convert text to camelCase' },
        `exports.camel = (s) => String(s).toLowerCase().replace(/[-_\\s]+(.)?/g, (_, c) => c ? c.toUpperCase() : '');`
      )
      addon(
        'KebabCase.js',
        { name: 'Kebab Case', description: 'Convert text to kebab-case' },
        `exports.kebab = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[\\s_]+/g, '-').toLowerCase();`
      )
      addon(
        'SnakeCase.js',
        { name: 'Snake Case', description: 'Convert text to snake_case' },
        `exports.snake = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\\s-]+/g, '_').toLowerCase();`
      )
      addon(
        'StartCase.js',
        { name: 'Start Case', description: 'Capitalise each word' },
        `exports.start = (s) => String(s).replace(/[\\s_-]+/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());`
      )
      addon(
        'JWTDecode.js',
        { name: 'JWT Decode', description: 'Decode a JWT token to JSON' },
        `exports.decode = (token) => {
  const parts = String(token).replace(/^Bearer /i, '').split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  const json = (b64url) => Buffer.from(b64url.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  return { header: JSON.parse(json(parts[0])), payload: JSON.parse(json(parts[1])) };
};`
      )
      addon(
        'JSONValidator.js',
        { name: 'JSON Validator', description: 'Validate a JSON string' },
        `exports.validate = (t) => { try { JSON.parse(String(t)); return true; } catch { return false; } };`
      )
      addon(
        'DateToTimestamp.js',
        { name: 'Date to Timestamp', description: 'ISO date string to unix ms' },
        `exports.toTimestamp = (s) => Date.parse(String(s));`
      )
      addon(
        'DateToUTC.js',
        { name: 'Date to UTC', description: 'Convert a date string to UTC string' },
        `exports.toUTC = (s) => new Date(String(s)).toUTCString();`
      )
      addon(
        'Hex2rgb.js',
        { name: 'Hex to RGB', description: 'Convert #RRGGBB to rgb(...)' },
        `exports.hex2rgb = (hex) => {
  const m = /^#?([a-f\\d]{2})([a-f\\d]{2})([a-f\\d]{2})$/i.exec(String(hex).trim());
  if (!m) return hex;
  return 'rgb(' + [1, 2, 3].map((i) => parseInt(m[i], 16)).join(', ') + ')';
};`
      )
    } catch {
      // best-effort: sandbox still works without the addon folders
    }
  }

  /** require wrapper with @libs/@addons/@users prefix shortcuts. */
  private makeRequire(): NodeJS.Require | undefined {
    const req = this.sandboxRequire
    if (!req || !this.modulesDir) return undefined
    const wrapped = ((id: string): unknown => {
      if (typeof id === 'string' && (id.startsWith('@libs/') || id.startsWith('@addons/') || id.startsWith('@users/'))) {
        const parts = id.split('/')
        const ns = parts[0]
        const rest = parts.slice(1).join('/')
        return req(path.join(this.modulesDir!, ns, rest))
      }
      return req(id)
    }) as NodeJS.Require
    wrapped.resolve = req.resolve.bind(req)
    return wrapped
  }

  /** Proxyman-style sandbox globals injected alongside console/Buffer. */
  private makeGlobals(): Record<string, unknown> {
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
    return {
      Buffer,
      fs,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      axios: makeAxios(),
      atob: (s: string): string => Buffer.from(String(s), 'base64').toString('binary'),
      btoa: (s: string): string => Buffer.from(String(s), 'binary').toString('base64'),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      sleep,
      abort: (): never => {
        throw new Error('__script_abort__')
      },
      sharedState: this.sharedState,
      __stringifyJSON: stringifyScriptJson,
      clearSharedState: (): void => {
        for (const k of Object.keys(this.sharedState)) delete this.sharedState[k]
      },
      isFileExists: (p: string): boolean => {
        try {
          return fs.existsSync(expandScriptPath(String(p)))
        } catch {
          return false
        }
      },
      writeToFile: (content: unknown, filePath: string, options?: { binary?: boolean; appendFile?: boolean }): void => {
        const data = Buffer.isBuffer(content) ? content : ArrayBuffer.isView(content) ? Buffer.from(content.buffer, content.byteOffset, content.byteLength) : Buffer.from(typeof content === 'object' ? stringifyScriptJson(content) : String(content), 'utf8')
        if (options?.appendFile) fs.appendFileSync(expandScriptPath(String(filePath)), data)
        else fs.writeFileSync(expandScriptPath(String(filePath)), data)
      }
    }
  }

  getModulesDir(): string | null {
    return this.modulesDir
  }

  setEnvironments(environments: ScriptEnvironment[], activeEnvironmentId?: string): void {
    this.environments = Array.isArray(environments) ? environments : []
    this.activeEnvironmentId = activeEnvironmentId
  }

  private activeEnvironmentVars(): Record<string, string> {
    const env = this.environments.find((e) => e.id === this.activeEnvironmentId)
    return env?.vars ? { ...env.vars } : {}
  }

  /** Compile and cache scripts; failures are recorded and skipped. */
  setScripts(entries: ScriptEntry[]): void {
    this.compiled = []
    this.compileErrors = []
    const requireFn = this.makeRequire()
    const globals = this.makeGlobals()
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry.enabled) continue
      try {
        const sandbox: Record<string, unknown> = {
          console: makeSandboxConsole(entry.name || entry.id, this.logSink),
          ...globals
        }
        if (requireFn) sandbox['require'] = requireFn
        const script = new vm.Script(entry.code, { filename: `script:${entry.name || entry.id}` })
        script.runInNewContext(sandbox, { timeout: 500 })
        // Native hooks plus Proxyman-style aliases: onRequest(context, url,
        // request), onResponse(context, url, request, response) and
        // onWebsocket(context, url, request, response, message) mutate the
        // same request/response parts, so Proxyman scripts run unchanged.
        const onBeforeRequest = entry.runOnRequest === false ? undefined : asFn(sandbox['onBeforeRequest']) ?? wrapPmRequest(entry, asFn(sandbox['onRequest']))
        const onBeforeResponse = entry.runOnResponse === false && !entry.mockApi ? undefined : asFn(sandbox['onBeforeResponse']) ?? wrapPmResponse(entry, asFn(sandbox['onResponse']))
        const onConnect = asFn(sandbox['onConnect'])
        const onWebSocketMessage = entry.runOnWebSocket === false ? undefined : asFn(sandbox['onWebSocketMessage']) ?? wrapPmWebsocket(entry, asFn(sandbox['onWebsocket']), sandbox)
        if (!onBeforeRequest && !onBeforeResponse && !onConnect && !onWebSocketMessage) {
          if (!['onBeforeRequest', 'onRequest', 'onBeforeResponse', 'onResponse', 'onConnect', 'onWebSocketMessage', 'onWebsocket'].some(key => typeof sandbox[key] === 'function')) this.compileErrors.push(`script "${entry.name}": exports no hooks (onBeforeRequest|onRequest / onBeforeResponse|onResponse / onConnect / onWebSocketMessage|onWebsocket)`)
          continue
        }
        let urlMatcher: RegExp | undefined
        if (entry.url && entry.url.trim()) {
          urlMatcher = urlPatternToRegExp(entry.url, entry.isRegex)
        }
        // route every hook through the vm hard-kill invoker (see hardenHook)
        const guarded = (hook: string, fn: ScriptFn | undefined): ScriptFn | undefined =>
          fn ? hardenHook(entry.name, hook, fn, this.hookTimeoutMs) : undefined
        this.compiled.push({ entry, mockApi: entry.mockApi, id: entry.id, name: entry.name, urlMatcher, onBeforeRequest: guarded('onBeforeRequest', onBeforeRequest), onBeforeResponse: guarded('onBeforeResponse', onBeforeResponse), onConnect: guarded('onConnect', onConnect), onWebSocketMessage: guarded('onWebSocketMessage', onWebSocketMessage), source: entry.code, sandbox })
      } catch (err) {
        this.compileErrors.push(`script "${entry.name}" failed to compile: ${(err as Error).message}`)
      }
    }
  }

  getCompileErrors(): string[] {
    return [...this.compileErrors]
  }

  /** master switch (CLI `scripting off`); absent = enabled */
  toolEnabled: boolean | undefined = undefined

  hasScripts(): boolean {
    return this.toolEnabled !== false && this.compiled.length > 0
  }

  /** True when any enabled script hooks the response phase (forces buffering). */
  hasResponseScripts(): boolean {
    return this.toolEnabled !== false && this.compiled.some((s) => s.onBeforeResponse)
  }

  /** True when any enabled script hooks the request phase (forces buffering). */
  hasRequestScripts(): boolean {
    return this.toolEnabled !== false && this.compiled.some((s) => s.onBeforeRequest || s.mockApi)
  }

  /** True when any enabled script hooks WS messages (enables frame-rewrite mode). */
  hasWebSocketHooks(): boolean {
    return this.toolEnabled !== false && this.compiled.some((s) => s.onWebSocketMessage)
  }

  private applicable(url: string, method?: string, body?: Buffer): CompiledScript[] {
    if (this.toolEnabled === false) return []
    const matches = this.compiled.filter((s) => matchesRequestRule(s.entry, url, method ?? 'CONNECT', body, method === undefined))
    return this.executionMode === 'all' ? matches : matches.slice(0, 1)
  }

  /** Run every applicable script's onConnect; applies request retargeting. */
  async runOnConnect(input: ScriptConnectInput): Promise<ScriptConnectOutput> {
    const logs: string[] = []
    const errors: string[] = []
    const relevant = this.applicable(input.url).filter(s => s.onConnect)
    if (relevant.length === 0) {
      return { ran: false, host: input.host, port: input.port, scheme: input.scheme, logs, errors }
    }
    let ran = false
    let host = input.host
    let port = input.port
    let scheme = input.scheme
    const env = this.activeEnvironmentVars()
    for (const script of relevant) {
      const fn = script.onConnect!
      ran = true
      const request: ScriptConnectPart = { url: input.url, host, port, scheme }
      const ctx: ScriptConnectContext = {
        request,
        environment: { ...env },
        log: (msg: unknown) => {
          logs.push(toLogLine(msg))
        }
      }
      try {
        await withTimeout(fn(ctx), this.hookTimeoutMs, script.name, 'onConnect')
        host = String(request.host ?? host)
        const parsedPort = parseInt(String(request.port ?? ''), 10)
        port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : port
        if (request.scheme === 'http' || request.scheme === 'https') scheme = request.scheme
      } catch (err) {
        errors.push(`script "${script.name}" onConnect: ${(err as Error).message}`)
      }
    }
    return { ran, host, port, scheme, logs, errors }
  }

  /** Run every applicable script's onBeforeRequest against the request. */
  async runBeforeRequest(input: ScriptRunInput): Promise<ScriptRunOutput> {
    const logs: string[] = []
    const errors: string[] = []
    const relevant = this.applicable(input.url, input.method, input.body).filter((s) => s.onBeforeRequest)
    const record = entriesToRecord(input.headers)
    if (relevant.length === 0) {
      return { ran: false, headers: input.headers, body: input.body, logs, errors }
    }
    const env = this.activeEnvironmentVars()
    // byte-exact body + live URL are the single source of truth, so the
    // Proxyman facade (typed body, host/port/scheme/queries) and the native
    // hooks mutate the same state (binary bodies pass through untouched)
    let curBytes = input.body
    let curUrl = input.url
    let curMethod = input.method
    const style: ScriptFlowStyle = {}
    let bodyFilePath: string | undefined, preserveHostHeader: boolean | undefined
    const source: PmFacadeSource = {
      method: curMethod,
      headers: record,
      getUrl: () => curUrl,
      setUrl: (u) => {
        curUrl = u
      },
      getBytes: () => curBytes,
      setBytes: (b) => {
        curBytes = b
      }
    }
    let ran = false
    const runTabs: Record<string, string> = {}
    for (const script of relevant) {
      const fn = script.onBeforeRequest!
      ran = true
      source.method = curMethod
      const request: ScriptRequestPart = {
        method: curMethod,
        get url() {
          return curUrl
        },
        set url(v: string) {
          curUrl = String(v)
        },
        headers: record,
        get rawBody(): unknown {
          return new Uint8Array(curBytes)
        },
        set rawBody(v: unknown) {
          curBytes = toBufferLike(v)
        },
        queries: parseQueryParams(curUrl),
        get body() {
          return curBytes.toString('utf8')
        },
        set body(v: string) {
          curBytes = typeof v === 'string' ? Buffer.from(v, 'utf8') : toBufferLike(v)
        },
        json(): unknown {
          try {
            return JSON.parse(curBytes.toString('utf8')) as unknown
          } catch {
            return undefined
          }
        },
        ...makeHeaderOps(record)
      }
      const ctx: ScriptRequestContext = {
        pmMetadata: { flow: input.flow }, pmSharedState: this.sharedState,
        request,
        environment: { ...env },
        pmCustomTabs: runTabs,
        log: (msg: unknown) => {
          logs.push(toLogLine(msg))
        },
        setHeader: (n, v) => request.setHeader(n, v),
        removeHeader: (n) => request.removeHeader(n)
      }
      attachPm(ctx, source)
      try {
        this.notifyHookStart(script.name, 'onBeforeRequest')
        await withTimeout(fn(ctx), this.hookTimeoutMs, script.name, 'onBeforeRequest')
        Object.assign(style, ctx.pmStyle)
        bodyFilePath = ctx.pmBodyFilePath ?? bodyFilePath
        preserveHostHeader = ctx.pmPreserveHostHeader ?? preserveHostHeader
      } catch (err) {
        if ((err as Error).message === '__script_abort__') errors.push(`script "${script.name}" onBeforeRequest: aborted`)
        else errors.push(`script "${script.name}" onBeforeRequest: ${(err as Error).message}`)
      }
      curMethod = source.method
    }
    if (!ran) {
      return { ran, headers: input.headers, body: input.body, logs, errors }
    }
    // Preserve original bytes when scripts left the body untouched (binary-safe fast path).
    const nextBody = curBytes.equals(input.body) ? input.body : curBytes
    return {
      ran,
      headers: recordToEntries(record),
      body: nextBody,
      url: curUrl !== input.url ? curUrl : undefined,
      method: curMethod !== input.method ? curMethod : undefined,
      customTabs: Object.keys(runTabs).length > 0 ? runTabs : undefined,
      style: Object.keys(style).length ? style : undefined, bodyFilePath, preserveHostHeader,
      logs,
      errors
    }
  }

  /** Run every applicable script's onBeforeResponse against the response. */
  async runBeforeResponse(input: ScriptResponseRunInput): Promise<ScriptResponseRunOutput> {
    const logs: string[] = []
    const errors: string[] = []
    const relevant = this.applicable(input.url, input.method, input.requestBody).filter((s) => s.onBeforeResponse && (input.mockOnly ? s.mockApi : !s.mockApi))
    if (relevant.length === 0) {
      return { ran: false, status: input.status, statusMessage: input.statusMessage, headers: input.headers, body: input.body, logs, errors }
    }
    const record = entriesToRecord(input.headers)
    let ran = false
    let status = input.status
    let statusMessage = input.statusMessage
    let bodyFilePath = ''
    const style: ScriptFlowStyle = {}
    const runTabs: Record<string, string> = {}
    const env = this.activeEnvironmentVars()
    // byte-exact body is the single source of truth (binary-safe, shared with
    // the Proxyman facade); bodyFilePath maps a local file as the body
    let curBytes = input.body
    const source: PmFacadeSource = {
      method: input.method,
      headers: record,
      getUrl: () => input.url,
      setUrl: () => {
        /* the response is not retargetable */
      },
      getBytes: () => curBytes,
      setBytes: (b) => {
        curBytes = b
      }
    }
    for (const script of relevant) {
      const fn = script.onBeforeResponse!
      ran = true
      let curBodyFilePath = bodyFilePath
      const state = { statusCode: status, statusMessage, bodyFilePath: curBodyFilePath }
      const request: ScriptRequestPart = {
        method: input.method,
        url: input.url,
        headers: entriesToRecord(input.requestHeaders ?? []),
        queries: parseQueryParams(input.url),
        get body() {
          return (input.requestBody ?? Buffer.alloc(0)).toString('utf8')
        },
        set body(v: string) {
          curBytes = typeof v === 'string' ? Buffer.from(v, 'utf8') : toBufferLike(v)
        },
        json(): unknown {
          try {
            return parseScriptJson((input.requestBody ?? Buffer.alloc(0)).toString('utf8'))
          } catch {
            return undefined
          }
        },
        ...makeHeaderOps(record)
      }
      const response: ScriptResponsePart = {
        get status() {
          return state.statusCode
        },
        set status(v: number) {
          state.statusCode = Number(v) || state.statusCode
        },
        get statusMessage() {
          return state.statusMessage
        },
        set statusMessage(v: string) {
          state.statusMessage = String(v)
        },
        headers: record,
        get rawBody(): unknown {
          return new Uint8Array(curBytes)
        },
        set rawBody(v: unknown) {
          curBytes = toBufferLike(v)
        },
        get body() {
          return curBytes.toString('utf8')
        },
        set body(v: string) {
          curBytes = typeof v === 'string' ? Buffer.from(v, 'utf8') : toBufferLike(v)
        },
        get bodyFilePath() {
          return curBodyFilePath
        },
        set bodyFilePath(v: string) {
          curBodyFilePath = String(v ?? '')
        },
        json(): unknown {
          try {
            return JSON.parse(curBytes.toString('utf8')) as unknown
          } catch {
            return undefined
          }
        },
        ...makeHeaderOps(record),
        replaceInBody(search: string, replace: string): void {
          const text = curBytes.toString('utf8').split(String(search)).join(String(replace))
          curBytes = Buffer.from(text, 'utf8')
        }
      }
      const ctx: ScriptResponseContext = {
        pmMetadata: { flow: input.flow }, pmSharedState: this.sharedState,
        request,
        response,
        environment: { ...env },
        pmCustomTabs: runTabs,
        log: (msg: unknown) => {
          logs.push(toLogLine(msg))
        },
        setHeader: (n, v) => response.setHeader(n, v),
        removeHeader: (n) => response.removeHeader(n),
        replaceInBody: (s, r) => response.replaceInBody(s, r)
      }
      attachPm(ctx, source, state)
      Object.defineProperty(ctx, '__pmRequestSource', { value: {
        method: input.method, headers: entriesToRecord(input.requestHeaders ?? []),
        getUrl: () => input.url, setUrl: () => {},
        getBytes: () => input.requestBody ?? Buffer.alloc(0), setBytes: () => {}
      } satisfies PmFacadeSource })
      try {
        this.notifyHookStart(script.name, 'onBeforeResponse')
        await withTimeout(fn(ctx), this.hookTimeoutMs, script.name, 'onBeforeResponse')
        Object.assign(style, ctx.pmStyle)
      } catch (err) {
        if ((err as Error).message === '__script_abort__') errors.push(`script "${script.name}" onBeforeResponse: aborted`)
        else errors.push(`script "${script.name}" onBeforeResponse: ${(err as Error).message}`)
      }
      status = state.statusCode
      statusMessage = state.statusMessage
      bodyFilePath = state.bodyFilePath || curBodyFilePath
    }
    if (!ran) {
      return { ran, status: input.status, statusMessage: input.statusMessage, headers: input.headers, body: input.body, logs, errors }
    }
    const nextBody = curBytes.equals(input.body) ? input.body : curBytes
    return { ran, status, statusMessage, headers: recordToEntries(record), body: nextBody, bodyFilePath: bodyFilePath || undefined, customTabs: Object.keys(runTabs).length > 0 ? runTabs : undefined, style: Object.keys(style).length ? style : undefined, logs, errors }
  }

  /**
   * Run applicable scripts' onWebSocketMessage against one complete message.
   * The payload may be replaced (re-encoded to text) or dropped.
   */
  async runOnWebSocketMessage(input: ScriptWsMessageInput): Promise<ScriptWsMessageOutput> {
    return this.runWsScope(this.applicable(input.url ?? '', input.handshake?.method ?? 'GET', input.handshake?.body).filter((s) => s.onWebSocketMessage), input)
  }

  /**
   * Per-connection WS scope: re-evaluates each applicable WS script source in
   * a fresh sandbox so top-level state (message counters) is per-connection,
   * matching Proxyman ("the code at the top runs once per connection").
   * Returns null when no WS script applies to the URL.
   */
  createWsScope(url: string, metadata?: ScriptWsMetadata): ((input: ScriptWsMessageInput) => Promise<ScriptWsMessageOutput>) | null {
    const scope: CompiledScript[] = []
    for (const s of this.applicable(url, metadata?.handshake?.method ?? 'GET', metadata?.handshake?.body)) {
      if (!s.onWebSocketMessage) continue
      if (s.urlMatcher && !s.urlMatcher.test(url)) continue
      scope.push(this.reEvaluateForWs(s))
    }
    if (scope.length === 0) return null
    return (input) => this.runWsScope(scope, { ...metadata, ...input, url: input.url ?? url, flow: input.flow ?? metadata?.flow, handshake: input.handshake ?? metadata?.handshake })
  }

  /** Re-run a WS script's source in a fresh sandbox (per-connection state). */
  private reEvaluateForWs(s: CompiledScript): CompiledScript {
    try {
      const sandbox: Record<string, unknown> = {
        console: makeSandboxConsole(s.name, this.logSink),
        ...this.makeGlobals()
      }
      if (this.sandboxRequire) sandbox['require'] = this.sandboxRequire
      const script = new vm.Script(s.source, { filename: `script:${s.name}` })
      script.runInNewContext(sandbox, { timeout: 500 })
      const fn = asFn(sandbox['onWebSocketMessage']) ?? wrapPmWebsocket(s.entry, asFn(sandbox['onWebsocket']), sandbox)
      if (fn) return { ...s, sandbox, onWebSocketMessage: hardenHook(s.name, 'onWebSocketMessage', fn, this.hookTimeoutMs) }
    } catch {
      /* fall back to the originally compiled instance */
    }
    return s
  }

  private async runWsScope(scope: CompiledScript[], input: ScriptWsMessageInput): Promise<ScriptWsMessageOutput> {
    const logs: string[] = []
    const errors: string[] = []
    if (scope.length === 0) {
      return { ran: false, dropped: false, payload: input.payload, logs, errors }
    }
    let ran = false
    let dropped = false
    let close = false
    const toClient: WsInject[] = []
    const toServer: WsInject[] = []
    let payload = input.payload
    const isBinary = input.isBinary
    const env = this.activeEnvironmentVars()
    for (const script of scope) {
      if (dropped || close) break
      const fn = script.onWebSocketMessage!
      let curPayload = isBinary ? payload.toString('base64') : payload.toString('utf8')
      let dropFlag = false
      const ctx: ScriptWsMessageContext = {
        pmMetadata: input, pmSharedState: this.sharedState,
        direction: input.direction,
        isBinary,
        get payload() {
          return curPayload
        },
        setPayload(next: string): void {
          curPayload = String(next)
        },
        drop(): void {
          dropFlag = true
        },
        url: input.url,
        pmToClient: toClient,
        pmToServer: toServer,
        environment: { ...env },
        log: (msg: unknown) => {
          logs.push(toLogLine(msg))
        }
      }
      try {
        await withTimeout(fn(ctx), this.hookTimeoutMs, script.name, 'onWebSocketMessage')
        ran = true
        if (dropFlag) {
          dropped = true
        } else if (ctx.pmClose) {
          close = true
        } else if (isBinary) {
          const next = Buffer.from(curPayload, 'base64')
          if (!next.equals(payload)) payload = next
        } else {
          const next = Buffer.from(curPayload, 'utf8')
          if (!next.equals(payload)) payload = next
        }
      } catch (err) {
        errors.push(`script "${script.name}" onWebSocketMessage: ${(err as Error).message}`)
      }
    }
    return { ran, dropped, close, payload, logs, errors, toClient, toServer }
  }

  /** Log lines collected by compile-time failures, surfaced via capture notes. */
  flushCompileErrors(): string[] {
    const out = this.compileErrors
    this.compileErrors = []
    return out
  }
}

/** URL query parser for ctx.request.queries (tolerant of malformed escapes). */
function parseQueryParams(url: string): Record<string, string> {
  const qi = url.indexOf('?')
  if (qi < 0) return {}
  const out: Record<string, string> = {}
  for (const pair of url.slice(qi + 1).split('&')) {
    if (!pair) continue
    const eq = pair.indexOf('=')
    let k = eq >= 0 ? pair.slice(0, eq) : pair
    let v = eq >= 0 ? pair.slice(eq + 1) : ''
    try {
      k = decodeURIComponent(k)
      v = decodeURIComponent(v.replace(/\+/g, ' '))
    } catch {
      /* keep raw on malformed escapes */
    }
    out[k] = v
  }
  return out
}
