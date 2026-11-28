import { useT } from '../utils/i18n'
// Access Control window (Proxyman Tools → Access Control): decide how remote
// devices can connect to the proxy — Allow All / Disallow All / Specify
// Remote Devices by IP / Prompt. Loopback is always allowed.
import { useEffect, useState } from 'react'
import { api } from '../api'
import type { AccessControlConfig, AccessControlEntry, AccessControlMode } from '@shared/protocol'
import './AccessControlWindow.css'

const MODES: { id: AccessControlMode; label: string }[] = [
  { id: 'allowAll', label: 'Allow All' },
  { id: 'disallowAll', label: 'Disallow All' },
  { id: 'allowList', label: 'Specify Remote Devices by IP' },
  { id: 'prompt', label: 'Prompt to allow unauthorized connections' }
]

function uid(): string {
  return 'ac-' + Math.random().toString(36).slice(2, 10)
}

function normalizeInputIp(ip: string): string {
  return ip.trim().toLowerCase()
}

export function AccessControlWindow({
  config,
  onPatch,
  onClose
}: {
  config: AccessControlConfig | undefined
  onPatch(conf: AccessControlConfig): void
  onClose(): void
}): React.JSX.Element {
  const mode = config?.mode ?? 'allowAll'
  const entries = Array.isArray(config?.entries) ? config!.entries : []
  const [selected, setSelected] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ editing: AccessControlEntry | null; ip: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<AccessControlEntry[] | null>(null)

  const patch = (next: Partial<AccessControlConfig>): void => {
    onPatch({ mode, entries, ...next })
  }

  const addOrSave = (): void => {
    if (!dialog) return
    const ip = normalizeInputIp(dialog.ip)
    if (!ip) return
    if (dialog.editing) {
      patch({ entries: entries.map((e) => (e.id === dialog.editing!.id ? { ...e, ip } : e)) })
    } else {
      patch({ entries: [...entries, { id: uid(), ip, enabled: true }] })
    }
    setDialog(null)
  }

  const deleteEntries = (list: AccessControlEntry[]): void => {
    const ids = new Set(list.map((e) => e.id))
    patch({ entries: entries.filter((e) => !ids.has(e.id)) })
    setConfirmDelete(null)
    setSelected(null)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.ctrlKey && (e.key === 'n' || e.key === 'N') && mode === 'allowList') {
      e.preventDefault()
      setDialog({ editing: null, ip: '' })
    } else if (e.key === 'Delete' && selected && mode === 'allowList') {
      e.preventDefault()
      const rows = entries.filter((r) => r.id === selected)
      if (rows.length > 0) setConfirmDelete(rows)
    } else if (e.key === 'Escape') {
      if (dialog) setDialog(null)
      else if (confirmDelete) setConfirmDelete(null)
      else onClose()
    }
  }

  return (
    <div className="acwin-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={onKeyDown} tabIndex={-1}>
      <div className="acwin" role="dialog" aria-label="Access Control">
        <div className="acwin-head">
          <span className="acwin-title">Access Control</span>
          <button className="acwin-close" title="Close (Esc)" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="acwin-body">
          <div className="acwin-section-label">Access Control Mode</div>
          <div className="acwin-modes">
            {MODES.map((m) => (
              <label key={m.id} className="acwin-mode">
                <input type="radio" name="ac-mode" checked={mode === m.id} onChange={() => patch({ mode: m.id })} />
                <span>{m.label}</span>
              </label>
            ))}
          </div>

          {mode === 'allowList' && (
            <div className="acwin-table-wrap">
              <div className="acwin-toolbar">
                <button title="Add IP Address (Ctrl N)" onClick={() => setDialog({ editing: null, ip: '' })}>
                  +
                </button>
                <button
                  title="Delete Selected IP Addresses"
                  disabled={!selected}
                  onClick={() => {
                    const rows = entries.filter((r) => r.id === selected)
                    if (rows.length > 0) setConfirmDelete(rows)
                  }}
                >
                  −
                </button>
              </div>
              <div className="acwin-cols">
                <div className="acwin-col acwin-col-enabled">Enabled</div>
                <div className="acwin-col">IP</div>
              </div>
              <div className="acwin-rows">
                {entries.length === 0 && <div className="acwin-empty">Click &quot;+&quot; or &quot;Ctrl N&quot; to add an IP address</div>}
                {entries.map((e) => (
                  <div
                    key={e.id}
                    className={'acwin-row' + (selected === e.id ? ' selected' : '')}
                    onClick={() => setSelected(e.id)}
                    onDoubleClick={() => setDialog({ editing: e, ip: e.ip })}
                  >
                    <div className="acwin-col acwin-col-enabled">
                      <input
                        type="checkbox"
                        checked={e.enabled}
                        onChange={(ev) => patch({ entries: entries.map((x) => (x.id === e.id ? { ...x, enabled: ev.target.checked } : x)) })}
                      />
                    </div>
                    <div className="acwin-col">{e.ip}</div>
                    <div className="acwin-row-actions">
                      <button
                        title="Edit"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          setDialog({ editing: e, ip: e.ip })
                        }}
                      >
                        Edit
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="acwin-help">
<button className="dlg-link" onClick={() => void api.shellOpenExternal('https://docs.proxyman.com/advanced-features/access-control')}>Help</button>
            <p>Determine how Remote Devices can connect to the Proxyman app.</p>
            <p className="acwin-help-muted">Loopback (localhost) connections are always allowed.</p>
          </div>
        </div>

        {dialog && (
          <div className="acwin-dialog-overlay" onMouseDown={(e) => e.target === e.currentTarget && setDialog(null)}>
            <div className="acwin-dialog" role="dialog" aria-label={dialog.editing ? 'Edit IP Address' : 'Add IP Address'}>
              <div className="acwin-dialog-title">{dialog.editing ? 'Edit IP Address' : 'Add IP Address'}</div>
              <label className="acwin-dialog-field">
                <span>IP Address</span>
                <input
                  autoFocus
                  value={dialog.ip}
                  placeholder="192.168.1.10"
                  onChange={(e) => setDialog({ ...dialog, ip: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      addOrSave()
                    }
                  }}
                />
              </label>
              <div className="acwin-dialog-help">The IPv4 or IPv6 address of the remote device</div>
              <div className="acwin-dialog-actions">
                <button onClick={() => setDialog(null)}>Cancel</button>
                <button className="primary" onClick={addOrSave}>
                  {dialog.editing ? 'Update' : 'Add'}
                </button>
              </div>
            </div>
          </div>
        )}

        {confirmDelete && (
          <div className="acwin-dialog-overlay" onMouseDown={(e) => e.target === e.currentTarget && setConfirmDelete(null)}>
            <div className="acwin-dialog" role="alertdialog" aria-label="Delete Selected IP Addresses">
              <div className="acwin-dialog-title">Delete Selected IP Addresses</div>
              <div className="acwin-dialog-help">Are you sure to delete selected IP addresses? This action could not be reverted.</div>
              <div className="acwin-dialog-actions">
                <button onClick={() => setConfirmDelete(null)}>Cancel</button>
                <button className="danger" onClick={() => deleteEntries(confirmDelete)}>
                  Delete
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Prompt modal: engine asks whether to allow an unauthorized connection. */
export function AccessControlPromptModal({ id, ip, onDone }: { id: number; ip: string; onDone(): void }): React.JSX.Element {
  const t = useT()
  useEffect(() => {
    const timer = setTimeout(() => {
      void apiRespond(id, false)
      onDone()
    }, 30_000)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  return (
    <div className="acwin-dialog-overlay">
      <div className="acwin-dialog" role="alertdialog" aria-label="Unauthorized connection">
        <div className="acwin-dialog-title">{t('Allow incoming connection?')}</div>
        <div className="acwin-dialog-help">
          <p style={{whiteSpace:'pre-wrap'}}>{t('Do you allow this device to connect to Proxyman?\n\n(You can manage the Access Control setting in Tools -> Proxy Settings)')}</p><b>{ip}</b>
        </div>
        <div className="acwin-dialog-actions">
          <button
            className="danger"
            onClick={() => {
              void apiRespond(id, false)
              onDone()
            }}
          >
            Deny
          </button>
          <button
            className="primary"
            onClick={() => {
              void apiRespond(id, true)
              onDone()
            }}
          >
            Allow
          </button>
        </div>
      </div>
    </div>
  )
}

function apiRespond(id: number, allow: boolean): Promise<void> {
  return api.respondAccessControl(id, allow)
}
