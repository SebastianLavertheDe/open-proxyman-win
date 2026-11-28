import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
const directory=path.join(root,'_re_work','functional-ui-'+Date.now())
fs.mkdirSync(directory,{recursive:true})
const env={...process.env,OPX_FUNCTIONAL_UI_DIR:directory,OPENPROXYMAN_NO_SYSTEM_PROXY:'1'}
delete env.ELECTRON_RUN_AS_NODE
const child=spawn(createRequire(import.meta.url)('electron'),[path.join(root,'Scripts/fixtures/functional-ui.cjs')],{env,windowsHide:true,stdio:['ignore','pipe','pipe']})
let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data)
const code=await new Promise((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject)})
fs.writeFileSync(path.join(directory,'output.txt'),output)
console.log('Artifacts:',directory)
const report=path.join(directory,'result.json')
if(fs.existsSync(report))console.log(fs.readFileSync(report,'utf8'))
else console.error('Electron exited without a fixture result; UI checks were not executed.')
if(code!==0 || !fs.existsSync(report)){console.error(output.slice(-2500));process.exitCode=1}
