import { useState } from 'react'
import { ModalWindow } from './ModalWindow'
export function PrivacyPolicy(): React.JSX.Element {
 const [open,setOpen] = useState(false)
 return <><button className="settings-btn" onClick={() => setOpen(true)}>Privacy Policy</button>{open && <ModalWindow title="OpenProxyman Privacy Policy" width={620} onClose={() => setOpen(false)}><p>Captured sessions, rules and settings are stored on this computer. Sessions can be exported to local files.</p><p>Analytics and crash reporting are off by default and send nothing without a reporting endpoint. Analytics includes app version, operating system and the application-start event. Crash reports include app version, operating system and error type; captured requests, response bodies, URLs, tokens and error messages are excluded.</p></ModalWindow>}</>
}
