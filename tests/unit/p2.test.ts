import * as https from 'node:https'
import * as forge from 'node-forge'
import { CaptureStore } from '../../src/engine/capture'
import { RulesEngine } from '../../src/engine/rules'
import { startEngineWithLifecycle, type EngineLifecycleDeps } from '../../src/main/engine-lifecycle'
import type { Rules } from '../../src/shared/protocol'
import { androidDevices, androidAction } from '../../src/main/android-adb'
import { afterEach, describe, expect, it } from 'vitest'
import * as http from 'node:http'
import * as net from 'node:net'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { ComposeWebSocket, type ComposeWsEvent } from '../../src/main/ws-compose'
import { encodeFrame, tryParseFrame, unmask } from '../../src/engine/websocket'
import { availablePort } from '../../src/shared/available-port'
import { encodeMultipart } from '../../src/shared/multipart'
import { TrafficStore } from '../../src/renderer/src/store/traffic'
import type { Transaction } from '../../src/shared/protocol'

const resources: (() => void)[] = []
afterEach(() => { for (const dispose of resources.splice(0)) dispose() })
async function listen(server: net.Server): Promise<number> { server.listen(0, '127.0.0.1'); await once(server, 'listening'); resources.push(() => server.close()); return (server.address() as net.AddressInfo).port }
async function until(test: () => boolean): Promise<void> { const end = Date.now() + 3000; while (!test()) { if (Date.now() > end) throw Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 5)) } }
function transaction(id: string, host = 'example.com'): Transaction { return { id, seq: 1, startedAt: 1, state: 'complete', request: { method: 'GET', scheme: 'http', host, path: '/', httpVersion: '1.1', headers: [], bodySize: 0 } } }

