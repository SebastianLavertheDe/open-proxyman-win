import { useState } from 'react'
import { api } from '../api'
export function AndroidSetup({ port }: { port: number }): React.JSX.Element {
  const [devices, setDevices] = useState<{id:string;model:string}[]>([]), [id,setId] = useState(''), [host,setHost] = useState('10.0.2.2'), [message,setMessage] = useState(''), [busy,setBusy] = useState(false)
  const run = async (action: 'discover'|'install'|'proxy'|'restore'): Promise<void> => {
    setBusy(true); setMessage('Please wait...')
    try { if(action === 'discover') { const found = await api.androidDevices(); setDevices(found); setId(found[0]?.id ?? ''); setMessage(found.length ? 'Choose a device below.' : 'No authorized device found. Start an emulator or enable USB debugging and authorize this computer.') } else setMessage((await api.androidAction(id, action, host, port)).message) }
    catch(error) { setMessage(String(error) + '. Install Android Platform Tools and configure the adb executable in Settings > Advanced.') }
    finally { setBusy(false) }
  }
  return <div className="dlg-section"><strong>Android Emulator Setup (ADB)</strong><p>Android Studio emulators reach this computer at 10.0.2.2. For a physical device, enter your LAN IP.</p><button disabled={busy} onClick={() => void run('discover')}>Discover Devices</button><select aria-label="Android device" value={id} onChange={e => setId(e.target.value)}><option value="">Select device</option>{devices.map(device => <option value={device.id} key={device.id}>{device.model} ({device.id})</option>)}</select><input aria-label="Android proxy host" value={host} onChange={e => setHost(e.target.value)}/><div className="cw-actions">{(['install','proxy','restore'] as const).map(action => <button disabled={busy || !id} key={action} onClick={() => void run(action)}>{action === 'install' ? 'Install Certificate...' : action === 'proxy' ? 'Configure Proxy' : 'Remove Proxy'}</button>)}</div><p role="status" style={{whiteSpace:'pre-wrap'}}>{message}</p></div>
}
