import { useEffect, useState } from 'react'
import { api } from '../api'
import { useTrafficSelector } from '../store/traffic'
import type { AppSettings } from '@shared/protocol'
import './AdvancedProxyOptions.css'
export function AdvancedProxyOptions({ settings, onChange }: { settings: AppSettings; onChange(patch: Partial<AppSettings>): void }): React.JSX.Element {
  const [ips,setIps] = useState<string[]>([])
  const engine = useTrafficSelector(state => state.engine)
  useEffect(() => { void api.networkInterfaces().then(setIps).catch(() => setIps([])) }, [])
  return <div className="dlg-section advanced-proxy-options">
    <label className="advanced-proxy-mode">HTTP Proxy Mode<select className="dlg-input" aria-label="HTTP Proxy Mode" value={settings.httpMode ?? 'system'} onChange={e => onChange({httpMode:e.target.value as AppSettings['httpMode']})}><option value="system">System proxy</option><option value="all">All interfaces (remote devices)</option><option value="localhost">Localhost only</option></select></label>
    {([['autoSelectAvailablePort','Auto select available port when occupied'],['autoSelectPortAtLaunch','Auto select port at launch']] as const).map(([key,label]) => <label className="dlg-checkbox-row" key={key}><input type="checkbox" checked={settings[key] === true} onChange={e => onChange({[key]:e.target.checked})}/>{label}</label>)}
    <label className="dlg-checkbox-row"><input type="checkbox" checked={settings.listenHost === '127.0.0.1' || settings.httpMode === 'localhost'} onChange={e => onChange({listenHost:e.target.checked?'127.0.0.1':'0.0.0.0',httpMode:e.target.checked?'localhost':'all'})}/>Only listen on localhost</label>
    <p className="dlg-help"><span className="advanced-proxy-restart">Required App Restarts!</span> Listening address and HTTP port changes apply the next time the proxy starts.</p>
    <dl className="advanced-proxy-status"><dt>Localhost</dt><dd>127.0.0.1</dd><dt>External IP</dt><dd>{ips.join(', ') || 'Not available'}</dd><dt>System Proxy</dt><dd>{engine.systemProxyOverridden?'Overridden':'Restored'}</dd><dt>App Status</dt><dd>{engine.recording?'Recording':'Paused'}</dd></dl>
    <div className="advanced-proxy-actions"><button onClick={() => void api.restoreSystemProxy()}>Restore Proxy Settings</button><button onClick={() => void api.engineRecording(!engine.recording)}>{engine.recording?'Stop Recording':'Start Recording'}</button><button onClick={() => onChange({listenHost:'127.0.0.1',listenPort:9090,socksPort:8889,httpMode:'system',autoSelectAvailablePort:false,autoSelectPortAtLaunch:false})}>Restore Default</button></div>
  </div>
}
