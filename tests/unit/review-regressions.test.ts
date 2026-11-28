import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { mapRemoteDestination } from '../../src/shared/mapping'
import { parseHttpResponse } from '../../src/engine/map-local'
import { CaptureStore } from '../../src/engine/capture'
import { TrafficStore } from '../../src/renderer/src/store/traffic'
import { filterExpression, filterMatchesFor } from '../../src/shared/filter-rules'
import { compileFilter, evalFilter } from '../../src/renderer/src/utils/filter'
import { normalizePanels } from '../../src/shared/panels'
import { clientTLSIdentityFor } from '../../src/engine/client-tls-match'
import { StateStore } from '../../src/main/state-store'
import { ScriptRunner } from '../../src/engine/scripting-host'
import { CertificateAuthority } from '../../src/engine/certs'
import { ResourcePool } from '../../src/main/resource-pool'
import { configurePacResolver, pacCandidates } from '../../src/engine/pac-resolver'
import { requestToolMatches, requiresRequestBuffering } from '../../src/engine/request-body'
import { RulesEngine } from '../../src/engine/rules'
import type { RelayEnv } from '../../src/engine/http-relay'
import { t, setLanguage } from '../../src/renderer/src/utils/i18n'
import type { ClientTLSIdentity, TrafficState, Transaction } from '../../src/shared/protocol'

