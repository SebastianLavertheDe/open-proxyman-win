import { t as translate } from '../utils/i18n'
import { WebSocketCompose } from './WebSocketCompose'
import { MultipartEditor } from './MultipartEditor'
import { encodeMultipart, type MultipartPart } from '../../../shared/multipart'
import { base64ToText, base64ToBytes, utf8ToBase64, bytesToBase64 } from '../utils/bodyText'
// Compose: craft and execute a custom HTTP request through the engine.
// Accepts an optional `initial` request (Edit & Repeat prefill).
import { useMemo, useState, useRef, useEffect } from 'react'
import { api } from '../api'
import { toCurl, toHttpie, toPython, toFetch } from '../utils/codegen'
import { parseCurlAuto } from '../utils/curlParse'
import { parseRawRequest, serializeRawRequest } from '../utils/composeRaw'
import { JsonHighlight } from './detail/JsonHighlight'
import { ModalWindow } from './ModalWindow'
import { ContextMenu } from './ContextMenu'
import type { HeaderEntry, Transaction } from '@shared/protocol'
import type { ComposeInitial } from '../App'
import './ComposeWindow.css'
import './ContextMenu.css'

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']

const COPY_FORMATS: { key: string; label: string; title: string; generate: (t: Transaction) => string }[] = [
  { key: 'curl', label: translate("Copy as cURL"), title: translate("Copy this request as a cURL command"), generate: toCurl },
  { key: 'httpie', label: translate("Copy as HTTPie"), title: translate("Copy this request as an HTTPie command"), generate: toHttpie },
  { key: 'python', label: translate("Copy as Python"), title: translate("Copy this request as Python (requests) code"), generate: toPython },
  { key: 'fetch', label: translate("Copy as Fetch"), title: translate("Copy this request as JavaScript fetch code"), generate: toFetch }
]

/** Split the compose URL into RequestSummary parts (tolerates half-typed URLs). */
function parseUrlParts(url: string): { scheme: 'http' | 'https'; host: string; port?: number; path: string } {
  try {
    const u = new URL(url)
    return {
      scheme: u.protocol === 'http:' ? 'http' : 'https',
      host: u.hostname,
      port: u.port ? parseInt(u.port, 10) : undefined,
      path: `${u.pathname}${u.search}`
    }
  } catch {
    const m = /^https?:\/\/(.*)$/i.exec(url)
    const rest = m ? m[1] : url
    const slash = rest.indexOf('/')
    return {
      scheme: /^http:\/\//i.test(url) ? 'http' : 'https',
      host: slash >= 0 ? rest.slice(0, slash) : rest,
      path: slash >= 0 ? rest.slice(slash) : '/'
    }
  }
}

function ComposeFrame({ inline, onClose, children }: { inline?: boolean; onClose(): void; children: React.ReactNode }): React.JSX.Element {
  return inline ? <>{children}</> : <ModalWindow title={translate("Compose")} width={980} onClose={onClose}>{children}</ModalWindow>
}

