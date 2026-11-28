// Customize Previewer window (Proxyman Tools -> Customize Previewer Tab):
// manage user-defined custom body previewer tabs, grouped into Request Panel
// and Response Panel lists. Add/Edit opens a nested dialog; Delete is immediate
// (no confirmation, matching Proxyman).
import { useState } from 'react'
import { api } from '../api'
import type { UserCustomTabDef } from '@shared/protocol'
import './CustomizePreviewerWindow.css'

export interface CustomizePreviewerWindowProps {
  tabs: UserCustomTabDef[]
  onAdd(def: Omit<UserCustomTabDef, 'id'>): void
  onUpdate(def: UserCustomTabDef): void
  onDelete(id: string): void
  onClose(): void
}

type SyntaxOption = 'none' | 'json' | 'javascript' | 'xml' | 'html' | 'css'

const SYNTAX_OPTIONS: { value: SyntaxOption; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'json', label: 'JSON' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'xml', label: 'XML' },
  { value: 'html', label: 'HTML' },
  { value: 'css', label: 'CSS' }
]

interface DialogState {
  editing: UserCustomTabDef | null
  name: string
  location: 'request' | 'response'
  syntax: SyntaxOption
  beautify: boolean
}

/** 'plain' (and undefined) render as the "None" option in the dropdown. */
function toOption(syntax: UserCustomTabDef['syntax']): SyntaxOption {
  return !syntax || syntax === 'plain' ? 'none' : syntax
}

export function CustomizePreviewerWindow({ tabs, onAdd, onUpdate, onDelete, onClose }: CustomizePreviewerWindowProps): React.JSX.Element {
  const [dialog, setDialog] = useState<DialogState | null>(null)

  const requestTabs = tabs.filter((t) => t.location === 'request')
  const responseTabs = tabs.filter((t) => t.location === 'response')

  const openCreate = (): void => setDialog({ editing: null, name: '', location: 'request', syntax: 'none', beautify: false })

  const openEdit = (def: UserCustomTabDef): void =>
    setDialog({ editing: def, name: def.name, location: def.location, syntax: toOption(def.syntax), beautify: def.beautify ?? false })

  const save = (): void => {
    if (!dialog) return
    const name = dialog.name.trim()
    if (!name) return
    const def: Omit<UserCustomTabDef, 'id'> = {
      name,
      location: dialog.location,
      syntax: dialog.syntax === 'none' ? 'plain' : dialog.syntax,
      beautify: dialog.beautify
    }
    if (dialog.editing) onUpdate({ ...dialog.editing, ...def })
    else onAdd(def)
    setDialog(null)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      if (dialog) setDialog(null)
      else onClose()
    }
  }

  const renderGroup = (title: string, rows: UserCustomTabDef[]): React.JSX.Element => (
    <div className="cpw-group">
      <div className="cpw-group-title">{title}</div>
      <div className="cpw-group-list">
        {rows.length === 0 && <div className="cpw-empty">Click + to add a custom tab</div>}
        {rows.map((t) => (
          <div key={t.id} className="cpw-row">
            <span className="cpw-row-name" title={t.name}>
              {t.name}
            </span>
            <div className="cpw-row-actions">
              <button title="Edit" onClick={() => openEdit(t)}>
                Edit
              </button>
              <button title="Delete" onClick={() => onDelete(t.id)}>
                Delete
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )

  return (
    <div
      className="cpw-overlay"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      <div className="cpw" role="dialog" aria-label="Custom Body Previewers Tabs">
        <div className="cpw-head">
          <div className="cpw-head-text">
            <span className="cpw-title">Custom Body Previewers Tabs</span>
            <span className="cpw-subtitle">Display Request/Response Body with different formats.</span>
          </div>
          <button className="cpw-close" title="Close (Esc)" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cpw-body"><p>OpenProxyman is open source. Custom previewers, multiple tabs, split view and dark mode are free to use.</p>
          <div className="cpw-toolbar">
            <button onClick={openCreate}>Add Custom Tabs</button>
          </div>
          {renderGroup('Request Panel', requestTabs)}
          {renderGroup('Response Panel', responseTabs)}
        </div>

        <div className="cpw-footer">Auto beautify the minified content applies to HTML, CSS and JS only.</div>

        {dialog && (
          <div className="cpw-dialog-overlay" onMouseDown={(e) => e.target === e.currentTarget && setDialog(null)}>
            <div className="cpw-dialog" role="dialog" aria-label={dialog.editing ? 'Edit Custom Tab' : 'Create new Custom Tab'}>
              <label className="cpw-field">
                <span className="cpw-field-label">Custom Tab Name:</span>
                <input
                  className="cpw-name-input"
                  autoFocus
                  value={dialog.name}
                  placeholder="My Tab"
                  onChange={(e) => setDialog({ ...dialog, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      save()
                    }
                  }}
                />
              </label>
              <div className="cpw-field-help">Use short name (&lt; 10 chars) to look best</div>

              <div className="cpw-field">
                <span className="cpw-field-label">Tab Location:</span>
                <div className="cpw-field-radios">
                  <label>
                    <input
                      type="radio"
                      name="cpw-location"
                      checked={dialog.location === 'request'}
                      onChange={() => setDialog({ ...dialog, location: 'request' })}
                    />
                    <span>Request Panel</span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="cpw-location"
                      checked={dialog.location === 'response'}
                      onChange={() => setDialog({ ...dialog, location: 'response' })}
                    />
                    <span>Response Panel</span>
                  </label>
                </div>
              </div>

              <div className="cpw-field">
                <span className="cpw-field-label">Syntax Highlighting:</span>
                <select value={dialog.syntax} onChange={(e) => setDialog({ ...dialog, syntax: e.target.value as SyntaxOption })}>
                  {SYNTAX_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>

              <label className="cpw-field cpw-field-check">
                <input type="checkbox" checked={dialog.beautify} onChange={(e) => setDialog({ ...dialog, beautify: e.target.checked })} />
                <span>Auto beautify the minified content</span>
              </label>
              <div className="cpw-field-help">Only apply to HTML, CSS and JS</div>

              <button
                className="cpw-link"
                onClick={() => void api.shellOpenExternal('https://docs.proxyman.io/scripting/scripting-tools/custom-previewer-tab')}
              >
                Learn how to use?...
              </button>

              <div className="cpw-dialog-actions">
                <button onClick={() => setDialog(null)}>Cancel</button>
                <button className="primary" disabled={dialog.name.trim() === ''} onClick={save}>
                  Save
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
