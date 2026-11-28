import { ContextMenu, type CtxMenuEntry } from './ContextMenu'
import { confirmAction, showError } from './P2Dialogs'
import { ScriptLibrary } from './ScriptLibrary'
// Scripting: create and edit node:vm scripts that hook into traffic.
// Supports the hooks onBeforeRequest / onBeforeResponse / onConnect /
// onWebSocketMessage (async-capable), per-script URL conditions, named
// environment variables, a script templates gallery and npm packages
// installable into the sandbox. All edits stay local until "Save" patches
// rules.scripts / rules.environments.
import { useEffect, useState, useRef } from 'react'
import Editor from '@monaco-editor/react'
import { ensureMonacoSetup } from '../monacoSetup'
import { ModalWindow } from './ModalWindow'
import { api } from '../api'
import type { Rules, ScriptEntry, ScriptEnvironment } from '@shared/protocol'
import { SCRIPT_TEMPLATES } from '../utils/scriptTemplates'
import './ScriptingWindow.css'
import { RuleMatchingFields } from './rules/editor-common'
import { monacoOptions, useEditorDefaults } from '../utils/editorPreferences'

const TEMPLATE_CODE = `// OpenProxyman script — runs in a node:vm sandbox (async hooks supported).
//
// Define any of these hooks:
//   onConnect(ctx)              retarget the upstream (ctx.request.host/port/scheme)
//   onBeforeRequest(ctx)        edit the outgoing request
//   onBeforeResponse(ctx)       edit the response before delivery
//   onWebSocketMessage(ctx)     inspect/edit/drop WS messages
//
// ctx.request  = { method, url, headers: { name -> value }, queries, body: string, json() }
// ctx.response = { status, headers, body, json() }
// ctx.environment = active environment variables (see Environments panel)
// ctx.setHeader(name, value) / ctx.removeHeader(name)
// ctx.replaceInBody(search, replace)
// ctx.log(msg)
// Sandbox globals: Buffer, fs, atob/btoa, TextEncoder/TextDecoder, URL,
// URLSearchParams, setTimeout, sleep(ms), abort(), sharedState,
// clearSharedState(), writeToFile(content, path), isFileExists(path)
// require('lodash') resolves packages installed via "npm install…" below;
// require('@libs/hashes.js') / require('@addons/Base64.js') are built in.

async function onBeforeRequest(ctx) {
  // ctx.request.setHeader('x-openproxyman', ctx.environment.env ?? 'scripted')
}

async function onBeforeResponse(ctx) {
  // ctx.replaceInBody('http://', 'https://')
}
`

// ctx.request  = { method, url, headers: { name -> value }, queries, body: string, json() }
// ctx.response = { status, headers, body, json() }
// ctx.environment = active environment variables (see Environments panel)
// ctx.request.setHeader(name, value) / ctx.request.removeHeader(name)
// ctx.response.setHeader / removeHeader / replaceInBody(search, replace)
// (ctx.setHeader / ctx.replaceInBody are convenience passthroughs)
// ctx.log(msg)
// Sandbox globals: Buffer, fs, atob/btoa, TextEncoder/TextDecoder, URL,
// URLSearchParams, setTimeout, sleep(ms), abort(), sharedState,
// clearSharedState(), writeToFile(content, path), isFileExists(path)
// require('lodash') resolves packages installed via "npm install…" below;
// require('@libs/hashes.js') / require('@addons/Base64.js') are built in.
const HINT_TEXT =
  'Hooks: onConnect / onBeforeRequest / onBeforeResponse / onWebSocketMessage — sync or async (5s timeout). ' +
  'ctx.request = { method, url, headers, queries, body }, ctx.response = { status, headers, body }, ctx.environment = active vars. ' +
  'Globals: Buffer, fs, atob/btoa, URL, setTimeout, sleep(), abort(), sharedState, writeToFile(). ' +
  'require(...) resolves from the scripting-modules directory (npm install below); @libs/… and @addons/… are built in.'

