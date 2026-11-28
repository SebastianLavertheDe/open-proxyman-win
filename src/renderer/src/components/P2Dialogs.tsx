import { t as translate } from '../utils/i18n'
import { useEffect, useState } from 'react'
import { ModalWindow } from './ModalWindow'
import { ProgressModal } from './ProgressModal'
import { api } from '../api'
import { useT } from '../utils/i18n'

type DialogRequest = { title: string; message?: string; initial?: string; label?: string; confirmLabel?: string; validate?(value: string): string | null; actionUrl?: string; kind: 'input' | 'confirm' | 'error'; resolve(value: string | boolean | null): void }
export function requestInput(input: Omit<DialogRequest, 'kind' | 'resolve'>): Promise<string | null> { return new Promise(resolve => window.dispatchEvent(new CustomEvent('p2-dialog', { detail: { ...input, kind: 'input', resolve } }))) }
export function confirmAction(input: Omit<DialogRequest, 'kind' | 'resolve'>): Promise<boolean> { return new Promise(resolve => window.dispatchEvent(new CustomEvent('p2-dialog', { detail: { ...input, kind: 'confirm', resolve } }))) }
export function showError(title: string, message: string, actionUrl?: string): void { window.dispatchEvent(new CustomEvent('p2-dialog', { detail: { kind: 'error', title, message, actionUrl, resolve() {} } })) }
export async function withProgress<T>(text: string, operation: () => Promise<T>): Promise<T> {
  const id = crypto.randomUUID(); window.dispatchEvent(new CustomEvent('p2-progress', { detail: { id, text } }))
  try { return await operation() } finally { window.dispatchEvent(new CustomEvent('p2-progress', { detail: { id, done: true } })) }
}
export function P2Dialogs(): React.JSX.Element {
  const t = useT(), [queue, setQueue] = useState<DialogRequest[]>([]), [value, setValue] = useState(''), [progress, setProgress] = useState<Record<string, string>>({})
  const current = queue[0]
  useEffect(() => {
    const dialog = (event: Event): void => setQueue(queue => [...queue, (event as CustomEvent<DialogRequest>).detail])
    const progressing = (event: Event): void => { const data = (event as CustomEvent<{ id: string; text: string; done?: boolean }>).detail; setProgress(current => { const next = { ...current }; if (data.done) delete next[data.id]; else next[data.id] = data.text; return next }) }
    window.addEventListener('p2-dialog', dialog); window.addEventListener('p2-progress', progressing)
    return () => { window.removeEventListener('p2-dialog', dialog); window.removeEventListener('p2-progress', progressing) }
  }, [])
  useEffect(() => setValue(current?.initial ?? ''), [current])
  const finish = (result: string | boolean | null): void => { current?.resolve(result); setQueue(queue => queue.slice(1)) }
  return <>{Object.values(progress).length > 0 && <ProgressModal text={t(Object.values(progress)[0])} />}{current && <ModalWindow title={t(current.title)} width={current.kind === 'error' ? 650 : 480} onClose={() => finish(current.kind === 'confirm' ? false : null)}>
    {current.message && <div style={{ whiteSpace: 'pre-wrap', maxHeight: 350, overflow: 'auto', overflowWrap: 'anywhere' }}>{t(current.message)}</div>}
    {current.kind === 'input' && <label className="rw-option">{t(current.label ?? 'Name')}<input autoFocus aria-label={t(current.label ?? 'Name')} value={value} onChange={e => setValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && value.trim() && !current.validate?.(value.trim())) finish(value.trim()) }} /></label>}
    {current.validate?.(value.trim()) && <p role="alert">{t(current.validate(value.trim())!)}</p>}
    <div className="repeat-modal-actions">{current.actionUrl && <button className="rw-btn" onClick={() => void api.shellOpenExternal(current.actionUrl!)}>{translate("Open Document")}</button>}{current.kind === 'error' && <button className="rw-btn" onClick={() => { void api.readLogs().then(logs => navigator.clipboard.writeText((current.message ?? '') + '\n\n' + logs)) }}>{t('Copy Logs')}</button>}<button className="rw-btn" onClick={() => finish(current.kind === 'confirm' ? false : null)}>{t(current.kind === 'error' ? 'Close' : 'Cancel')}</button>{current.kind !== 'error' && <button className="rw-btn primary" disabled={current.kind === 'input' && (!value.trim() || !!current.validate?.(value.trim()))} onClick={() => finish(current.kind === 'input' ? value.trim() : true)}>{t(current.confirmLabel ?? (current.kind === 'input' ? 'Save' : 'Confirm'))}</button>}</div>
  </ModalWindow>}</>
}
