import { describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { createDefaultRules } from '../../src/shared/defaultRules'
import type { Transaction } from '../../src/shared/protocol'
import { matchesRequestRule, extractGraphQLOperationNames } from '../../src/engine/rule-match'
import { decodeRulesConfig, applyRulesConfig, encodeRulesConfig } from '../../src/shared/rules-config'
import { encodeProxymanSessionV2, proxymanLogToTransactions, decodeProxymanLogV2 } from '../../src/main/proxymanlogv2'
import { decodeMessagePack } from '../../src/renderer/src/utils/messagepack'
import { mergeOpenAiSse, parseSse } from '../../src/renderer/src/utils/sse'
import { inspectWebSocketPayload } from '../../src/renderer/src/utils/websocketPreview'
import { CODE_GENERATORS, generateRequestCode, toFetch, toNodeHttp } from '../../src/renderer/src/utils/codegen'
import { createMcpDispatcher, redactMcpValue, type McpToolDependencies } from '../../src/main/mcp-tools'
import { androidAction } from '../../src/main/android-adb'
import { CaptureStore } from '../../src/engine/capture'
import { processLocalResponse } from '../../src/engine/local-response'
import type { RelayEnv } from '../../src/engine/http-relay'

function flow(): Transaction {
  return { id:'binary',seq:1,state:'complete',startedAt:1234,pinned:true,clientAddress:'192.0.2.3',client:{processName:'test.exe',pid:42},comment:'keep',
    request:{method:'POST',scheme:'https',host:'example.test',port:443,path:'/api?x=1',httpVersion:'2.0',headers:[{name:'X-Name',value:'测试'},{name:'Content-Type',value:'application/octet-stream'}],body:Buffer.from([0,255,128,39]).toString('base64'),bodySize:4},
    response:{status:201,statusMessage:'Created',httpVersion:'2.0',headers:[],body:Buffer.from('ok').toString('base64'),bodySize:2},
    wsFrames:[{direction:'send',opcode:2,masked:true,payloadLength:4,data:Buffer.from([0,255,128,39]).toString('base64'),timestamp:1234}] }
}

describe('functional completion: matching and native migration', () => {
  it('selects GraphQL operations and methods together, including batched and URL requests', () => {
    const rule={url:'https://example.test/graphql',method:'POST',graphqlQueryName:'OnlyA'}
    const body=JSON.stringify([{operationName:'OnlyA',query:'query Unused { id }'},{query:'mutation OnlyB { id }'}])
    expect(extractGraphQLOperationNames(rule.url,body)).toEqual(['OnlyA','OnlyB'])
    expect(matchesRequestRule(rule,rule.url,'POST',body)).toBe(true)
    expect(matchesRequestRule(rule,rule.url,'GET',body)).toBe(false)
    expect(matchesRequestRule({...rule,graphqlQueryName:'Unused'},rule.url,'POST',body)).toBe(false)
    expect(matchesRequestRule({url:'*',graphqlQueryName:'OnlyA'},rule.url+'?operationName=OnlyA','GET')).toBe(true)
    expect(matchesRequestRule(rule,rule.url,'POST',undefined,true)).toBe(true)
    expect(matchesRequestRule(rule,rule.url,'POST')).toBe(false)
  })
  it('bounds exact, partial-regex and subpath matches', () => {
    expect(matchesRequestRule({url:'example',isRegex:true},'https://example.test','GET')).toBe(false)
    expect(matchesRequestRule({url:'example',isRegex:true,fullMatchingRegex:false},'https://example.test','GET')).toBe(true)
    expect(matchesRequestRule({url:'https://example.test/api',includeSubpaths:true},'https://example.test/api/one','GET')).toBe(true)
    expect(matchesRequestRule({url:'https://example.test/api',includeSubpaths:true},'https://example.test/apix','GET')).toBe(false)
    expect(matchesRequestRule({url:'[',isRegex:true},'anything','GET')).toBe(false)
  })
  it('keeps disabled native ancestors disabled and accepts original method fields', () => {
    const patch=decodeRulesConfig({mapLocal:{isEnabled:true,nodes:[{id:'folder',name:'Folder',ruleType:'RULE_TREE_NODE_TYPE_FOLDER',isEnabled:false,children:[{id:'rule',isEnabled:true,entry:{id:'native',url:'*',method:{exactHTTPMethod:{name:'POST'}},graphQLQueryName:'OnlyA',localFile:{path:'C:\\fixture.json'}}}]}]}})!
    expect(patch.mapLocal?.[0]).toMatchObject({id:'native',enabled:false,method:'POST',graphqlQueryName:'OnlyA',filePath:'C:\\fixture.json',folder:'Folder'})
  })
  it('empty override clears only the selected imported collection', () => {
    const rules=createDefaultRules({mapLocal:[{id:'old',enabled:true,url:'*',filePath:'old.json'}],scripts:[{id:'s',enabled:true,url:'*',name:'S',code:'function onRequest(c,r){return r}'}]})
    const patch=decodeRulesConfig({mapLocal:{nodes:[]}})!
    expect(applyRulesConfig(rules,patch,'override').mapLocal).toEqual([])
    expect(applyRulesConfig(rules,patch,'override').scripts).toHaveLength(1)
    expect(applyRulesConfig(rules,patch,'append').mapLocal).toHaveLength(1)
    const roundtrip=decodeRulesConfig(encodeRulesConfig(rules))!
    expect(roundtrip.mapLocal?.[0].filePath).toBe('old.json')
  })
  it('writes an actual SessionV2 ZIP and preserves binary data and flow style', () => {
    const source=flow(), archive=encodeProxymanSessionV2([source])
    expect(archive.subarray(0,2).toString()).toBe('PK')
    const decoded=decodeProxymanLogV2(archive)
    expect(decoded.flows).toHaveLength(1)
    const restored=proxymanLogToTransactions(archive)[0]
    expect(restored.request.body).toBe(source.request.body)
    expect(restored.response?.body).toBe(source.response?.body)
    expect(restored.comment).toBe('keep')
    expect(restored.wsFrames?.[0].data).toBe(source.wsFrames![0].data)
  })
})

describe('functional completion: body inspectors and code generators', () => {
  it('decodes nested MessagePack, binary and unsafe integers without rounding', () => {
    expect(decodeMessagePack(Uint8Array.from([0x82,0xa1,0x61,0x92,1,0xc3,0xa1,0x62,0xc4,2,0,255]))).toEqual({a:[1,true],b:{$binary:'AP8=',byteLength:2}})
    expect(decodeMessagePack(Uint8Array.from([0xcf,255,255,255,255,255,255,255,255]))).toBe('18446744073709551615')
    expect(()=>decodeMessagePack(Uint8Array.from([0xdb,0,0,1,0]))).toThrow('Truncated')
  })
  it('parses SSE multiline fields and replaces Responses completion snapshots', () => {
    expect(parseSse(': heartbeat\r\nid: 1\r\ndata: a\r\ndata: b\r\n\r\n',false)[0]).toMatchObject({id:'1',data:'a\nb'})
    const events=[{type:'response.output_text.delta',delta:'好'},{type:'response.output_text.delta',delta:'好'},{type:'response.output_text.done',text:'好好'},{type:'response.completed',response:{output:[{content:[{type:'output_text',text:'好好'}]}]}}]
    expect(mergeOpenAiSse(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')).text).toBe('好好')
    const chat=[{choices:[{index:0,delta:{content:'你好'}}]},{choices:[{index:0,delta:{content:'世界'}}]}]
    expect(mergeOpenAiSse(chat.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n').text).toBe('你好世界')
  })
  it('inspects JSON and protobuf WebSocket bytes', () => {
    expect(inspectWebSocketPayload(Buffer.from('{"a":1}').toString('base64')).json).toEqual({a:1})
    expect(inspectWebSocketPayload(Buffer.from([8,150,1]).toString('base64')).protobuf).toContain('150')
  })
  it('executes generated fetch and Node requests against byte-checking fake transports', async () => {
    const source=flow(), calls:any[]=[]
    await runInNewContext('(async()=>{'+toFetch(source)+'})()', {Uint8Array,atob,console:{log(){}},fetch:async(url:string,options:any)=>{calls.push({url,...options});return {status:200,text:async()=>''}}})
    expect(calls[0].url).toBe('https://example.test/api?x=1')
    expect(Buffer.from(calls[0].body)).toEqual(Buffer.from([0,255,128,39]))
    expect(calls[0].headers['X-Name']).toBe('测试')
    runInNewContext(toNodeHttp(source).replace(/^import transport[^\n]+\n/,''),{Buffer,console:{error(){}},transport:{request:(url:string,options:any)=>{calls.push({url,...options});return {on(){},end(body:Buffer){calls.push(body)}}}}})
    expect(calls[1].method).toBe('POST')
    expect(calls[2]).toEqual(Buffer.from([0,255,128,39]))
  })
  it('all advertised generators retain binary payloads', () => {
    const source=flow()
    expect(CODE_GENERATORS.length).toBeGreaterThanOrEqual(18)
    for(const generator of CODE_GENERATORS) {
      const code=generateRequestCode(generator.id,source)
      expect(code,generator.id).toContain(source.request.body!)
      expect(code,generator.id).not.toContain('\uFFFD')
    }
  })
})

describe('functional completion: automation and local-response pipeline', () => {
  it('rejects physical-device system CA installation before any mutation', async () => {
    const run=vi.fn(async()=> '0')
    await expect(androidAction(run,()=>{throw Error('must not read CA')},'device-id','system-install','127.0.0.1',9090,{stateDirectory:process.cwd()+'/_re_work/android-test-state'})).rejects.toThrow('only available on Android emulators')
    expect(run.mock.calls.every(call=>JSON.stringify(call).includes('getprop'))).toBe(true)
  })
  it('runs Map Local request breakpoint, response script and response breakpoint in order', async () => {
    const order:string[]=[],capture=new CaptureStore({rowsBatch(){},removed(){},reset(){},breakpoint(){}})
    const source=flow(), t=capture.createTransaction({scheme:'https',request:source.request})
    const env={capture,hooks:{resolveBreakpointRequest:async()=>{order.push('request');return {headers:[],body:Buffer.from('edited request')}},resolveBreakpointResponse:async(_t:any,status:number,statusMessage:string,headers:any,body:Buffer)=>{order.push('response');return {status,statusMessage,headers,body:Buffer.concat([body,Buffer.from('!')])}}},scripts:{runBeforeResponse:async(input:any)=>{order.push('script');expect(input.requestBody.toString()).toBe('edited request');expect(input.body.toString()).toBe('local');return {ran:true,status:202,statusMessage:'Accepted',headers:[],body:Buffer.from('scripted'),logs:[],errors:[],style:{comment:'script comment',color:'red'}}}}} as unknown as RelayEnv
    const result=await processLocalResponse(env,t,{status:200,statusMessage:'OK',headers:[{name:'Content-Encoding',value:'gzip'}],body:gzipSync('local')},Buffer.alloc(0),[])
    expect(order).toEqual(['request','script','response'])
    expect(result?.body.toString()).toBe('scripted!')
    expect(result?.status).toBe(202)
    expect(result?.headers).toContainEqual({name:'Content-Length',value:'9'})
    expect(capture.get(t.id)).toMatchObject({comment:'script comment',highlight:0})
  })
  it('MCP CRUD validates rules, pages metadata, closes sessions and redacts previews', async () => {
    let rules=createDefaultRules()
    const source=flow(), request=vi.fn(async (message:any)=>message.type==='listFlows'?[source]:message.type==='closeWebSocket'?{closed:true}:source)
    const deps={engine:{request,send:vi.fn(),lastStatus:{}},ensureEngine:async()=>{},getRules:()=>rules,applyRules:async(r:any)=>{rules=r},getSettings:()=>({mcpRedact:true}),version:()=> 'test'} as unknown as McpToolDependencies
    const dispatcher=createMcpDispatcher(deps)
    const created=await dispatcher.call('create_rule',{type:'map_local',rule:{url:'*',filePath:'fixture.json'}}) as any
    await dispatcher.call('update_rule',{type:'map_local',rule_id:created.rule.id,patch:{method:'POST'}})
    expect(rules.mapLocal[0].method).toBe('POST')
    const result=await dispatcher.call('get_flows',{limit:1}) as any
    expect(result.total).toBe(1);expect(result.flows[0].request.body).toBeUndefined()
    expect(await dispatcher.call('close_websocket_session',{flow_id:source.id})).toEqual({closed:true})
    await expect(dispatcher.call('create_rule',{type:'map_remote',rule:{url:'*'}})).rejects.toThrow('target')
    await expect(dispatcher.call('get_flows',{surprise:true})).rejects.toThrow('Unknown argument')
    const secret={headers:[{name:'Authorization',value:'secret'}],url:'https://u:p@example.test/?token=secret',body:Buffer.from('{"password":"secret","ok":1}').toString('base64')}
    const redacted=redactMcpValue(secret) as any
    expect(redacted.headers[0].value).toBe('[REDACTED]');expect(redacted.url).not.toContain('secret')
    expect(JSON.parse(Buffer.from(redacted.body,'base64').toString())).toEqual({password:'[REDACTED]',ok:1})
  })
})