export function ComposeWindow({ onClose, initial, defaultTimeoutSeconds = 30, settings, inline = false, active = true }: { inline?: boolean; active?: boolean; onClose(): void; initial?: ComposeInitial | null; defaultTimeoutSeconds?: number; settings?: import('@shared/protocol').AppSettings }): React.JSX.Element {
  const composeId = useRef<string | null>(null)
  const [wsOpen, setWsOpen] = useState(false)
  const [requestTab, setRequestTab] = useState('Header')
  const [rawDraft, setRawDraft] = useState('')
  const urlRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!active) return
    const focusUrl = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        urlRef.current?.focus()
      }
    }
    urlRef.current?.focus()
    window.addEventListener('keydown', focusUrl)
    return () => window.removeEventListener('keydown', focusUrl)
  }, [active])
  const [bodyMode, setBodyMode] = useState('raw')
  const [parts, setParts] = useState<MultipartPart[]>([])
  const multipartBoundary = useRef('OpenProxyman-' + crypto.randomUUID())
  const [followRedirects, setFollowRedirects] = useState(true)
  const [responseTab, setResponseTab] = useState('Body')
  const [longUrl, setLongUrl] = useState(false)
  useEffect(() => () => { if (composeId.current) void api.engineComposeCancel(composeId.current) }, [])
  const [method, setMethod] = useState(initial?.method ?? 'GET')
  const [url, setUrl] = useState(initial?.url ?? '')
  const [headers, setHeaders] = useState<HeaderEntry[]>(initial?.headers ?? [])
  const [body, setBody] = useState(initial?.body ?? '')
  const originalBody = useRef({text:initial?.body ?? '',base64:initial?.bodyBase64})
  const [result, setResult] = useState<Transaction | null>(null)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [timeoutSec, setTimeoutSec] = useState(String(defaultTimeoutSeconds))
  const [curlOpen, setCurlOpen] = useState(false)
  const [curlText, setCurlText] = useState('')
  const [templateMenu, setTemplateMenu] = useState<{ x: number; y: number } | null>(null)
  const [historyMenu, setHistoryMenu] = useState<{ x: number; y: number } | null>(null)
  const [historyItemMenu, setHistoryItemMenu] = useState<{ x: number; y: number; index: number } | null>(null)
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null)
  // sent-request history (Proxyman Compose History): newest first
  const [history, setHistory] = useState<{ method: string; url: string; headers: HeaderEntry[]; body: string; bodyBase64?: string; bodyMode?: string; parts?: MultipartPart[] }[]>([])

  const effectiveHeaders = bodyMode === 'multipart' ? [...headers.filter(h => h.name.trim() && h.name.toLowerCase() !== 'content-type'), { name: 'Content-Type', value: 'multipart/form-data; boundary=' + multipartBoundary.current }] : headers.filter((h) => h.name.trim().length > 0)

  const patchHeader = (i: number, key: 'name' | 'value', v: string): void => {
    setHeaders(i === headers.length ? [...headers, {name:'',value:'',[key]:v}] : headers.map((h, idx) => (idx === i ? { ...h, [key]: v } : h)))
  }

  const execute = async (): Promise<void> => {
    if (busyRef.current) return
    const raw = requestTab === 'Raw' ? parseRawRequest(rawDraft) : null
    if (requestTab === 'Raw' && !raw) { setError('Invalid HTTP request'); return }
    const trimmedUrl = (raw?.url ?? url).trim()
    const requestMethod = raw?.method ?? method
    const requestHeaders = raw?.headers ?? effectiveHeaders
    const requestBody = raw?.body ?? body
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setError('Invalid URL')
      return
    }
    try { new URL(trimmedUrl) } catch { setError('Invalid URL'); return }
    setError('')
    busyRef.current = true
    setBusy(true)
    composeId.current = crypto.randomUUID()
    try {
      // base64 keeps arbitrary bytes intact (Edit & Repeat of binary bodies)
      const bodyB64 = !raw && bodyMode === 'multipart' ? bytesToBase64(encodeMultipart(parts, multipartBoundary.current)) : !raw && originalBody.current.base64 !== undefined && requestBody === originalBody.current.text ? originalBody.current.base64 : requestBody.length > 0 ? utf8ToBase64(requestBody) : undefined
      const timeoutMs = parseInt(timeoutSec, 10)
      const t = await api.engineCompose({
        composeId: composeId.current, followRedirects,
        method: requestMethod,
        url: trimmedUrl,
        headers: requestHeaders,
        bodyBase64: bodyB64,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs * 1000 : 0
      })
      setResult(t)
      if (t.error) setError(t.error)
      setHistory((prev) => [{ method: requestMethod, url: trimmedUrl, headers: requestHeaders, body: requestBody, bodyBase64: bodyB64, bodyMode: raw ? 'raw' : bodyMode, parts }, ...prev.filter((h) => !(h.url === trimmedUrl && h.method === requestMethod)).slice(0, 19)])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      composeId.current = null
      busyRef.current = false
      setBusy(false)
    }
  }

  const applyHistory = (h: { method: string; url: string; headers: HeaderEntry[]; body: string; bodyBase64?: string; bodyMode?: string; parts?: MultipartPart[] }): void => {
    setMethod(h.method)
    setUrl(h.url)
    setHeaders(h.headers)
    setBody(h.body)
    originalBody.current = {text:h.body,base64:h.bodyBase64}
    setBodyMode(h.bodyMode ?? 'raw'); setParts(h.parts ?? [])
    setResult(null)
    setError('')
  }

  const draftTransaction = (): Transaction => {
    const urlParts = parseUrlParts(url.trim())
    const bodyBytes = bodyMode === 'multipart' ? encodeMultipart(parts, multipartBoundary.current) : originalBody.current.base64 !== undefined && body === originalBody.current.text ? base64ToBytes(originalBody.current.base64) : body.length > 0 ? new TextEncoder().encode(body) : undefined
    return {
      id: 'compose',
      seq: 0,
      state: 'request',
      startedAt: Date.now(),
      request: {
        method,
        path: urlParts.path,
        scheme: urlParts.scheme,
        host: urlParts.host,
        port: urlParts.port,
        httpVersion: 'http/1.1',
        headers: effectiveHeaders,
        body: bodyBytes ? bytesToBase64(bodyBytes) : undefined,
        bodySize: bodyBytes ? bodyBytes.length : 0
      }
    }
  }

  const copyAs = async (key: string): Promise<void> => {
    const fmt = COPY_FORMATS.find((f) => f.key === key)
    if (!fmt) return
    await navigator.clipboard.writeText(key === 'curl' ? toCurl(draftTransaction(), settings) : fmt.generate(draftTransaction()))
    setCopied(key)
    window.setTimeout(() => setCopied(null), 1500)
  }

  const status = result?.response?.status ?? 0
  const statusClass = status >= 500 ? 's5' : status >= 400 ? 's4' : status >= 300 ? 's3' : status >= 200 ? 's2' : 's0'
  const resultBody = useMemo(
    () => (result?.response?.body ? base64ToText(result.response.body) : ''),
    [result]
  )
  const resultIsJson = /json/i.test(result?.contentType ?? '')

  /** Paste-a-whole-cURL into the URL box (or Import dialog) fills the form. */
  const importCurlText = (text: string): boolean => {
    if (!/^\s*curl(\.exe)?\s/i.test(text.trim())) return false
    try {
      setBodyMode('raw')
      const r = parseCurlAuto(text)
      setMethod(r.method)
      setUrl(r.url)
      setHeaders(r.headers)
      setBody(r.body ?? '')
      originalBody.current = {text:r.body ?? '',base64:undefined}
      return true
    } catch (err) {
      setError((err as Error).message)
      return false
    }
  }

  const applyTemplate = (tpl: 'empty' | 'getQuery' | 'postJson' | 'postForm' | 'postMultipart'): void => {
    setBodyMode(tpl === 'postMultipart' ? 'multipart' : 'raw')
    switch (tpl) {
      case 'empty':
        setMethod('GET')
        setUrl('https://')
        setHeaders([])
        setBody('')
        break
      case 'getQuery':
        setMethod('GET')
        setUrl('https://api.example.com/v1/users?page=1&limit=20')
        setHeaders([])
        setBody('')
        break
      case 'postJson':
        setMethod('POST')
        setUrl('https://api.example.com/v1/users')
        setHeaders([{ name: 'Content-Type', value: 'application/json' }])
        setBody(JSON.stringify({ name: 'alice' }, null, 2))
        break
      case 'postMultipart':
        setBodyMode('multipart'); setParts([{ id: crypto.randomUUID(), name: 'name', value: 'alice' }])
        setMethod('POST'); setUrl('https://api.example.com/v1/upload')
        setHeaders([{ name: 'Content-Type', value: 'multipart/form-data; boundary=OpenProxymanBoundary' }])
        setBody('--OpenProxymanBoundary\r\nContent-Disposition: form-data; name="name"\r\n\r\nalice\r\n--OpenProxymanBoundary\r\nContent-Disposition: form-data; name="file"; filename="example.txt"\r\nContent-Type: text/plain\r\n\r\nHello\r\n--OpenProxymanBoundary--\r\n')
        break
      case 'postForm':
        setMethod('POST')
        setUrl('https://api.example.com/v1/users')
        setHeaders([{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }])
        setBody('name=alice&role=admin')
        break
    }
  }

  return (
    <ComposeFrame inline={inline} onClose={onClose}>
      <div className="compose-root" onKeyDownCapture={e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopPropagation(); urlRef.current?.focus() } if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void execute() } }}>
        <div className="compose-request-row">
          <select className="compose-method" value={method} onChange={(e) => setMethod(e.target.value)}>
            {METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <input
            ref={urlRef} aria-label={translate("Request URL")} className="compose-url mono"
            value={url}
            spellCheck={false}
            placeholder={translate("Enter URL (Focus: Ctrl + K | Paste cURL Here | Send: Ctrl + Enter)")}
            onChange={(e) => setUrl(e.target.value)}
            onPaste={(e) => {
              const text = e.clipboardData.getData('text') ?? ''
              if (/^\s*curl(\.exe)?\s/i.test(text)) {
                e.preventDefault()
                if (importCurlText(text)) setError('')
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void execute()
            }}
          />
          <button className="compose-btn" title={translate("Edit long URL")} onClick={() => setLongUrl(true)}>…</button>
          {busy && <button className="compose-btn" onClick={() => { if (composeId.current) void api.engineComposeCancel(composeId.current) }}>{translate("Stop")}</button>}
          <button className="compose-btn primary" disabled={busy} onClick={() => void execute()}>
            {busy ? translate("Sending…") : translate("Send (Ctrl ⏎)")}
          </button>
        </div>
        {error && <div className="compose-error">{error}</div>}
        <div className="compose-panels">
          <div className="compose-left">
            <div className="compose-tabs" role="tablist" aria-label="Request editor"><strong>{translate('Request')}</strong>{['Header', 'Query', 'Body', 'Raw'].map(tab => <button type="button" role="tab" aria-selected={requestTab === tab} key={tab} onClick={() => { setRequestTab(tab); if (tab === 'Raw') setRawDraft(serializeRawRequest({method, url, headers, body})) }}>{translate(tab)}</button>)}</div>
            {requestTab === 'Query' && <div className="compose-query">{(() => { let params: [string, string][] = []; try { params = [...new URL(url).searchParams.entries()] } catch { /* URL can be incomplete while editing. */ }
              const change = (index: number, field: 0 | 1, value: string): void => { try { const u = new URL(url); const next = params.map((entry, i) => i === index ? entry.map((v, j) => j === field ? value : v) as [string,string] : entry); if (index === params.length) next.push(field === 0 ? [value, ''] : ['', value]); u.search = new URLSearchParams(next).toString(); setUrl(u.toString()) } catch { setError('Enter a complete URL before editing query parameters.') } };
              return <><div className="compose-grid-head"><span>Key</span><span>Value</span></div>{[...params, ['', '']].map(([key, value], i) => <div key={i} className="compose-header-row"><input aria-label={`Query key ${i + 1}`} value={key} placeholder="New Key…" onChange={e => change(i, 0, e.target.value)} /><input aria-label={`Query value ${i + 1}`} value={value} placeholder="New Value…" onChange={e => change(i, 1, e.target.value)} /></div>)}</> })()}</div>}
            {requestTab === 'Raw' && <textarea className="compose-raw mono" aria-label="Raw request" value={rawDraft} onChange={e => setRawDraft(e.target.value)} onBlur={() => { const parsed = parseRawRequest(rawDraft); if (parsed) { setMethod(parsed.method); setUrl(parsed.url); setHeaders(parsed.headers); setBody(parsed.body); setError('') } else { setError('Invalid HTTP request: enter a method, absolute URL, headers and a blank line before the body.') } }} />}
            <div className="compose-request-editor" hidden={requestTab !== 'Header'}>
            <div className="compose-section-title">
              <span>{translate("Headers")}</span>
              <button className="compose-add-header" onClick={() => setHeaders([...headers, { name: '', value: '' }])}>
                {translate("+ Add")}</button>
            </div>
            <div className="compose-header-rows">
              <div className="compose-grid-head"><span>{translate('Name')}</span><span>{translate('Value')}</span></div>
              {[...headers, {name:'',value:''}].map((h, i) => (
                <div className="compose-header-row" key={i}>
                  <input aria-label={`Header name ${i + 1}`} value={h.name} placeholder={translate("New Key…")} spellCheck={false} onChange={(e) => patchHeader(i, 'name', e.target.value)} />
                  <input aria-label={`Header value ${i + 1}`} value={h.value} placeholder={translate("New Value…")} spellCheck={false} onChange={(e) => patchHeader(i, 'value', e.target.value)} />
                  <button className="compose-del" disabled={i === headers.length} title={translate("Remove header")} onClick={() => setHeaders(headers.filter((_, idx) => idx !== i))}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
            </div>
            <div className="compose-request-editor compose-body-editor" hidden={requestTab !== 'Body'}>
            <div className="compose-section-title">
<select aria-label={translate("Request body mode")} value={bodyMode} onChange={e => setBodyMode(e.target.value)}><option value="raw">{translate("Body")}</option><option value="multipart">{translate("Multipart")}</option></select>
              <span>{translate("Body")}{body.length > 0 ? ` (${body.length} chars)` : ''}</span>
            </div>
            {bodyMode === 'multipart' ? <MultipartEditor parts={parts} change={setParts} /> : <textarea
              className="compose-body mono"
              value={body}
              spellCheck={false}
              placeholder={translate("Request body (optional)")}
              onChange={(e) => setBody(e.target.value)}
            />}
            </div>
          </div>
          <div className="compose-right"><div className="compose-tabs"><strong>{translate("Response")}</strong></div>
            {result ? (
              <>
                <div className="compose-result-bar">
                  <span className={`compose-status ${statusClass}`}>
                    {status > 0 ? `${status} ${result.response?.statusMessage ?? ''}` : translate("No response")}
                  </span>
                  <span className="compose-meta">
                    {result.response
                      ? `${result.response.headers.length} headers · ${result.response.bodySize} B`
                      : result.error ?? ''}
                  </span>
                </div>
                <div className="compose-result-bar">{['Body', 'Form', 'Header', 'Raw', 'Other'].map(tab => <button key={tab} className={'compose-btn' + (responseTab === tab ? ' primary' : '')} onClick={() => setResponseTab(tab)}>{translate(tab)}</button>)}</div>
                {responseTab === 'Raw' && <pre className="compose-res-pre">{`HTTP/${result.response?.httpVersion ?? '1.1'} ${status} ${result.response?.statusMessage ?? ''}\n${result.response?.headers.map(h => h.name + ': ' + h.value).join('\n') ?? ''}\n\n${resultBody}`}</pre>}
                {responseTab === 'Form' && <div>{[...new URLSearchParams(resultBody).entries()].map(([key, value], i) => <div className="compose-res-header" key={i}><strong>{key}</strong>: {value}</div>)}</div>}
                {responseTab === 'Other' && <pre className="compose-res-pre">{JSON.stringify({ timing: result.timing, error: result.error, request: result.request }, null, 2)}</pre>}
                {responseTab === 'Header' && result.response && result.response.headers.length > 0 && (
                  <div className="compose-res-headers">
                    {result.response.headers.map((h, i) => (
                      <div className="compose-res-header" key={i}>
                        <span className="hn">{h.name}</span>: <span className="hv">{h.value}</span>
                      </div>
                    ))}
                  </div>
                )}
                {responseTab === 'Body' && <div className="compose-res-body">
                  {resultBody.length > 0 ? (
                    resultIsJson ? (
                      <JsonHighlight text={resultBody} />
                    ) : (
                      <pre className="compose-res-pre">{resultBody}</pre>
                    )
                  ) : (
                    <div className="compose-empty">{translate("Empty body")}</div>
                  )}
                </div>}
              </>
            ) : (
              <div className="compose-empty">{translate("No response yet — execute a request")}</div>
            )}
          </div>
        </div>
        <div className="compose-actions">          <button
            className="compose-btn"
            title={translate("Sent request history")}
            onClick={(e) => {
              const rect = (e.target as HTMLElement).getBoundingClientRect()
              setHistoryMenu({ x: rect.left, y: rect.bottom })
              setMoreMenu(null)
            }}
          >
            {translate("History ▾")}</button>
          <button
            className="compose-btn"
            onClick={(e) => {
              const rect = (e.target as HTMLElement).getBoundingClientRect()
              setTemplateMenu({ x: rect.left, y: rect.bottom })
              setMoreMenu(null)
            }}
          >
            {translate("Template ▾")}</button>
          <button
            className="compose-btn"
            title={translate("More options")}
            onClick={(e) => {
              const rect = (e.target as HTMLElement).getBoundingClientRect()
              setMoreMenu({ x: rect.left, y: rect.bottom })
              setTemplateMenu(null)
              setHistoryMenu(null)
            }}
          >
            {translate("More ▾")}</button>
          {COPY_FORMATS.map((f) => (
            <button key={f.key} className="compose-btn" title={translate(f.title)} onClick={() => void copyAs(f.key)}>
              {copied === f.key ? translate("Copied!") : f.label}
            </button>
          ))}
<span className="compose-actions-spacer" />        <label className="rw-option"><input type="checkbox" checked={followRedirects} onChange={e => setFollowRedirects(e.target.checked)} />{translate("Follow Redirects")}</label>
          <input
            className="compose-timeout"
            value={timeoutSec}
            title={translate("Request timeout (seconds)")}
            onChange={(e) => setTimeoutSec(e.target.value.replace(/[^\d]/g, ''))}
          />
          <span className="compose-timeout-label">{translate("s")}</span>
</div>
      </div>
      {templateMenu && (
        <div
          className="repeat-modal-overlay"
          onMouseDown={(e) => {
            e.target === e.currentTarget && setTemplateMenu(null)
          }}
          style={{ background: 'none', pointerEvents: 'auto' }}
        >
          <div className="ctx-menu" style={{ left: templateMenu.x, top: templateMenu.y }}>
            {[
              { label: translate("Empty Request"), tpl: 'empty' as const },
              { label: translate("GET with Query"), tpl: 'getQuery' as const },
              { label: translate("POST with JSON"), tpl: 'postJson' as const },
              { label: translate("POST with Form"), tpl: 'postForm' as const },
              { label: translate("POST with Multipart Form"), tpl: 'postMultipart' as const },
              { label: translate("WebSocket"), websocket: true },
              { label: translate("Convert from cURL..."), curl: true }
            ].map((item) => (
              <div
                key={item.label}
                className="ctx-item"
                onClick={() => {
                  setTemplateMenu(null)
                  if ('websocket' in item && item.websocket) setWsOpen(true)
                  else if ('curl' in item && item.curl) setCurlOpen(true)
                  else if (item.tpl) applyTemplate(item.tpl)
                }}
              >
                {item.label}
              </div>
            ))}
          </div>
        </div>
      )}
      {historyMenu && (
        <div
          className="repeat-modal-overlay"
          onMouseDown={(e) => {
            e.target === e.currentTarget && setHistoryMenu(null)
          }}
          style={{ background: 'none', pointerEvents: 'auto' }}
        >
          <div className="ctx-menu" style={{ left: historyMenu.x, top: historyMenu.y, minWidth: 320 }}>
            {history.length === 0 && <div className="ctx-item disabled">{translate("No History - Please make a new request")}</div>}
            {history.map((h, i) => (
              <div
                key={i}
                className="ctx-item mono"
                title={h.url}
                onContextMenu={e => { e.preventDefault(); setHistoryItemMenu({ x: e.clientX, y: e.clientY, index: i }) }}
                onClick={() => {
                  setHistoryMenu(null)
                  applyHistory(h)
                }}
              >
                {h.method} {h.url.length > 52 ? h.url.slice(0, 52) + '…' : h.url}
              </div>
            ))}
          </div>
        </div>
      )}
      {historyItemMenu && <ContextMenu x={historyItemMenu.x} y={historyItemMenu.y} onClose={() => setHistoryItemMenu(null)} items={[
        { type: 'item', label: translate("Delete History Item"), onClick: () => setHistory(history.filter((_, index) => index !== historyItemMenu.index)) },
        { type: 'item', label: translate("Clear All History..."), onClick: () => { if (window.confirm(translate('Clear all Compose history?'))) setHistory([]) } }
      ]} />}
      {moreMenu && (
        <div
          className="repeat-modal-overlay"
          onMouseDown={(e) => {
            e.target === e.currentTarget && setMoreMenu(null)
          }}
          style={{ background: 'none', pointerEvents: 'auto' }}
        >
          <div className="ctx-menu" style={{ left: moreMenu.x, top: moreMenu.y }}>
            <div className="ctx-item" onClick={() => { setFollowRedirects(!followRedirects); setMoreMenu(null) }}>{followRedirects ? '✓ ' : ''}{translate("Automatically Follow Redirects")}</div>
            <div className="ctx-item" style={{ pointerEvents: 'none', color: 'var(--text-tertiary)' }}>
              {translate("Timeout")}</div>
            {[0, 15, 30, 60].map((sec) => (
              <div
                key={sec}
                className="ctx-item"
                onClick={() => {
                  setTimeoutSec(String(sec))
                  setMoreMenu(null)
                }}
              >
                {sec === 0 ? translate("No timeout") : `${sec}s`}
                {timeoutSec === String(sec) ? ' ✓' : ''}
              </div>
            ))}
            <div
              className="ctx-item"
              onClick={() => {
                if (window.confirm(translate('Clear all Compose history?'))) setHistory([])
                setMoreMenu(null)
              }}
            >
              {translate("Clear History")}</div>
          </div>
        </div>
      )}
      {longUrl && <div className="repeat-modal-overlay"><div className="repeat-modal"><div className="repeat-modal-title">{translate("Edit Long URL or Paste cURL here")}</div><textarea aria-label={translate("Long URL")} className="mono" rows={12} value={url} onChange={e => setUrl(e.target.value)} style={{ width: '100%' }} /><div className="repeat-modal-actions"><button className="rw-btn" onClick={() => { if (/^\s*curl(\.exe)?\s/i.test(url)) importCurlText(url); setLongUrl(false) }}>{translate("Done")}</button></div></div></div>}
      {wsOpen && <WebSocketCompose initialUrl={url} headers={effectiveHeaders} onClose={() => setWsOpen(false)} />}
      {curlOpen && (
        <div className="repeat-modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && setCurlOpen(false)}>
          <div className="repeat-modal">
            <div className="repeat-modal-title">{translate("Convert from cURL")}</div>
            <div className="tpl-subtitle">{translate("Paste a cURL command — Charles proxy format is detected automatically.")}</div>
            <textarea
              className="mono"
              rows={10}
              spellCheck={false}
              placeholder={translate("curl 'https://api.example.com/v1/users' \\\n  -X POST \\\n  -H 'Content-Type: application/json' \\\n  --data-raw '{\"name\":\"x\"}'")}
              value={curlText}
              onChange={(e) => setCurlText(e.target.value)}
              style={{ width: '100%', fontSize: 12, padding: 8, boxSizing: 'border-box' }}
            />
            <div className="repeat-modal-actions">
              <button className="rw-btn" onClick={() => setCurlOpen(false)}>
                {translate("Cancel")}</button>
              <button
                className="rw-btn primary"
                onClick={() => {
                  if (importCurlText(curlText)) {
                    setCurlOpen(false)
                    setCurlText('')
                    setError('')
                  }
                }}
              >
                {translate("Import")}</button>
            </div>
          </div>
        </div>
      )}
    </ComposeFrame>
  )
}