function newScript(count: number): ScriptEntry {
  return {
    id: `script-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: `Script ${count + 1}`,
    enabled: true,
    code: TEMPLATE_CODE
  }
}

function newEnvironment(count: number): ScriptEnvironment {
  return {
    id: `env-${Date.now().toString(36)}`,
    name: `Environment ${count + 1}`,
    vars: { env: 'production' }
  }
}

export function ScriptingWindow({
  rules,
  onPatch,
  onClose
}: {
  rules: Rules
  onPatch(patch: Partial<Rules>): void
  onClose(): void
}): React.JSX.Element {
  const editorDefaults = useEditorDefaults()
  const editorRef = useRef<import('monaco-editor').editor.IStandaloneCodeEditor | null>(null)
  const [more, setMore] = useState<{x:number;y:number}|null>(null)
  const [hideSystem, setHideSystem] = useState(false)
  const [scripts, setScripts] = useState<ScriptEntry[]>(rules.scripts)
  const [environments, setEnvironments] = useState<ScriptEnvironment[]>(rules.environments ?? [])
  const [activeEnvId, setActiveEnvId] = useState<string | undefined>(rules.activeEnvironmentId)
  const [selectedId, setSelectedId] = useState<string | null>(rules.scripts[0]?.id ?? null)
  const [dirty, setDirty] = useState(false)
  const [npmInput, setNpmInput] = useState('')
  const [npmStatus, setNpmStatus] = useState<{ ok: boolean; message: string } | null>(null)
  const [npmBusy, setNpmBusy] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [templateFilter, setTemplateFilter] = useState('')
  // Monaco (+ its workers) loads on first editor window open, not at app start
  const [monacoReady, setMonacoReady] = useState(false)
  useEffect(() => {
    let alive = true
    void ensureMonacoSetup().then(() => {
      if (alive) setMonacoReady(true)
    })
    return () => {
      alive = false
    }
  }, [])
  // Console Log panel (Proxyman scripting bottom bar): engine sandbox logs
  const [logs, setLogs] = useState<{ level: string; script: string; text: string; at: number }[]>([])
  const [consoleOpen, setConsoleOpen] = useState(false)
  const [logFilter, setLogFilter] = useState<'all' | 'log' | 'warn' | 'error' | 'system'>('all')

  useEffect(() => {
    const off = api.on('engine:scriptLog', (...args: unknown[]) => {
      const l = args[0] as { level: string; script: string; text: string; at: number }
      setLogs((prev) => [...prev.slice(-499), l])
    })
    const system = api.on('engine:log', (...args) => { const log = args[0] as { level: string; message: string }; setLogs(prev => [...prev.slice(-499), { level: 'system', script: 'Proxyman', text: log.message, at: Date.now() }]) })
    return () => { off(); system() }
  }, [])

  // Scripting menu (Beautify... Ctrl+B / Save and Activate Ctrl+S)
  useEffect(() => {
    const beautify = (): void => doBeautify()
    const saveActivate = (): void => save()
    window.addEventListener('scripting-beautify', beautify)
    window.addEventListener('scripting-save-activate', saveActivate)
    return () => {
      window.removeEventListener('scripting-beautify', beautify)
      window.removeEventListener('scripting-save-activate', saveActivate)
    }
  })

  /** Minimal JS beautifier: re-indent by braces/brackets (Proxyman "Beautify..."). */
  const doBeautify = (): void => {
    if (!selected) return
    const src = selected.code
    let out = ''
    let indent = 0
    const pad = (n: number): string => '  '.repeat(Math.max(0, n))
    for (const rawLine of src.replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.trim()
      if (!line) {
        out += '\n'
        continue
      }
      const closes = (line.match(/^[}\])]/g) ?? []).length
      if (closes > 0) indent -= closes
      out += pad(indent) + line + '\n'
      const opens = (line.match(/[([{]\s*$/g) ?? []).length
      if (opens > 0) indent += opens
    }
    patchSelected({ code: out.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n' })
  }

  // Ctrl+B / Ctrl+S inside the window (Proxyman scripting shortcuts)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = e.key.toLowerCase()
      if (k === 'b') {
        e.preventDefault()
        doBeautify()
      } else if (k === 's') {
        e.preventDefault()
        save()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // sync from parent after a save (rules object is replaced) or external change
  useEffect(() => {
    setScripts(rules.scripts)
    setEnvironments(rules.environments ?? [])
    setActiveEnvId(rules.activeEnvironmentId)
    setDirty(false)
    setSelectedId((prev) => (prev && rules.scripts.some((s) => s.id === prev) ? prev : rules.scripts[0]?.id ?? null))
  }, [rules.scripts, rules.environments, rules.activeEnvironmentId])

  const selected = scripts.find((s) => s.id === selectedId) ?? null

  const mutate = (next: ScriptEntry[]): void => {
    setScripts(next)
    setDirty(true)
  }

  const addScript = (): void => {
    const script = newScript(scripts.length)
    mutate([...scripts, script])
    setSelectedId(script.id)
  }

  const removeScript = (id: string): void => {
    const idx = scripts.findIndex((s) => s.id === id)
    const next = scripts.filter((s) => s.id !== id)
    mutate(next)
    if (id === selectedId) {
      setSelectedId(next[Math.min(idx, next.length - 1)]?.id ?? null)
    }
  }

  const toggleEnabled = (id: string): void => {
    mutate(scripts.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)))
  }

  const patchSelected = (p: Partial<ScriptEntry>): void => {
    if (!selected) return
    mutate(scripts.map((s) => (s.id === selected.id ? { ...s, ...p } : s)))
  }

  const save = (): void => {
    onPatch({ scripts, environments, activeEnvironmentId: activeEnvId })
    setDirty(false)
  }

  const npmInstall = async (): Promise<void> => {
    if (!npmInput.trim()) return
    setNpmBusy(true)
    setNpmStatus(null)
    try {
      const res = await api.scriptingNpmInstall(npmInput.trim())
      setNpmStatus({ ok: res.ok, message: res.message })
      if (res.ok) setNpmInput('')
    } catch (err) {
      setNpmStatus({ ok: false, message: (err as Error).message })
    } finally {
      setNpmBusy(false)
    }
  }

  const patchEnv = (id: string, vars: Record<string, string>): void => {
    setEnvironments(environments.map((e) => (e.id === id ? { ...e, vars } : e)))
    setDirty(true)
  }

  const monacoTheme = document.documentElement.dataset.theme === 'dark' ? 'vs-dark' : 'vs'
  const activeEnv = environments.find((e) => e.id === activeEnvId)

  return (
    <ModalWindow title="Scripting" width={1120} onClose={onClose}>
      <div className="scripting-root">
        <div className="scripting-list">
          <label style={{display:'block',padding:8}}>Execution mode<select aria-label="Script execution mode" value={rules.scriptExecutionMode ?? 'first'} onChange={e => onPatch({scriptExecutionMode:e.target.value as 'first'|'all'})}><option value="first">First matching script (Proxyman)</option><option value="all">All matching scripts</option></select></label>
          <ScriptLibrary rules={rules} scripts={scripts} selectedId={selectedId} select={setSelectedId} makeScript={() => newScript(scripts.length)} change={(next) => { setScripts(next); setDirty(true); if (!next.some(s => s.id === selectedId)) setSelectedId(next[0]?.id ?? null) }} patchRules={onPatch} />
          <button className="scripting-add" onClick={addScript}>
            + New Script
          </button>
          <div className="scripting-env">
            <div className="scripting-env-title">
              Environments
              <button
                className="scripting-add-env"
                title="Add environment"
                onClick={() => {
                  const env = newEnvironment(environments.length)
                  setEnvironments([...environments, env])
                  setActiveEnvId(env.id)
                  setDirty(true)
                }}
              >
                +
              </button>
            </div>
            <select
              className="scripting-env-select"
              value={activeEnvId ?? ''}
              onChange={(e) => {
                setActiveEnvId(e.target.value || undefined)
                setDirty(true)
              }}
            >
              <option value="">(none active)</option>
              {environments.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
            {activeEnv &&
              Object.entries(activeEnv.vars).map(([k, v]) => (
                <div className="scripting-env-var" key={k}>
                  <input
                    className="mono"
                    value={k}
                    onChange={(e) => {
                      const vars: Record<string, string> = {}
                      for (const [kk, vv] of Object.entries(activeEnv.vars)) vars[kk === k ? e.target.value : kk] = vv
                      patchEnv(activeEnv.id, vars)
                    }}
                  />
                  <input
                    className="mono"
                    value={v}
                    onChange={(e) => patchEnv(activeEnv.id, { ...activeEnv.vars, [k]: e.target.value })}
                  />
                </div>
              ))}
          </div>
          <div className="scripting-npm">
            <div className="scripting-env-title">npm packages</div>
            <div className="scripting-npm-row">
              <input
                className="mono"
                placeholder="lodash moment"
                value={npmInput}
                onChange={(e) => setNpmInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void npmInstall()
                }}
              />
              <button className="scripting-add-env" disabled={npmBusy} onClick={() => void npmInstall()} title="Install into the script sandbox">
                {npmBusy ? '…' : 'install'}
              </button>
            </div>
            {npmStatus && <div className={'scripting-npm-status' + (npmStatus.ok ? ' ok' : ' err')}>{npmStatus.message}</div>}
          </div>
        </div>
        <div className="scripting-editor">
          <div className="scripting-editor-bar">
            <input
              className="scripting-name-input"
              value={selected?.name ?? ''}
              placeholder="Script name"
              spellCheck={false}
              disabled={!selected}
              onChange={(e) => patchSelected({ name: e.target.value })}
            />
            <input
              className="scripting-url-input mono"
              value={selected?.url ?? ''}
              placeholder="URL condition: https://api.example.com/* (blank = all)"
              spellCheck={false}
              disabled={!selected}
              onChange={(e) => patchSelected({ url: e.target.value === '' ? undefined : e.target.value })}
            />
            <label className="scripting-re" title="Treat the URL condition as a regular expression">
              <input
                type="checkbox"
                checked={selected?.isRegex === true}
                disabled={!selected}
                onChange={(e) => patchSelected({ isRegex: e.target.checked })}
              />
              re
            </label>
            {dirty && <span className="scripting-dirty">unsaved</span>}
            <span className="scripting-bar-spacer" />
          </div>
          <div className="scripting-run-options"><span>Run Script on:</span>{([['runOnRequest', 'Request'], ['runOnResponse', 'Response'], ['mockApi', 'Mock API'], ['runOnWebSocket', 'Modify WebSocket Messages']] as const).map(([field, label]) => <label key={field}><input type="checkbox" disabled={!selected} checked={field === 'mockApi' ? selected?.mockApi === true : selected?.[field] !== false} onChange={(e) => patchSelected({ [field]: e.target.checked })} />{label}</label>)}</div>
          <div className="scripting-hint">{HINT_TEXT}</div>
          {selected && <RuleMatchingFields rule={selected} onChange={patchSelected}/>}
          {selected && monacoReady ? (
            <div className="scripting-editor-body">
              <Editor
                onMount={editor => { editorRef.current = editor }}
                height="100%"
                theme={monacoTheme}
                language="javascript"
                value={selected.code}
                onChange={(v) => patchSelected({ code: v ?? '' })}
                options={{
                  automaticLayout: true,
                  lineNumbersMinChars: 3,
                  renderLineHighlight: 'none',
                  ...monacoOptions(editorDefaults)
                }}
              />
            </div>
          ) : (
            <div className="scripting-empty">Select or create a script</div>
          )}
          <div className="scripting-bottombar">
            <button className="scripting-save" onClick={event => setMore({x:event.clientX,y:event.clientY})}>More</button>
            <button className="scripting-save" disabled={!selected} title="Re-indent the script (Ctrl+B)" onClick={doBeautify}>
              Beautify <span className="kbd">Ctrl+B</span>
            </button>
            <button className="scripting-save" onClick={() => setTemplatesOpen(true)} title="Start from a ready-made script">
              Templates
            </button>
            <button
              className="scripting-save"
              title="Install npm packages into the script sandbox (panel on the left)"
              onClick={() => document.querySelector<HTMLInputElement>('.scripting-npm-row input')?.focus()}
            >
              Use npm install
            </button>
            <button className="scripting-save" onClick={() => setConsoleOpen((v) => !v)} title="Toggle the Console Log panel">
              {consoleOpen ? 'Hide Console Log Panel' : 'Show Console Log Panel'}
            </button>
            <span className="scripting-bar-spacer" />
            {dirty && <span className="scripting-dirty">unsaved</span>}
            <button className="scripting-save primary" disabled={!dirty} title="Save and activate (Ctrl+S)" onClick={save}>
              Save &amp; Activate <span className="kbd">Ctrl+S</span>
            </button>
          </div>
          {consoleOpen && (
            <div className="scripting-console">
              <div className="scripting-console-bar">
                <select className="scripting-log-filter" value={logFilter} onChange={(e) => setLogFilter(e.target.value as 'all' | 'log' | 'warn' | 'error' | 'system')}>
                  <option value="all">All Logs</option>
                  <option value="system">System Logs</option>
                  <option value="log">User Logs</option>
                  <option value="warn">Warnings</option>
                  <option value="error">Errors</option>
                </select>
                <span className="scripting-bar-spacer" />
                <button className="scripting-save" onClick={() => setLogs([])}>
                  Clear Console Log
                </button>
                <button className="scripting-save" onClick={() => setConsoleOpen(false)}>
                  Hide
                </button>
              </div>
              <div className="scripting-console-body mono">
                {logs.filter((l) => (logFilter === 'all' || l.level === logFilter) && (!hideSystem || l.level !== 'system')).length === 0 && (
                  <div className="scripting-console-empty">
                    <div className="scripting-console-empty-title" style={{ fontWeight: 600, fontSize: 13, color: 'var(--text)' }}>
                      Empty Console
                    </div>
                    <div className="scripting-console-empty-sub" style={{ marginTop: 2, fontSize: 12 }}>
                      Use console.log() to log events
                    </div>
                  </div>
                )}
                {logs
                  .filter((l) => (logFilter === 'all' || l.level === logFilter) && (!hideSystem || l.level !== 'system'))
                  .map((l, i) => (
                    <div key={i} className={'scripting-log-line ' + l.level}>
                      <span className="log-time">{new Date(l.at).toLocaleTimeString()}</span>
                      <span className="log-script">{l.script}</span>
                      <span className="log-text">{l.text}</span>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {more && <ContextMenu x={more.x} y={more.y} onClose={() => setMore(null)} items={[
        { header: true, label: 'Configs' },
        { type: 'sub', label: 'Documentations', items: [['Scripting', 'scripting'], ['Addons', 'scripting/addons'], ['Built-in JS Libraries', 'scripting/built-in-libraries'], ['Environment Variables', 'scripting/environment-variables'], ['Snippet Code Docs...', 'scripting/snippet-code']].map(([label,path]) => ({ type:'item',label,onClick:() => void api.shellOpenExternal('https://docs.proxyman.com/'+path) })) },
        { type: 'item', label: 'Write your Custom Addons...', onClick: () => void api.shellOpenExternal('https://docs.proxyman.com/scripting/addons') },
        { type: 'item', label: 'Open Custom Addons Folder...', onClick: () => { void api.appInfo().then(info => api.shellShowItemInFolder(info.dataDir + '/scripting-modules/@users/')) } },
        { type: 'item', label: 'Import JSON or Other File...', onClick: () => { void api.scriptingImportFile().then(name => { if(name) setLogs(prev => [...prev, {level:'system',script:'Import',text:`require('${name}')`,at:Date.now()}]) }).catch(error => showError('Import Failed',String(error))) } },
        { type: 'item', label: 'Reset Shared State', onClick: () => { void confirmAction({ title:'Verify Action', message:'Reset shared state for all running scripts?',confirmLabel:'Reset' }).then(async ok => { if(ok) { await api.resetScriptState(); setLogs(prev => [...prev,{level:'system',script:'Proxyman',text:'Shared state reset.',at:Date.now()}]) } }).catch(error => showError('Reset Failed',String(error))) } },
        { type: 'checkbox', label: 'Hide Proxyman Logs in Console Log', checked: hideSystem, onClick: () => setHideSystem(!hideSystem) },
        { type: 'item', label: 'Scroll to the bottom...', onClick: () => { const body = document.querySelector('.scripting-console-body'); if(body) body.scrollTop = body.scrollHeight } },
        { type: 'item', label: consoleOpen ? 'Hide Console Log Panel' : 'Show Console Log Panel', onClick: () => setConsoleOpen(!consoleOpen) }
      ]} />}
      {templatesOpen && (
        <div className="repeat-modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && setTemplatesOpen(false)}>
          <div className="repeat-modal tpl-modal">
            <div className="repeat-modal-title">Script Templates</div>
            <div className="tpl-subtitle">Replace the current script with a template. Press Ctrl+Z in the editor to undo.</div><button className="dlg-link" onClick={() => void api.shellOpenExternal('https://docs.proxyman.com/scripting/snippet-code')}>See all Snippet Code</button><button className="rw-btn" onClick={() => setTemplateFilter('')}>Clear Filter</button>
            {!SCRIPT_TEMPLATES.some(t => !templateFilter.trim() || (t.title + ' ' + t.summary + ' ' + t.code).toLowerCase().includes(templateFilter.trim().toLowerCase())) && <p>No Results for "{templateFilter}"</p>}
            <input
              className="scripting-url-input mono"
              placeholder="Filter by name, description, or code"
              value={templateFilter}
              onChange={(e) => setTemplateFilter(e.target.value)}
            />
            <div className="tpl-list">
              {SCRIPT_TEMPLATES.filter((t) => {
                const q = templateFilter.trim().toLowerCase()
                return !q || t.title.toLowerCase().includes(q) || t.summary.toLowerCase().includes(q) || t.code.toLowerCase().includes(q)
              }).map((t) => (
                <div key={t.title} className="tpl-row">
                  <div className="tpl-info">
                    <div className="tpl-title">{t.title} {/onRequest/.test(t.code) && <small className="rw-badge" title="Runs before a request">onRequest</small>} {/onResponse/.test(t.code) && <small className="rw-badge" title="Runs before a response">onResponse</small>} {/onWebsocket/i.test(t.code) && <small className="rw-badge" title="Modify WebSocket Messages">WebSocket</small>} {/mock/i.test(t.title) && <small className="rw-badge">Mock API</small>}</div>
                    <div className="tpl-summary">{t.summary}</div>
                  </div>
                  <button className="rw-btn" onClick={() => void navigator.clipboard.writeText(t.code)}>
                    Copy the code
                  </button>
                  <button
                    className="rw-btn primary"
                    disabled={!selected}
                    title="Replace the whole script in the editor with this template"
                    onClick={() => {
                      const editor = editorRef.current, model = editor?.getModel()
                      if(editor && model) { editor.pushUndoStop(); editor.executeEdits('template', [{ range: model.getFullModelRange(), text: t.code }]); editor.pushUndoStop(); editor.focus() } else patchSelected({ code: t.code })
                      setTemplatesOpen(false)
                    }}
                  >
                    Replace
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </ModalWindow>
  )
}
