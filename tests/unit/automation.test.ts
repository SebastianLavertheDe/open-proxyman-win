import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import * as path from 'node:path'
import { McpServer } from '../../src/main/mcp-server'
import { parseAutomationOptions, automationSettings } from '../../src/main/automation-options'
import { terminalConfiguration } from '../../src/main/automation-setup'

describe('automation entry points',()=>{
  it('validates headless ownership and profile arguments and supplies settings without a renderer',()=>{
    const profile=path.resolve('_re_work','headless-test')
    expect(parseAutomationOptions(['app','--headless','--owner-pid=42','--user-data-dir',profile])).toEqual({headless:true,ownerPid:42,userData:profile})
    expect(()=>parseAutomationOptions(['--owner-pid=NaN'])).toThrow('positive process ID')
    expect(()=>parseAutomationOptions(['--user-data-dir'])).toThrow('absolute directory')
    const settings=automationSettings({listenPort:9123,mcpEnabled:false})
    expect(settings.listenPort).toBe(9123);expect(settings.mcpEnabled).toBe(false);expect(settings.mcpRedact).toBe(true)
  })
  it('uses the actual port and safely quotes CA paths for PowerShell and Bash',()=>{
    const certificatePath=String.raw`C:\work\it's CA.pem`,config={port:9123,certificatePath,directory:process.cwd()}
    const ps=terminalConfiguration(config,'powershell'),bash=terminalConfiguration(config,'bash')
    expect(ps.command).toContain("$env:HTTPS_PROXY = 'http://127.0.0.1:9123'")
    expect(ps.command).toContain("it''s CA.pem")
    expect(bash.command).toContain("export HTTPS_PROXY='http://127.0.0.1:9123'")
    expect(bash.command).toContain("it'\\''s CA.pem")
    if(process.platform==='win32')expect(bash.command).toContain('wslpath -u')
    expect(()=>terminalConfiguration({...config,port:0})).toThrow('Start the proxy')
  })
})

describe('MCP HTTP request boundary without network sockets',()=>{
  const token='x'.repeat(32)
  function fixture(){
    const call=vi.fn(async(name:string)=>{if(name==='fail')throw Error('tool failed');return {ok:true}})
    const server=new McpServer({directory:process.cwd(),headless:()=>true,dispatcher:{tools:[{name:'ok',description:'Fixture',inputSchema:{type:'object'}},{name:'fail',description:'Fixture error',inputSchema:{type:'object'}}],call}})
    Object.assign(server,{token})
    const request=async(payload:unknown,headers:Record<string,string>={authorization:'Bearer '+token},method='POST')=>{
      const req=Object.assign(Readable.from([Buffer.from(typeof payload==='string'?payload:JSON.stringify(payload))]),{headers,method,url:'/mcp'})
      let status=0,body=''
      const res={writeHead(code:number){status=code},end(value=''){body=value},headersSent:false,writableEnded:false}
      await (server as any).handle(req,res)
      return {status,value:body?JSON.parse(body):undefined}
    }
    return {request,call}
  }
  it('rejects unauthorized and browser-origin requests before calling tools',async()=>{
    const {request,call}=fixture(),message={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ok'}}
    expect((await request(message,{})).status).toBe(401)
    expect((await request(message,{authorization:'Bearer '+token,origin:'https://example.test'})).status).toBe(403)
    expect((await request(message,{},'GET')).status).toBe(405)
    expect(call).not.toHaveBeenCalled()
  })
  it('initializes, lists tools, dispatches a tool and encodes tool errors',async()=>{
    const {request}=fixture()
    const initialized=await request({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}})
    expect(initialized.value.result.protocolVersion).toBe('2025-03-26')
    expect((await request({jsonrpc:'2.0',id:2,method:'tools/list'})).value.result.tools[0].name).toBe('ok')
    expect((await request({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'ok',arguments:{}}})).value.result.isError).not.toBe(true)
    expect((await request({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'fail'}})).value.result.isError).toBe(true)
    expect((await request({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'missing'}})).value.error.code).toBe(-32602)
    expect((await request('{bad json')).value.error.code).toBe(-32700)
    expect((await request({jsonrpc:'2.0',method:'notifications/initialized'})).status).toBe(202)
  })
})
