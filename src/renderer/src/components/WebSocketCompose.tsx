import { t as translate } from '../utils/i18n'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { base64ToText, utf8ToBase64 } from '../utils/bodyText'
import { ModalWindow } from './ModalWindow'
import type { HeaderEntry } from '@shared/protocol'

type Message = { id: string; type: string; at: number; opcode?: number; data?: string; message?: string }
export function WebSocketCompose({ initialUrl, headers, onClose }: { initialUrl: string; headers: HeaderEntry[]; onClose(): void }): React.JSX.Element {
  const [url, setUrl] = useState(initialUrl.replace(/^http/, 'ws'))
  const [status, setStatus] = useState('Disconnected'), [message, setMessage] = useState(''), [binary, setBinary] = useState(false)
  const [messages, setMessages] = useState<Message[]>([]), [filter, setFilter] = useState('all'), [hidePing, setHidePing] = useState(true), [error, setError] = useState('')
  const id = useRef(crypto.randomUUID()), connected = status === 'Connected'
  useEffect(() => {
    const off = api.on('compose:ws', value => {
      const event = value as Message; if (event.id !== id.current) return
      if (event.type === 'open') setStatus('Connected')
      if (event.type === 'closed') setStatus('Disconnected')
      if (event.type === 'error') setError(event.message ?? 'WebSocket error')
      setMessages(current => [...current.slice(-1999), event])
    })
    return () => { off(); void api.composeWsClose(id.current) }
  }, [])
  const connect = async (): Promise<void> => {
    setError(''); setStatus('Connecting')
    try { await api.composeWsOpen({ id: id.current, url, headers }) } catch (error) { setStatus('Disconnected'); setError(String(error)) }
  }
  const send = async (ping = false): Promise<void> => {
    try { await api.composeWsSend(id.current, binary && !ping ? message : utf8ToBase64(message), ping ? 9 : binary ? 2 : 1) } catch (error) { setError(String(error)) }
  }
  return <ModalWindow title={translate("WebSocket Compose")} width={1000} onClose={onClose}><div className="ws-compose" onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void (connected ? send() : connect()) } }}>
    <div className="rw-flex-row"><input aria-label={translate("WebSocket URL")} className="rw-f3 mono" value={url} disabled={status !== 'Disconnected'} placeholder={translate("wss://echo.example.com")} onChange={e => setUrl(e.target.value)} /><button className="rw-btn" disabled={status !== 'Disconnected'} onClick={() => void connect()}>{translate("Connect")}</button><button className="rw-btn" disabled={status === 'Disconnected'} onClick={() => { void api.composeWsClose(id.current); setStatus('Disconnected') }}>{translate("Close Connection")}</button><span role="status">{translate(status)}</span></div>
    {error && <p role="alert">{error}</p>}
    <div className="rw-options"><select aria-label={translate("WebSocket messages")} value={filter} onChange={e => setFilter(e.target.value)}><option value="all">{translate("All")}</option><option value="received">{translate("Receive")}</option><option value="sent">{translate("Sent")}</option></select><label><input type="checkbox" checked={hidePing} onChange={e => setHidePing(e.target.checked)} />{translate("Hide Ping-Pong")}</label><button className="rw-btn" onClick={() => setMessages([])}>{translate("Clear")}</button></div>
    <div className="ws-compose-messages" role="log" style={{ height: 290, overflow: 'auto' }}>{messages.filter(row => (filter === 'all' || row.type === filter) && (!hidePing || row.opcode !== 9 && row.opcode !== 10)).map((row, index) => <div className="ws-message" key={index}><small>{new Date(row.at).toLocaleTimeString()} · {translate(row.type)} {row.opcode === 9 ? translate("Ping") : row.opcode === 10 ? translate("Pong") : row.opcode === 2 ? translate("Binary") : ''}</small><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.message ?? (row.data ? row.opcode === 2 ? row.data : base64ToText(row.data) : row.type)}</pre></div>)}</div>
    <label><input type="checkbox" checked={binary} onChange={e => setBinary(e.target.checked)} />{translate("Binary (Base64)")}</label><textarea className="rw-textarea mono" aria-label={translate("WebSocket message")} rows={5} value={message} onChange={e => setMessage(e.target.value)} />
    <div className="rw-flex-row"><button className="rw-btn" disabled={!connected} onClick={() => void send()}>{translate("Send (Ctrl ↵)")}</button><button className="rw-btn" disabled={!connected} onClick={() => void send(true)}>{translate("Send Ping")}</button><button className="rw-btn" onClick={() => { void api.openData({ title: translate("Load from File") }).then(file => { if (file.ok && file.base64) { setMessage(file.base64); setBinary(true) } }).catch(error => setError(String(error))) }}>{translate("Load from File...")}</button></div>
  </div></ModalWindow>
}