function transaction(id:string):Transaction {return {id,seq:1,state:'complete',startedAt:0,request:{host:'example.com',scheme:'http',path:'/'+id,method:'GET',httpVersion:'1.1',headers:[],bodySize:0}}}
afterEach(()=>{vi.useRealTimers();setLanguage('en')})
describe('independent review regressions',()=>{
 it('keeps local-response decisions stable when rules change during a buffered upload',()=>{
   const rules=new RulesEngine(),match={host:'example.com',port:80,path:'/',scheme:'http' as const,method:'POST'}
   rules.setRules({mapLocal:[],blockAllow:[{id:'block',enabled:true,kind:'block',url:'*',statusCode:403}]} as never)
   const env={rules} as RelayEnv,tools=requestToolMatches(env,match)
   rules.setRules({mapLocal:[],blockAllow:[]} as never)
   expect(requiresRequestBuffering(env,match,'http://example.com/','POST',tools)).toBe(true);expect(tools.blocked?.id).toBe('block')
   expect(requestToolMatches(env,match).blocked).toBeUndefined()
 })
 it('translates tool dialogs and interpolates values without changing supplied data',()=>{
   setLanguage('zh');expect(t('WebSocket Compose')).toBe('构建 WebSocket 请求');expect(t('AND all filters')).toContain('全部条件')
   expect(t('Map Local for {count} requests',{count:3})).toBe('为 3 条请求设置本地映射')
   expect(t('Resize {column}',{column:'X-Custom'})).toBe('调整X-Custom列宽')
   setLanguage('en');expect(t('Map Local for {count} requests',{count:3})).toBe('Map Local for 3 requests')
 })
 it('bounds isolated resources and waits before changing a resource used by concurrent requests',async()=>{
   const create=vi.fn((id:number)=>({id,key:''}));const pool=new ResourcePool(create,2)
   const prepare=vi.fn(async(resource:{id:number;key:string})=>{resource.key='a'})
   let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve})
   const first=pool.run('a',prepare,async(resource)=>{await held;expect(resource.key).toBe('a')})
   const shared=pool.run('a',prepare,async(resource)=>{await held;expect(resource.key).toBe('a')})
   const second=pool.run('b',async(resource)=>{resource.key='b'},async()=>held)
   let thirdStarted=false
   const third=pool.run('c',async(resource)=>{resource.key='c';thirdStarted=true},async()=>{})
   await Promise.resolve();await Promise.resolve();expect(create).toHaveBeenCalledTimes(2);expect(prepare).toHaveBeenCalledTimes(1);expect(thirdStarted).toBe(false)
   release();await Promise.all([first,shared,second,third]);expect(thirdStarted).toBe(true);expect(create).toHaveBeenCalledTimes(2)
   await expect(pool.run('broken',async()=>{throw new Error('prepare failed')},async()=>{})).rejects.toThrow('prepare failed')
   await expect(pool.run('recovered',async()=>{},async()=>42)).resolves.toBe(42)
 })
 it('coalesces PAC lookups, keeps path-sensitive results, expires them and retries resolver errors',async()=>{
   vi.useFakeTimers();const resolver=vi.fn(async(_pac:string,url:string)=>url.endsWith('/direct')?'DIRECT':'PROXY proxy.test:8080')
   configurePacResolver(resolver);const config={enabled:true,host:'',port:0,pacUrl:'http://pac.test/proxy.pac'}
   await Promise.all([pacCandidates(config,'http://target.test/proxy'),pacCandidates(config,'http://target.test/proxy')]);expect(resolver).toHaveBeenCalledTimes(1)
   expect(await pacCandidates(config,'http://target.test/direct')).toEqual([null]);expect(resolver).toHaveBeenCalledTimes(2)
   vi.advanceTimersByTime(2001);await pacCandidates(config,'http://target.test/proxy');expect(resolver).toHaveBeenCalledTimes(3)
   resolver.mockRejectedValueOnce(new Error('temporary'));await expect(pacCandidates(config,'http://target.test/retry')).rejects.toThrow('temporary')
   await expect(pacCandidates(config,'http://target.test/retry')).resolves.toHaveLength(1);configurePacResolver(undefined)
 })
 it('invalid Map Remote source or destination leaves the request target unchanged',()=>{
   expect(mapRemoteDestination({id:'r',enabled:true,url:'*',targetUrl:'http://localhost/'},'http://bad host/')).toBeNull()
   expect(mapRemoteDestination({id:'r',enabled:true,url:'*',targetUrl:'not a URL'},'http://example.com/')).toBeNull()
 })
 it('raw local responses reject illegal header names and values',()=>{
   for(const header of ['Bad Header: x','X-Têst: x','X-Test: \u0000bad']) expect(()=>parseHttpResponse('HTTP/1.1 200 OK\r\n'+header+'\r\n\r\nbody')).toThrow()
   expect(parseHttpResponse('HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\nbody').headers.filter(h=>h.name==='Set-Cookie')).toHaveLength(2)
 })
 it('pressure cleanup protects every unfinished state and user-marked capture',()=>{
   const store=new CaptureStore({rowsBatch(){},removed(){},reset(){},breakpoint(){}})
   for(const state of ['request','active','pending','breakpoint','complete','failure'] as TrafficState[]){const t=store.createTransaction({request:transaction(state).request,scheme:'http'});store.setState(t.id,state)}
   const saved=store.createTransaction({request:transaction('saved').request,scheme:'http'});saved.state='complete';saved.saved=true
   expect(store.cleanupCompleted()).toBe(1)
   for(const state of ['request','active','pending','breakpoint']) expect(store.list().some(t=>t.state===state)).toBe(true)
   expect(store.get(saved.id)).toBeDefined()
 })
 it('auto-select preserves manual multi-selection and publishes a row batch once',()=>{
   vi.useFakeTimers();const store=new TrafficStore();store.loadTransactions([transaction('a'),transaction('b')]);store.setAutoSelect(true);store.selectMulti('a',{ctrl:true})
   let notifications=0;const off=store.subscribe(()=>notifications++)
   store.applyRows([transaction('c')]);vi.advanceTimersByTime(100)
   expect(store.state.selectedIds).toEqual(['a','b']);expect(notifications).toBe(1)
   store.setFilter({text:'a'});expect(store.state.selectedIds).toEqual(['a','b']);off();store.reset()
 })
 it('numeric builder operators evaluate with numeric semantics, including persisted unsupported operators',()=>{
   expect(filterMatchesFor('duration')).not.toContain('Contains');expect(filterMatchesFor('graphql')).toEqual(['Equal','Not Equal'])
   for(const [matching,value] of [['Greater Than','1'],['At Least','2'],['Equal','2'],['Contains','2']]) {
     const expression=filterExpression([{id:'r',enabled:true,field:'requestsize',matching,value}], 'AND')
     const row={requestSize:2048} as never
     expect(evalFilter(compileFilter(expression),row)).toBe(true)
   }
 })
 it('corrupt panel dimensions cannot produce negative or nonnumeric layout sizes',()=>{
   const result=normalizePanels({left:true,bottom:true,right:true,sidebarWidth:-10,detailWidth:NaN,detailHeight:'broken',split:false} as never)
   expect(result.sidebarWidth).toBe(160);expect(result.detailWidth).toBe(400);expect(result.detailHeight).toBe(280);expect(result.right).toBe(false)
 })
 it('all client TLS paths share enabled, port and wildcard matching',()=>{
   const identity={id:'id',host:'api?.example.com',port:9443,enabled:true,certPath:'fixture',keyPath:'fixture'} as ClientTLSIdentity
   expect(clientTLSIdentityFor([identity],'api1.example.com',9443)).toBe(identity)
   expect(clientTLSIdentityFor([identity],'api1.example.com',443)).toBeUndefined()
   expect(clientTLSIdentityFor([identity],'api1.example.com')).toBeUndefined()
   expect(clientTLSIdentityFor([{...identity,enabled:false}],'api1.example.com',9443)).toBeUndefined()
 })
 it('removes retired account credentials on upgrade without changing capture settings or rules',()=>{
   const directory=fs.mkdtempSync(path.join(os.tmpdir(),'opx-review-state-'))
   try {
     const storage=path.join(directory,'storage');fs.mkdirSync(storage)
     const rules={sslProxying:[{host:'example.com',enabled:true}]}
     const retired={githubOAuthClientId:'old-client',gistToken:'fixture-secret',gistTokenEncrypted:'old-cipher',gistUser:'fixture',gistPublic:true,gistRedact:false,gistCopyUrl:true,gistOpenUrl:true}
     fs.writeFileSync(path.join(storage,'state.json'),JSON.stringify({settings:{listenPort:9191,theme:'dark',...retired},rules}))
     fs.writeFileSync(path.join(storage,'workspace-auth.json'),JSON.stringify({encrypted:'old-workspace-cipher'}))
     fs.writeFileSync(path.join(storage,'capture.har'),'keep capture')
     const store=new StateStore(directory)
     expect(store.load()).toEqual({settings:{listenPort:9191,theme:'dark'},rules})
     expect(JSON.parse(fs.readFileSync(path.join(storage,'state.json'),'utf8'))).toEqual({settings:{listenPort:9191,theme:'dark'},rules})
     expect(fs.existsSync(path.join(storage,'workspace-auth.json'))).toBe(false)
     expect(fs.readFileSync(path.join(storage,'capture.har'),'utf8')).toBe('keep capture')
     store.update({settings:{listenPort:9292,...retired}});store.flush()
     expect(JSON.parse(fs.readFileSync(path.join(storage,'state.json'),'utf8'))).toEqual({settings:{listenPort:9292},rules})
   } finally {fs.rmSync(directory,{recursive:true,force:true})}
 })
 it('an uncompiled or failed-open mock never replaces an origin response',async()=>{
   const runner=new ScriptRunner();Object.assign(runner,{lastEntries:[{id:'mock',enabled:true,mockApi:true,url:'*'}]})
   const input={method:'GET',url:'http://example.com/',requestBody:Buffer.alloc(0),requestHeaders:[],headers:[],body:Buffer.alloc(0),status:200,statusMessage:'OK'}
   const spy=vi.spyOn(runner,'runBeforeResponse').mockResolvedValue({...input,ran:false,logs:[],errors:[]})
   expect(await runner.runMockResponse(input)).toBeNull();spy.mockResolvedValue({...input,ran:true,logs:[],errors:['worker failed']});expect(await runner.runMockResponse(input)).toBeNull()
   spy.mockResolvedValue({...input,ran:true,logs:[],errors:[]});expect((await runner.runMockResponse(input))?.ran).toBe(true)
 })
 it('an old leaf issuance cannot remove or replace a newer generation issuance',async()=>{
   const ca=new CertificateAuthority();Object.assign(ca,{caCert:{},caKey:{}})
   const completions:((result:{certPem:string;keyPem:string})=>void)[]=[]
   const sign=vi.spyOn(ca as unknown as {signLeaf(host:string):Promise<{certPem:string;keyPem:string}>},'signLeaf').mockImplementation(()=>new Promise(resolve=>completions.push(resolve)))
   const old=ca.getHostCertificate('fixture.test');ca.setLeafValidityDays(10);const current=ca.getHostCertificate('fixture.test')
   completions[0]({certPem:'old',keyPem:'old'});await old
   const next=ca.getHostCertificate('fixture.test');expect(sign).toHaveBeenCalledTimes(2)
   completions[1]({certPem:'new',keyPem:'new'});expect(await current).toEqual({certPem:'new',keyPem:'new'});expect(await next).toEqual({certPem:'new',keyPem:'new'})
 })
})
