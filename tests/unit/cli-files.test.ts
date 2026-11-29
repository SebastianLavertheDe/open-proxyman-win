import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createCliHandlers, type CliHandlerDeps } from '../../src/main/cli-handlers'
import { createDefaultRules } from '../../src/shared/defaultRules'
import { parseHarTransactions } from '../../src/shared/har'
import type { Transaction } from '../../src/shared/protocol'
import { CertificateAuthority } from '../../src/engine/certs'
import forge from 'node-forge'
import { createPrivateKey, X509Certificate } from 'node:crypto'
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0)){if(!path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep))throw Error('Unexpected cleanup path');fs.rmSync(dir,{recursive:true,force:true})}})
function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'opx-cli-files-'));dirs.push(dir)
  const tx:Transaction={id:'f',seq:1,state:'complete',startedAt:1234,request:{method:'POST',scheme:'https',host:'example.test',port:443,path:'/api?a=1',httpVersion:'2.0',headers:[{name:'Content-Type',value:'application/json'}],body:Buffer.from('{"request":1}').toString('base64'),bodySize:13},response:{status:200,statusMessage:'OK',httpVersion:'2.0',headers:[{name:'Content-Type',value:'application/octet-stream'}],body:Buffer.from([0,255,128]).toString('base64'),bodySize:3}}
  let rules=createDefaultRules({mapLocal:[{id:'old',enabled:true,url:'*',filePath:'old'}]})
  const engine={request:vi.fn(async()=>[tx])}
  const handler=createCliHandlers({engine,getRules:()=>rules,applyRules:async value=>{rules=value},dataDir:()=>dir,listenPort:()=>9090} as unknown as CliHandlerDeps)
  return {dir,tx,handler,engine,getRules:()=>rules}
}
describe('CLI file exports and rule imports',()=>{
  it.each(['', 'fixture-pass'])('imports a valid P12 identity with password %j and preserves its target port', async password => {
    const {handler,dir,getRules}=fixture()
    const authority = new CertificateAuthority()
    const material = authority.initialize(dir)
    const f = forge as any
    const bytes = f.asn1.toDer(f.pkcs12.toPkcs12Asn1(f.pki.privateKeyFromPem(material.caKeyPem), f.pki.certificateFromPem(material.caCertPem), password)).getBytes()
    const file = path.join(dir, 'identity.p12')
    fs.writeFileSync(file, Buffer.from(bytes, 'binary'))
    await handler('custom_cert', {action:'add', host:'fixture.test', port:8443, certificate_path:file, password})
    const identity = getRules().clientTLSIdentities[0]
    expect(identity.host).toBe('fixture.test')
    expect(identity.port).toBe(8443)
    expect(new X509Certificate(fs.readFileSync(identity.certPath)).checkPrivateKey(createPrivateKey(fs.readFileSync(identity.keyPath)))).toBe(true)
    await expect(handler('custom_cert', {action:'add', host:'other.test', certificate_path:file, password:'wrong'})).rejects.toThrow()
    expect(getRules().clientTLSIdentities).toHaveLength(1)
  })
  it('exports complete HAR with HTTP/2, query and byte-exact binary response',async()=>{
    const {handler,dir,tx}=fixture(),file=path.join(dir,'traffic.har')
    await handler('export_log',{format:'har',output:file})
    const har=JSON.parse(fs.readFileSync(file,'utf8')),entry=har.log.entries[0]
    expect(entry.request.httpVersion).toBe('HTTP/2.0')
    expect(entry.request.queryString).toContainEqual({name:'a',value:'1'})
    expect(entry.request.postData.text).toBe('{"request":1}')
    expect(parseHarTransactions(har)[0].response?.body).toBe(tx.response?.body)
  })
  it('exports separate raw request/response files with binary suffix intact',async()=>{
    const {handler,dir}=fixture(),output=path.join(dir,'raw')
    await handler('export_log',{format:'raw',output})
    const files=fs.readdirSync(output),request=fs.readFileSync(path.join(output,files.find(name=>name.endsWith('_request.txt'))!)),response=fs.readFileSync(path.join(output,files.find(name=>name.endsWith('_response.txt'))!))
    expect(request.toString()).toContain('POST /api?a=1 HTTP/2.0\r\n')
    expect(request.toString()).toContain('{"request":1}')
    expect(response.subarray(-3)).toEqual(Buffer.from([0,255,128]))
  })
  it('exports native ZIP for both native formats and clears empty override',async()=>{
    const {handler,dir,getRules}=fixture()
    for(const format of ['proxymanlogv2','proxymansessionv2']){const file=path.join(dir,'traffic.'+format);await handler('export_log',{format,output:file});expect(fs.readFileSync(file).subarray(0,2).toString()).toBe('PK')}
    const file=path.join(dir,'empty.config.json')
    fs.writeFileSync(file,JSON.stringify({format:'proxyman-mcp-config',rules:{mapLocal:{nodes:[]}}}))
    await handler('import_config',{input:file,mode:'override'})
    expect(getRules().mapLocal).toEqual([])
  })
})
