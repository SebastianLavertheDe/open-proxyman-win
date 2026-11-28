import { useEffect, useMemo, useState } from 'react'
import type { Transaction } from '@shared/protocol'
import { api } from '../../api'
import { CODE_GENERATORS, generateRequestCode } from '../../utils/codegen'

/** Load complete request bytes only while this view is mounted. */
export function CodeGenerationView({ transaction }: { transaction: Transaction }): React.JSX.Element {
  const [target,setTarget]=useState('curl'),[source,setSource]=useState<Transaction|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState('')
  useEffect(()=>{
    let alive=true
    setSource(null);setError('');setNotice('')
    if(transaction.request.bodySize>32*1024*1024){setError('Code generation supports request bodies up to 32 MiB. Export the raw request for larger bodies.');return}
    if(transaction.request.bodyStorage?.complete===false){setError(transaction.request.bodyStorage.error??'Captured request body is incomplete.');return}
    const load=transaction.request.bodyStorage?.diskBacked ? api.engineGetDetail(transaction.id,'request') : Promise.resolve(transaction)
    void load.then(value=>{if(alive){if(!value)setError('This request is no longer available.');else setSource(value)}}).catch(error=>{if(alive)setError(String(error))})
    return ()=>{alive=false}
  },[transaction.id,transaction.state])
  const code=useMemo(()=>{
    if(!source)return ''
    return generateRequestCode(target,source)
  },[source,target])
  const limit=128*1024
  return <div className="raw-wrap" style={{height:'100%',display:'flex',flexDirection:'column',minHeight:0}}>
    <div className="raw-toolbar" style={{display:'flex',gap:8,alignItems:'center'}}>
      <label>Language <select aria-label="Code generation language" value={target} onChange={event=>{setTarget(event.target.value);setNotice('')}}>{CODE_GENERATORS.map(generator=><option key={generator.id} value={generator.id}>{generator.label}</option>)}</select></label>
      <button className="raw-copy" disabled={!source||!!error} onClick={()=>void navigator.clipboard.writeText(code).then(()=>setNotice('Copied complete code.')).catch(error=>setError(String(error)))}>Copy</button>
      {notice&&<span role="status">{notice}</span>}
    </div>
    {error?<p role="alert">{error}</p>:!source?<p role="status">Loading complete request body…</p>:<>
      {transaction.state==='active'&&<p role="status">Code uses the request bytes currently captured. Reopen this view after a live upload finishes.</p>}
      {code.length>limit&&<p role="status">Showing the first 128 KiB. Copy includes the complete generated code.</p>}
      <pre className="raw-view mono" style={{overflow:'auto',flex:1,margin:0}}>{code.slice(0,limit)}</pre>
    </>}
  </div>
}