describe('P2 protocol and data paths', () => {
  it('discovers authorized Android devices and executes certificate/proxy steps without shell interpolation', async () => {
    const calls: string[][] = [], run = async (args: string[]): Promise<string> => { calls.push(args); return args[0] === 'devices' ? 'List of devices attached\nemulator-5554 device product:sdk model:Pixel_8\nunauthorized unauthorized\noffline offline' : '' }
    expect(await androidDevices(run)).toEqual([{id:'emulator-5554',model:'Pixel_8'}])
    await androidAction(run, () => 'C:/cert path/ca.pem', 'emulator-5554','install')
    expect(calls[1]).toEqual(['-s','emulator-5554','push','C:/cert path/ca.pem','/sdcard/Download/openproxyman-ca.crt'])
    expect(calls[2].slice(-1)).toEqual(['android.settings.SECURITY_SETTINGS'])
    await androidAction(run, () => '', 'emulator-5554','proxy','10.0.2.2',9090)
    expect(calls[3].slice(-1)).toEqual(['10.0.2.2:9090'])
    await androidAction(run, () => '', 'emulator-5554','restore')
    expect(calls[4].slice(-1)).toEqual([':0'])
    await expect(androidAction(run,()=>'', 'emulator-5554','proxy','host; echo secret',9090)).rejects.toThrow('valid reachable host')
    await expect(androidAction(async()=>{throw Error('ADB failed')},()=>'', 'emulator-5554','install')).rejects.toThrow('ADB failed')
  })
  it('uses the actual selected listener port for system-proxy takeover', async () => {
    const occupied=await listen(net.createServer()), overrides:number[]=[]
    const engine={spawn:async()=>{},send:()=>{},request:async(command:{port:number})=>({ok:true,port:command.port})}
    const dependencies={engine,systemProxy:{isOverridden:false,override:async(_host:string,port:number)=>{overrides.push(port);return true},restore:async()=>{}},getSettings:()=>({listenPort:occupied,autoSelectAvailablePort:true}),dataDir:()=>''} as unknown as EngineLifecycleDeps
    const result=await startEngineWithLifecycle(dependencies,{})
    expect(result.ok).toBe(true);expect(result.port).not.toBe(occupied);expect(overrides).toEqual([result.port])
  })
  it('uses the bound ephemeral port reported by the engine and never overrides after a bind failure', async () => {
    const ports:number[]=[], engine={spawn:async()=>{},send:()=>{},request:async()=>({ok:true,port:12345})}
    const dependencies={engine,systemProxy:{isOverridden:false,override:async(_host:string,port:number)=>{ports.push(port);return true},restore:async()=>{}},getSettings:()=>({listenPort:0}),dataDir:()=>''} as unknown as EngineLifecycleDeps
    expect((await startEngineWithLifecycle(dependencies,{})).port).toBe(12345);expect(ports).toEqual([12345])
    engine.request=async()=>({ok:false,port:0}); ports.length=0
    expect((await startEngineWithLifecycle(dependencies,{})).ok).toBe(false);expect(ports).toEqual([])
  })
  it('retains saved captures in the engine on clear and honors disabled SSL exclusions', () => {
    const capture=new CaptureStore({rowsBatch(){},removed(){},reset(){},breakpoint(){}})
    const kept=capture.createTransaction({request:transaction('a').request,scheme:'http'});kept.saved=true
    capture.createTransaction({request:transaction('b').request,scheme:'http'});capture.clear(false);expect(capture.list().map(row=>row.id)).toEqual([kept.id])
    const rules=new RulesEngine(), config={sslProxying:[{host:'*',enabled:true}],sslBypassHosts:['example.com']} as Rules
    rules.setRules(config);expect(rules.shouldIntercept('example.com',443)).toBe(false)
    rules.setRules({...config,sslBypassDisabledHosts:['example.com']});expect(rules.shouldIntercept('example.com',443)).toBe(true)
  })
  it('encodes Unicode text and binary multipart files without mutation or header injection', () => {
    const bytes = Buffer.from([0, 255, 13, 10, 128])
    const result = Buffer.from(encodeMultipart([{ id:'1',name:'文字',value:'你好' }, { id:'2',name:'file\r\nInjected: yes',filename:'a".bin',value:'',base64:bytes.toString('base64'),contentType:'application/octet-stream' }], 'boundary'))
    expect(result.includes(Buffer.from('你好'))).toBe(true)
    expect(result.includes(bytes)).toBe(true)
    expect(result.toString()).not.toContain('\r\nInjected:')
    expect(result.toString()).toContain('filename="a\\".bin"')
    expect(result.toString().endsWith('--boundary--\r\n')).toBe(true)
  })
  it('selects another port when occupied and releases the probe listener', async () => {
    const port = await listen(net.createServer()), free = await availablePort(port)
    expect(free).not.toBe(port); const probe = net.createServer(); probe.listen(free,'127.0.0.1'); await once(probe,'listening'); probe.close()
  })
  it('preserves imported files and saved requests when clearing live traffic', () => {
    const store = new TrafficStore(), saved = {...transaction('saved'),saved:true}
    store.loadTransactions([transaction('file')]); store.loadTransactions([saved, transaction('live')], false)
    store.reset(true); expect(store.state.rows.map(row => row.id).sort()).toEqual(['file','saved'])
    store.reset(); expect(store.state.rows).toEqual([])
  })
  it('keeps two traffic pane selections and filters independent', () => {
    const left = new TrafficStore(), right = new TrafficStore(), rows = [transaction('a','a.test'), transaction('b','b.test')]
    left.loadTransactions(rows); right.loadTransactions(rows); right.setFilter({domain:'b.test'}); left.select('a'); right.select('b')
    expect(left.filteredRows).toHaveLength(2); expect(right.filteredRows.map(row => row.id)).toEqual(['b']); expect(left.state.selectedId).toBe('a')
    left.reset(); right.reset()
  })
  it.each(['ws','wss'])('performs a real %s upgrade, masks binary/text/Ping and reassembles server fragments', async scheme => {
    const keys=scheme === 'wss' ? forge.pki.rsa.generateKeyPair(2048) : null
    const cert=keys ? forge.pki.createCertificate() : null
    if(cert && keys) { cert.publicKey=keys.publicKey; cert.serialNumber='01';cert.validity.notBefore=new Date();cert.validity.notAfter=new Date(Date.now()+86400000);cert.setSubject([{name:'commonName',value:'localhost'}]);cert.setIssuer(cert.subject.attributes);cert.sign(keys.privateKey,forge.md.sha256.create()) }
    const received: {opcode:number;data:Buffer;masked:boolean}[] = [], server = cert && keys ? https.createServer({key:forge.pki.privateKeyToPem(keys.privateKey),cert:forge.pki.certificateToPem(cert)}) : http.createServer()
    server.on('upgrade', (request,socket) => {
      resources.push(() => socket.destroy())
      const accept = createHash('sha1').update(String(request.headers['sec-websocket-key'])+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n')
      const first = encodeFrame(1,Buffer.from('你'),false); first[0] &= 0x7f
      socket.write(Buffer.concat([first,encodeFrame(0,Buffer.from('好'),false),encodeFrame(9,Buffer.from('server'),false)]))
      let pending = Buffer.alloc(0)
      socket.on('data',chunk => { pending = Buffer.concat([pending,chunk]); for (;;) { const frame = tryParseFrame(pending); if(!frame) break; pending=pending.subarray(frame.totalLength); const data=unmask(frame.payload,frame.mask); received.push({opcode:frame.opcode,data,masked:!!frame.mask}); if(frame.opcode===9) socket.write(encodeFrame(10,data,false)); if(frame.opcode===8) socket.end(encodeFrame(8,data,false)) } })
    })
    const port = await listen(server), events: ComposeWsEvent[] = [], client = new ComposeWebSocket('test', event => events.push(event)); resources.push(() => client.close())
    await client.open(`${scheme}://127.0.0.1:${port}/socket?x=1`)
    client.send(Buffer.from('hello').toString('base64')); client.send(Buffer.from([0,255]).toString('base64'),2); client.send(Buffer.from('ping').toString('base64'),9)
    await until(() => received.length>=4 && events.some(event => event.opcode===10))
    expect(received.every(frame => frame.masked)).toBe(true)
    expect(received.find(frame => frame.opcode===2)!.data).toEqual(Buffer.from([0,255]))
    expect(events.some(event => event.opcode===1 && Buffer.from(event.data!,'base64').toString()==='你好')).toBe(true)
    expect(received.some(frame => frame.opcode===10 && frame.data.toString()==='server')).toBe(true)
    client.close(); await until(() => events.some(event => event.type==='closed'))
  })
  it('rejects failed upgrades and injected headers', async () => {
    const server=http.createServer((_request,response) => {response.statusCode=403;response.end()}); const port=await listen(server)
    const client=new ComposeWebSocket('fail',()=>{}); resources.push(() => client.close())
    await expect(client.open(`ws://127.0.0.1:${port}/`)).rejects.toThrow('403')
    await expect(new ComposeWebSocket('inject',()=>{}).open('ws://localhost/',[{name:'x-test',value:'a\r\nx: b'}])).rejects.toThrow('Invalid WebSocket header')
  })
})
