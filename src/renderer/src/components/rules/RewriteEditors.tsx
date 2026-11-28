import type {
  AbortRule,
  ClientTLSIdentity,
  RedirectRule,
  RewriteAction,
  RewriteRule
} from '@shared/protocol';
import { api } from '../../api';
import { EditorFooter, EmptyRow, RuleHead, RuleRow, updateAt, useRuleTableKeys, uuid, type EditorProps } from './editor-common';
const REWRITE_ACTION_TYPES: { value: RewriteAction['type']; label: string }[] = [
  { value: 'request-header-set', label: 'Set request header' },
  { value: 'request-header-add', label: 'Add request header' },
  { value: 'request-header-remove', label: 'Remove request header' },
  { value: 'request-body-replace', label: 'Replace in request body' },
  { value: 'request-query-set', label: 'Set query param' },
  { value: 'request-query-remove', label: 'Remove query param' },
  { value: 'response-header-set', label: 'Set response header' },
  { value: 'response-header-add', label: 'Add response header' },
  { value: 'response-header-remove', label: 'Remove response header' },
  { value: 'response-body-replace', label: 'Replace in response body' },
  { value: 'response-status', label: 'Set response status' }
]

export function RewriteEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list: RewriteRule[] = rules.rewrite ?? []
  const setList = (next: RewriteRule[]): void => patch({ rewrite: next })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, url: '', actions: [] }])
  const keys = useRuleTableKeys(list, setList, addRow)

  const patchAction = (ri: number, ai: number, p: Partial<RewriteAction>): void =>
    setList(
      updateAt(list, ri, {
        ...list[ri],
        actions: updateAt(list[ri].actions ?? [], ai, { ...(list[ri].actions?.[ai] ?? { id: uuid(), type: 'request-header-set' }), ...p })
      })
    )

  return (
    <>
      <p className="rw-note">
        Rewrite matching requests/responses: set or remove headers, find-replace in bodies (literal or regex) and
        override the response status. All matching rules apply in order.
      </p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <div className="rw-thead">
          <div className="rw-hcell rw-check" />
          <div className="rw-hcell" style={{ flex: 2 }}>
            URL Pattern
          </div>
          <div className="rw-hcell" style={{ width: 110 }}>
            Match
          </div>
          <div className="rw-hcell" style={{ flex: 3 }}>
            Actions
          </div>
          <div className="rw-hcell rw-delcol" />
        </div>
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <div className="rw-rule-stack">
                <div className="rw-flex-row">
                  <input
                    className="rw-f2 mono"
                    type="text"
                    value={r.url}
                    placeholder="https://api.example.com/* or ^https://.*\.api\."
                    onChange={(e) => setList(updateAt(list, i, { ...r, url: e.target.value }))}
                  />
                  <label className="rw-inline-label">
                    <input type="checkbox" checked={r.isRegex === true} onChange={(e) => setList(updateAt(list, i, { ...r, isRegex: e.target.checked }))} />
                    regex
                  </label>
                </div>
                <div className="rw-actions">
                  {(r.actions ?? []).map((a, ai) => (
                    <div className="rw-action" key={a.id}>
                      <select
                        className="rw-w170"
                        value={a.type}
                        onChange={(e) => patchAction(i, ai, { type: e.target.value as RewriteAction['type'] })}
                      >
                        {REWRITE_ACTION_TYPES.map((t) => (
                          <option key={t.value} value={t.value}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                      {(a.type === 'request-header-set' || a.type === 'response-header-set' || a.type === 'request-header-remove' || a.type === 'response-header-remove' || a.type === 'request-header-add' || a.type === 'response-header-add') && (
                        <>
                          <input
                            className="rw-f1 mono"
                            type="text"
                            value={a.headerName ?? ''}
                            placeholder="Header"
                            onChange={(e) => patchAction(i, ai, { headerName: e.target.value })}
                          />
                          {a.type !== 'request-header-remove' && a.type !== 'response-header-remove' && (
                            <input
                              className="rw-f2 mono"
                              type="text"
                              value={a.headerValue ?? ''}
                              placeholder={a.type.endsWith('-add') ? 'Value (appended)' : 'Value'}
                              onChange={(e) => patchAction(i, ai, { headerValue: e.target.value })}
                            />
                          )}
                        </>
                      )}
                      {(a.type === 'request-query-set' || a.type === 'request-query-remove') && (
                        <>
                          <input
                            className="rw-f1 mono"
                            type="text"
                            value={a.queryName ?? ''}
                            placeholder="param"
                            onChange={(e) => patchAction(i, ai, { queryName: e.target.value })}
                          />
                          {a.type === 'request-query-set' && (
                            <input
                              className="rw-f2 mono"
                              type="text"
                              value={a.queryValue ?? ''}
                              placeholder="value"
                              onChange={(e) => patchAction(i, ai, { queryValue: e.target.value })}
                            />
                          )}
                        </>
                      )}
                      {(a.type === 'request-body-replace' || a.type === 'response-body-replace') && (
                        <>
                          <input
                            className="rw-f2 mono"
                            type="text"
                            value={a.search ?? ''}
                            placeholder="search"
                            onChange={(e) => patchAction(i, ai, { search: e.target.value })}
                          />
                          <input
                            className="rw-f2 mono"
                            type="text"
                            value={a.replace ?? ''}
                            placeholder="replace"
                            onChange={(e) => patchAction(i, ai, { replace: e.target.value })}
                          />
                          <label className="rw-inline-label" title="Regular expression">
                            <input type="checkbox" checked={a.regex === true} onChange={(e) => patchAction(i, ai, { regex: e.target.checked })} />
                            re
                          </label>
                          <label className="rw-inline-label" title="Case-sensitive">
                            <input type="checkbox" checked={a.caseSensitive === true} onChange={(e) => patchAction(i, ai, { caseSensitive: e.target.checked })} />
                            Aa
                          </label>
                        </>
                      )}
                      {a.type === 'response-status' && (
                        <>
                          <input
                            className="rw-w90"
                            type="number"
                            min={100}
                            max={599}
                            value={a.status ?? ''}
                            placeholder="200"
                            onChange={(e) => patchAction(i, ai, { status: Number(e.target.value) || undefined })}
                          />
                          <input
                            className="rw-f1 mono"
                            type="text"
                            value={a.statusMessage ?? ''}
                            placeholder="message"
                            onChange={(e) => patchAction(i, ai, { statusMessage: e.target.value === '' ? undefined : e.target.value })}
                          />
                        </>
                      )}
                      <button
                        className="rw-del"
                        title="Remove action"
                        onClick={() =>
                          setList(
                            updateAt(list, i, {
                              ...r,
                              actions: (r.actions ?? []).filter((_, idx) => idx !== ai)
                            })
                          )
                        }
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <button
                    className="rw-btn rw-btn-sm"
                    onClick={() =>
                      setList(
                        updateAt(list, i, {
                          ...r,
                          actions: [...(r.actions ?? []), { id: uuid(), type: 'request-header-set', headerName: '', headerValue: '' }]
                        })
                      )
                    }
                  >
                    + Add Action
                  </button>
                </div>
              </div>
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Redirect                                                            */
/* ------------------------------------------------------------------ */

const REDIRECT_CODES = [301, 302, 303, 307, 308]

export function RedirectEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list: RedirectRule[] = rules.redirect ?? []
  const setList = (next: RedirectRule[]): void => patch({ redirect: next })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, url: '', statusCode: 302, location: '' }])
  const keys = useRuleTableKeys(list, setList, addRow)

  return (
    <>
      <p className="rw-note">Answer matching requests locally with a redirect to another location.</p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead
          cols={[
            { label: 'URL Pattern', flex: 3 },
            { label: 'Match', width: 70 },
            { label: 'Status', width: 80 },
            { label: 'Location', flex: 3 }
          ]}
        />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <input
                className="rw-f3 mono"
                type="text"
                value={r.url}
                placeholder="https://old.example.com/*"
                onChange={(e) => setList(updateAt(list, i, { ...r, url: e.target.value }))}
              />
              <label className="rw-inline-label" title="Regular expression">
                <input type="checkbox" checked={r.isRegex === true} onChange={(e) => setList(updateAt(list, i, { ...r, isRegex: e.target.checked }))} />
                re
              </label>
              <select className="rw-w80" value={r.statusCode ?? 302} onChange={(e) => setList(updateAt(list, i, { ...r, statusCode: Number(e.target.value) }))}>
                {REDIRECT_CODES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <input
                className="rw-f3 mono"
                type="text"
                value={r.location}
                placeholder="https://new.example.com/path"
                onChange={(e) => setList(updateAt(list, i, { ...r, location: e.target.value }))}
              />
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Abort                                                               */
/* ------------------------------------------------------------------ */

export function AbortEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list: AbortRule[] = rules.abort ?? []
  const setList = (next: AbortRule[]): void => patch({ abort: next })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, url: '', mode: 'drop' }])
  const keys = useRuleTableKeys(list, setList, addRow)

  return (
    <>
      <p className="rw-note">
        Drop matching connections entirely (the client sees a network error) or refuse them with an immediate 502.
      </p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead
          cols={[
            { label: 'URL Pattern', flex: 3 },
            { label: 'Match', width: 70 },
            { label: 'Mode', width: 120 }
          ]}
        />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <input
                className="rw-f3 mono"
                type="text"
                value={r.url}
                placeholder="https://telemetry.example.com/*"
                onChange={(e) => setList(updateAt(list, i, { ...r, url: e.target.value }))}
              />
              <label className="rw-inline-label" title="Regular expression">
                <input type="checkbox" checked={r.isRegex === true} onChange={(e) => setList(updateAt(list, i, { ...r, isRegex: e.target.checked }))} />
                re
              </label>
              <select className="rw-w120" value={r.mode ?? 'drop'} onChange={(e) => setList(updateAt(list, i, { ...r, mode: e.target.value as AbortRule['mode'] }))}>
                <option value="drop">Drop connection</option>
                <option value="refuse">Refuse (502)</option>
              </select>
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Client TLS certificates                                             */
/* ------------------------------------------------------------------ */

export function ClientTLSEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list: ClientTLSIdentity[] = rules.clientTLSIdentities ?? []
  const setList = (next: ClientTLSIdentity[]): void => patch({ clientTLSIdentities: next })
  const addRow = (): void => setList([...list, { id: uuid(), host: '', certPath: '', keyPath: '' }])
  const keys = useRuleTableKeys(list, setList, addRow)

  const browse = async (i: number, which: 'certPath' | 'keyPath'): Promise<void> => {
    const p = await api.showOpenDialog({ title: which === 'certPath' ? 'Select certificate file' : 'Select private key file' })
    if (p) setList(updateAt(list, i, { ...list[i], [which]: p }))
  }

  return (
    <>
      <p className="rw-note">
        Present a client certificate to servers that require mutual TLS. The host pattern supports *.example.com
        wildcards; applies to HTTPS upstreams, WebSocket-over-TLS and reverse proxy targets.
      </p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead
          cols={[
            { label: 'Host Pattern', flex: 2 },
            { label: 'Certificate', flex: 3 },
            { label: 'Private Key', flex: 3 },
            { label: 'Passphrase', flex: 2 }
          ]}
        />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={true}
              onToggle={() => setList(updateAt(list, i, { ...r }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <div className="rw-rule-stack">
                <div className="rw-flex-row">
                  <input
                    className="rw-f2 mono"
                    type="text"
                    value={r.host}
                    placeholder="*.secure.example.com"
                    onChange={(e) => setList(updateAt(list, i, { ...r, host: e.target.value }))}
                  />
                </div>
                <div className="rw-flex-row">
                  <input
                    className="rw-f3 mono"
                    type="text"
                    value={r.certPath}
                    placeholder="D:\certs\client.pem"
                    onChange={(e) => setList(updateAt(list, i, { ...r, certPath: e.target.value }))}
                  />
                  <button className="rw-btn rw-btn-sm" title="Browse…" onClick={() => void browse(i, 'certPath')}>
                    …
                  </button>
                  <input
                    className="rw-f3 mono"
                    type="text"
                    value={r.keyPath}
                    placeholder="D:\certs\client.key"
                    onChange={(e) => setList(updateAt(list, i, { ...r, keyPath: e.target.value }))}
                  />
                  <button className="rw-btn rw-btn-sm" title="Browse…" onClick={() => void browse(i, 'keyPath')}>
                    …
                  </button>
                  <input
                    className="rw-f2"
                    type="password"
                    value={r.passphrase ?? ''}
                    autoComplete="new-password"
                    placeholder="passphrase (optional)"
                    onChange={(e) => setList(updateAt(list, i, { ...r, passphrase: e.target.value === '' ? undefined : e.target.value }))}
                  />
                </div>
              </div>
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Bypass Proxy List                                                   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Window                                                              */
/* ------------------------------------------------------------------ */

