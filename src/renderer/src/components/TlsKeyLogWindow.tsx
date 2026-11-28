// TLS Key Logging window (Proxyman Tools → TLS Key Logging): record TLS
// session keys in NSS format for Wireshark decryption.
import { useState } from 'react'
import { api } from '../api'
import type { AppSettings } from '@shared/protocol'
import './TlsKeyLogWindow.css'

export function TlsKeyLogWindow({
  settings,
  onChange,
  onClose
}: {
  settings: AppSettings
  onChange(patch: Partial<AppSettings>): void
  onClose(): void
}): React.JSX.Element {
  const [enabled, setEnabled] = useState(settings.tlsKeyLogEnabled === true)
  const [filePath, setFilePath] = useState(settings.tlsKeyLogPath ?? '')
  const [saved, setSaved] = useState('')

  const pickFile = async (): Promise<void> => {
    const path = await api.showOpenDialog({ title: 'Select Folder', properties: ['openDirectory'] })
    if (path) setFilePath(path.replace(/[\\/]$/, '') + '/tls-keylog.log')
  }

  const showInFolder = async (): Promise<void> => {
    const p = filePath.trim() || 'tls-keylog.log'
    await api.shellShowItemInFolder(p)
  }

  const save = (): void => {
    onChange({ tlsKeyLogEnabled: enabled, tlsKeyLogPath: filePath.trim() || undefined })
    setSaved('Saved. The setting applies immediately.')
    setTimeout(() => setSaved(''), 2500)
  }

  return (
    <div className="tlswin-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tlswin" role="dialog" aria-label="TLS Key Logging">
        <div className="tlswin-head">
          <span className="tlswin-title">TLS Key Logging</span>
          <button className="tlswin-close" title="Close (Esc)" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="tlswin-body">
          <label className="tlswin-row">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span>Enabled TLS Key Logging</span>
          </label>
          <div className="tlswin-row tlswin-path">
            <span className="tlswin-label">File Path:</span>
            <input value={filePath} placeholder="Default: &lt;dataDir&gt;/tls-keylog.log" onChange={(e) => setFilePath(e.target.value)} />
          </div>
          <div className="tlswin-actions">
            <button onClick={() => void pickFile()}>Select Folder...</button>
            <button onClick={() => void showInFolder()}>Show in folder</button>
          </div>
          <button className="dlg-link" onClick={() => void api.shellOpenExternal('https://docs.proxyman.com/advanced-features/tls-key-logging')}>Help</button><p className="tlswin-help">Recording TLS session keys. Useful for debugging with Wireshark.</p>
          {saved && <div className="tlswin-saved">{saved}</div>}
        </div>
        <div className="tlswin-foot">
          <button className="tlswin-save" onClick={save}>
            Save
          </button>
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}
