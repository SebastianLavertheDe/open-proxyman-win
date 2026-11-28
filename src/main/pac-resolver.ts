import { session } from 'electron'
import { ResourcePool } from './resource-pool'
const pool=new ResourcePool(index=>session.fromPartition('openproxyman-pac-slot-'+index))
/** Chromium evaluates PAC; four reusable slots bound sessions without interrupting active resolutions. */
export async function resolvePac(pacUrl:string,url:string):Promise<string> {
 const parsed=new URL(pacUrl)
 if(!['http:','https:','file:','data:'].includes(parsed.protocol))throw Error('Invalid PAC URL')
 const key=pacUrl+'\0'+Math.floor(Date.now()/60000)
 return pool.run(key,async isolated=>{await isolated.setProxy({mode:'pac_script',pacScript:pacUrl});await isolated.forceReloadProxyConfig()}, isolated=>isolated.resolveProxy(url))
}
