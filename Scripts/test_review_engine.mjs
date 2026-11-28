// P1 rules through the built proxy and its real scripting worker.
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createEngineHarness, listenOnRandomPort, getFreePort, waitForProxyListening, waitFor } from './test-helpers.mjs'
const { engineMessages, sendToEngine, waitForMessage } = createEngineHarness()
await import(pathToFileURL(path.resolve('out/main/engine.js')).href)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-review-engine-')), proxyPort = await getFreePort()
sendToEngine({ type: 'init', port: proxyPort, host: '127.0.0.1', dataDir }); sendToEngine({ type: 'start' }); await waitForProxyListening({ waitForMessage })
let originHits = 0, passed = 0, failed = 0
const origin = http.createServer((req, res) => { originHits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ host: req.headers.host, path: req.url })) })
const originPort = await listenOnRandomPort(origin)
const base = { sslProxying: [], sslProxyingWildcard: false, sslBypassHosts: [], bypassHosts: [], mapLocal: [], mapRemote: [], blockAllow: [], noCache: [], dnsOverride: [], reverseProxy: [], latency: [], externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' }, clientTLSIdentities: [], breakpoints: [], scripts: [], rewrite: [], redirect: [], abort: [], environments: [], h2Enabled: false, h2cUpstream: false, h2UpstreamEnabled: false }
const apply = rules => sendToEngine({ type: 'rules', rules: { ...base, ...rules } })
const check = (name, condition, extra) => { if (condition) { passed++; console.log('PASS ' + name) } else { failed++; console.error('FAIL ' + name, extra ?? '') } }
const get = (pathname, method = 'GET', body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: proxyPort, method, path: `http://127.0.0.1:${originPort}${pathname}`, headers: { Host: 'original.test', ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
    const chunks = []; res.on('data', bytes => chunks.push(bytes)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() })); res.on('error', reject)
  }); req.on('error', reject); req.setTimeout(5000, () => req.destroy(new Error('request timeout'))); req.end(body)
})

try {
  apply({ mapRemote:[{id:'map',enabled:true,url:'*',targetUrl:`http://127.0.0.1:${originPort}/mapped`}] })
  const invalidHost=await new Promise((resolve,reject)=>{const request=http.request({host:'127.0.0.1',port:proxyPort,path:'/',headers:{Host:'bad host'}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode))});request.on('error',reject);request.setTimeout(4000,()=>request.destroy(Error('Malformed request timed out')));request.end()})
  check('Malformed Host fails only its own request',invalidHost===502 || invalidHost===400)
  check('Engine still serves the next request',(await get('/next')).status===200)
  apply({mapLocal:[{id:'local',enabled:true,url:'*',filePath:'',responseMessage:'HTTP/1.1 200 OK\r\nBad Header: x\r\n\r\nbroken'}]})
  check('Invalid raw response header is controlled 502',(await get('/invalid-header')).status===502)
  apply({mapLocal:[{id:'local',enabled:true,url:'*',filePath:'',responseMessage:'HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\ncookies'}]})
  const cookies=await get('/cookies');check('Map Local preserves both Set-Cookie fields',cookies.headers['set-cookie']?.length===2)
  for(const [name,code] of [['missing file',`response.bodyFilePath=${JSON.stringify(path.join(dataDir,'missing-file'))}`],['invalid status','response.statusCode=-10'],['invalid header','response.headers["Bad Header"]="x"']]) {
    apply({scripts:[{id:'mock',name:'mock',enabled:true,url:'*',mockApi:true,code:`async function onResponse(context,url,request,response){${code}}`}]});await new Promise(resolve=>setTimeout(resolve,120))
    check(`Mock ${name} fails only its request`,(await get('/mock')).status===502)
  }
  apply({scripts:[{id:'bad-compile',name:'bad',enabled:true,url:'*',mockApi:true,code:'function onResponse('}]});await new Promise(resolve=>setTimeout(resolve,120))
  check('Uncompiled mock falls through to the origin',(await get('/fallback')).status===200)
  apply({})
  const deadPort=await getFreePort(), pacProxy=http.createServer((_req,response)=>response.end('pac-second')), pacPort=await listenOnRandomPort(pacProxy)
  sendToEngine({type:'rules',rules:{...base,externalProxy:{enabled:true,protocol:'http',host:'',port:0,pacUrl:'http://fixture/pac'}}})
  // Native Chromium PAC is covered by the UI suite; this exercises the engine candidate sequence.
  const pacListener=setInterval(()=>{for(const message of engineMessages.filter(message=>message.type==='pacRequest'&&!message.answered)){message.answered=true;sendToEngine({type:'pacResolved',id:message.id,result:`PROXY 127.0.0.1:${deadPort}; PROXY 127.0.0.1:${pacPort}; DIRECT`})}},2)
  try {const result=await get('/pac-failover');check('HTTP request PAC fails over a refused first proxy',result.body==='pac-second',result)} finally {clearInterval(pacListener);pacProxy.closeAllConnections();pacProxy.close()}
  apply({});check('Engine remains usable after all failure cases',(await get('/final')).status===200)
} catch(error) {failed++;console.error(error)}
finally {sendToEngine({type:'rules',rules:base});sendToEngine({type:'stop'});origin.closeAllConnections();origin.close()}
console.log(`汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed?1:0)
