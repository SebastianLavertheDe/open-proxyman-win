import { t as translate } from '../utils/i18n'
import { useEffect, useState } from 'react'
import type { AppSettings } from '@shared/protocol'
import { api } from '../api'

export function McpPreferences({ onChange }: { onChange(patch: Partial<AppSettings>): void }): React.JSX.Element {
  const [state, setState] = useState<Awaited<ReturnType<typeof api.mcpStatus>> | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [background, setBackground] = useState(true), [notice, setNotice] = useState('')
  useEffect(() => { void api.mcpStatus().then(setState).catch(error => setError(String(error))) }, [])
  const configure = (patch: { enabled?: boolean; redact?: boolean }): void => {
    setBusy(true); setError('')
    void api.mcpConfigure(patch).then(value => { setState(value); onChange({ mcpEnabled: value.enabled, mcpRedact: value.redact }) }).catch(error => setError(String(error))).finally(() => setBusy(false))
  }
  const config = state ? JSON.stringify({ mcpServers: { openproxyman: { command: state.command, args: background ? state.args.includes('--headless') ? state.args : [...state.args, '--headless'] : state.args.filter(arg => arg !== '--headless') } } }, null, 2) : ''
  return <div className="integration-settings"><h3>{translate('MCP Server')}</h3><p>{translate('Connect an AI assistant to local captured traffic and debugging tools.')}</p>
    {state && <><p role="status">{state.running ? `${translate('Running on port')} ${state.port}` : translate('Stopped')}{state.headless ? ` · ${translate('Background mode')}` : ''}</p>
    <label><input type="checkbox" disabled={busy} checked={state.enabled} onChange={e => configure({ enabled: e.target.checked })} />{translate('Enable MCP Server')}</label>
    <label style={{display:'block'}}><input type="checkbox" disabled={busy} checked={state.redact} onChange={e => configure({ redact: e.target.checked })} />{translate('Redact sensitive data before sending to AI')}</label>
    <p>{translate('The local bridge authenticates with this app. Exported source files and original traffic retain their original content.')}</p>
    <label><input type="checkbox" checked={background} onChange={e => setBackground(e.target.checked)} />{translate('Start in background when an agent connects')}</label>
    <pre className="mono" style={{whiteSpace:'pre-wrap',wordBreak:'break-all'}}>{config}</pre><button className="settings-btn" onClick={() => void navigator.clipboard.writeText(config).then(() => setNotice('Configuration copied.')).catch(error => setError(String(error)))}>{translate('Copy configuration')}</button></>}
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{translate(notice)}</p>}
  </div>
}
