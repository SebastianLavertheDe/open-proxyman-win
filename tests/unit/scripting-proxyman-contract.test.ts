import { describe, expect, it } from 'vitest'
import { ScriptRunnerCore, parseScriptJson, stringifyScriptJson } from '../../src/engine/scripting'
import type { ScriptEntry } from '../../src/shared/protocol'

const json = [{ name: 'Content-Type', value: 'application/json' }]
const entry = (id: string, code: string, extra: Partial<ScriptEntry> = {}): ScriptEntry => ({ id, name: id, enabled: true, url: 'https://fixture.test/*', code, ...extra })
const input = (body = '{"ok":true}') => ({ method: 'POST', url: 'https://fixture.test/users?x=1', headers: json, body: Buffer.from(body), flow: { id: 'flow-37', clientName: 'fixture.exe', serverPort: 443 } })
const response = () => ({ ...input('{"answer":42}'), requestBody: Buffer.from('{"operationName":"GetUser"}'), requestHeaders: [{ name: 'X-Request', value: 'actual' }, ...json], status: 200, statusMessage: 'OK' })

describe('Proxyman scripting data contract', () => {
  it('commits nested JSON mutations without assigning body again and preserves integer precision', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('modify', 'function onRequest(c,u,r){r.body.nested.value=2;r.body.added=true;return r}')])
    const result = await core.runBeforeRequest(input('{"id":9007199254740993,"nested":{"value":1}}'))
    expect(result.errors).toEqual([])
    expect(result.body.toString()).toBe('{"id":9007199254740993,"nested":{"value":2},"added":true}')
  })

  it('keeps raw bytes unchanged when parsed JSON is only read', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('read', 'function onRequest(c,u,r){console.log(String(r.body.id))}')])
    const before = input('{ "id": 9007199254740993, "safe": 2.00 }\n')
    expect((await core.runBeforeRequest(before)).body).toEqual(before.body)
  })

  it('supports returned replacement objects and serializes after replacement headers', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('replace', 'function onRequest(){return {method:"PUT",path:"/changed",headers:{"Content-Type":"application/json","X-Replaced":"yes"},body:{value:1}}}')])
    const result = await core.runBeforeRequest({ ...input('text'), headers: [{ name: 'Content-Type', value: 'text/plain' }] })
    expect(result.errors).toEqual([])
    expect(result.method).toBe('PUT')
    expect(result.url).toBe('https://fixture.test/changed?x=1')
    expect(result.headers).toContainEqual({ name: 'X-Replaced', value: 'yes' })
    expect(result.body.toString()).toBe('{"value":1}')
  })

  it('passes actual context, request headers and request JSON to onResponse', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('context', 'function onResponse(c,u,r,s){s.body={id:c.flow.id,client:c.flow.clientName,rule:c.matchingRule,method:c.matchingMethod,request:r.body.operationName,header:r.headers["X-Request"],sameState:c.sharedState===sharedState};return s}', { method: 'POST' })])
    const result = await core.runBeforeResponse(response())
    expect(result.errors).toEqual([])
    expect(JSON.parse(result.body.toString())).toEqual({ id: 'flow-37', client: 'fixture.exe', rule: 'https://fixture.test/*', method: 'POST', request: 'GetUser', header: 'actual', sameState: true })
  })

  it('returns HTTP color and comment for capture persistence', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('style', 'function onResponse(c,u,r,s){s.color="green";s.comment="Status "+s.statusCode;return s}')])
    const result = await core.runBeforeResponse(response())
    expect(result.style).toEqual({ color: 'green', comment: 'Status 200' })
  })

  it('matches only the first script by default and provides an explicit all mode', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('one', 'function onRequest(c,u,r){r.headers.One="1"}'), entry('two', 'function onRequest(c,u,r){r.headers.Two="2"}')])
    const first = await core.runBeforeRequest(input())
    expect(first.headers.some(header => header.name === 'One')).toBe(true)
    expect(first.headers.some(header => header.name === 'Two')).toBe(false)
    core.setExecutionMode('all')
    const all = await core.runBeforeRequest(input())
    expect(all.headers.some(header => header.name === 'One')).toBe(true)
    expect(all.headers.some(header => header.name === 'Two')).toBe(true)
  })

  it('preserves project native hooks alongside Proxyman aliases', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('native', 'function onBeforeRequest(c){c.setHeader("X-Native","kept");c.request.body="native"}')])
    const result = await core.runBeforeRequest(input())
    expect(result.body.toString()).toBe('native')
    expect(result.headers).toContainEqual({ name: 'X-Native', value: 'kept' })
  })

  it('provides immutable handshake observations and real flow metadata to WebSocket scripts', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('ws', 'function onWebsocket(c,u,r,s,m){return {data:[c.flow.id,r.headers["X-Handshake"],s.statusCode,s.headers.Upgrade,m.data].join("|")}}', { url: 'wss://fixture.test/*' })])
    const scope = core.createWsScope('wss://fixture.test/socket', { flow: { id: 'ws-8' }, handshake: { method: 'GET', headers: [{ name: 'X-Handshake', value: 'actual' }], status: 101, responseHeaders: [{ name: 'Upgrade', value: 'websocket' }] } })!
    const result = await scope({ direction: 'receive', isBinary: false, payload: Buffer.from('hello') })
    expect(result.errors).toEqual([])
    expect(result.payload.toString()).toBe('ws-8|actual|101|websocket|hello')
  })

  it('preserves repeated form fields when structured bodies are mutated', async () => {
    const core = new ScriptRunnerCore()
    core.setScripts([entry('form', 'function onRequest(c,u,r){r.body.tags.push("c");return r}')])
    const result = await core.runBeforeRequest({ ...input('tags=a&tags=b'), headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }] })
    expect(result.errors).toEqual([])
    expect(result.body.toString()).toBe('tags=a&tags=b&tags=c')
  })

  it('preserves exponent/decimal precision and rejects invalid JSON', () => {
    const parsed = parseScriptJson('{"id":9007199254740993,"decimal":0.10000000000000001,"huge":1e400,"safe":42,"text":"12"}')
    expect(stringifyScriptJson(parsed)).toBe('{"id":9007199254740993,"decimal":0.10000000000000001,"huge":1e400,"safe":42,"text":"12"}')
    expect(() => parseScriptJson('{"bad":01}')).toThrow()
    expect(() => stringifyScriptJson({ cycle: (() => { const value: Record<string, unknown> = {}; value.self = value; return value })() })).toThrow(/circular/)
  })
})
