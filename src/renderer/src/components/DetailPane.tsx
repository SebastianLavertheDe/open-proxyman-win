import { useEditorDefaults } from '../utils/editorPreferences'
// Detail pane: independent Request / Response tab strips (Proxyman layout).
// Request: Header/Query/Form/Multipart/Body/Cookies/Auth/Raw(+Timing)
// Response: Header/Body/Cookies/Set-Cookie/Other/Raw(+WS/gRPC/SSE)
import { useEffect, useMemo, useState } from 'react'
import { AddRegular, FilterRegular } from '@fluentui/react-icons'
import { ContextMenu } from './ContextMenu'
import { api, type Transaction } from '../api'
import type { UserCustomTabDef } from '@shared/protocol'
import { trafficStore } from '../store/traffic'
import { HeaderTable } from './detail/HeaderTable'
import { BodyView } from './detail/BodyView'
import { CodeGenerationView } from './detail/CodeGenerationView'
import { QueryView } from './detail/QueryView'
import { WsFramesView } from './detail/WsFramesView'
import { GrpcView } from './detail/GrpcView'
import { SseView } from './detail/SseView'
import { OverviewView } from './detail/OverviewView'
import { CookiesView } from './detail/CookiesView'
import { TimingView } from './detail/TimingView'
import { AuthView, FormView, MultipartView, SetCookieView } from './detail/ExtraViews'
import { useT } from '../utils/i18n'
import { responseDisplay, type ResponseDisplay } from '../utils/responseDisplay'
import './DetailPane.css'

type ReqTab = 'summary' | 'header' | 'query' | 'form' | 'multipart' | 'body' | 'cookies' | 'auth' | 'raw' | 'timing' | 'comment' | 'code'
type ResTab = 'header' | 'body' | 'cookies' | 'setcookie' | 'other' | 'raw' | 'ws' | 'grpc' | 'sse'

export function DetailPane({
  transaction,
  onClose,
  userTabs,
  contentLayout
}: {
  transaction: Transaction | null
  onClose?(): void
  /** user-defined previewer tabs (Tools -> Customize Previewer Tab) */
  userTabs?: UserCustomTabDef[]
  contentLayout?: 'horizontal' | 'vertical'
}): React.JSX.Element {
  const editorDefaults = useEditorDefaults()
  useEffect(() => { setReqTab(editorDefaults.bodyTab); setResTab(editorDefaults.bodyTab) }, [editorDefaults.bodyTab])
  const tt = useT()
  const [reqTab, setReqTab] = useState<ReqTab>('header')
  const [resTab, setResTab] = useState<ResTab>('header')
  const [clientDisplayName, setClientDisplayName] = useState<string>('')
  const [requestFilterOpen, setRequestFilterOpen] = useState(false)
  const [responseFilterOpen, setResponseFilterOpen] = useState(false)

  useEffect(() => {
    if (transaction?.client?.processName) {
      void api.clientsList().then((clients) => {
        const found = clients.find((c) => c.processName === transaction.client?.processName)
        setClientDisplayName(found?.displayName ?? transaction.client?.processName ?? '')
      })
    } else {
      setClientDisplayName('')
    }
  }, [transaction?.id])

  const urlParts = useMemo(() => {
    if (!transaction) return null
    const scheme = transaction.request.scheme === 'tunnel' ? 'https' : transaction.request.scheme
    const portPart =
      transaction.request.port && !((scheme === 'https' && transaction.request.port === 443) || (scheme === 'http' && transaction.request.port === 80))
        ? `:${transaction.request.port}`
        : ''
    const path = transaction.request.method === 'CONNECT' ? '' : transaction.request.path
    const full = `${scheme}://${transaction.request.host}${portPart}${path}`
    return { scheme, host: transaction.request.host + portPart, path, full }
  }, [transaction])

  if (!transaction || !urlParts) {
    return <div className="detail-empty"><strong>{tt('No Selection')}</strong><p>{tt('Select a request to inspect its request and response.')}</p><p>{tt('To pin domains: Right-Click on selected requests')}</p><p>{tt('To save requests: Right-Click on selected requests')} · {tt('Save (Ctrl+Shift+S)')}</p><p>{tt('Configure your app or device to use the proxy, then send a request.')}</p><button className="rw-btn" onClick={() => { trafficStore.setFilter({ text: '', domain: null, app: null, favoritesOnly: 'all', tab: 'all' }); window.dispatchEvent(new CustomEvent('reset-traffic-filters')) }}>{tt('Reset Filters')}</button></div>
  }

  const responseState = responseDisplay(transaction)
  const captureInfo = [transaction.request.bodyStorage, transaction.response?.bodyStorage].filter(Boolean)

  const clientName = clientDisplayName || transaction.client?.displayName || transaction.client?.processName

  const reqContentType = transaction.request.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? ''
  const resContentType =
    transaction.response?.headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? transaction.contentType ?? ''
  const isSse = resContentType.toLowerCase().includes('text/event-stream')
  const isGrpc =
    (transaction.grpcMessages !== undefined && transaction.grpcMessages.length > 0) ||
    reqContentType.toLowerCase().includes('application/grpc') ||
    resContentType.toLowerCase().includes('application/grpc')

  const isForm = reqContentType.toLowerCase().includes('application/x-www-form-urlencoded')
  const isMultipart = reqContentType.toLowerCase().includes('multipart/form-data')

  const reqTabs: ReqTab[] = ['header', 'query', 'body', 'auth']
  if (isForm) reqTabs.push('form')
  if (isMultipart) reqTabs.push('multipart')
  reqTabs.push('raw','code')
  const reqExtra: ReqTab[] = ['cookies', 'comment', 'summary']
  if (transaction.timing && transaction.timing.length > 0) reqExtra.push('timing')

  const resTabs: ResTab[] = ['header', 'body', 'raw']
  const resExtra: ResTab[] = ['cookies', 'setcookie', 'other']
  if (transaction.wsFrames && transaction.wsFrames.length > 0) resTabs.push('ws')
  if (isGrpc) resTabs.push('grpc')
  if (isSse) resTabs.push('sse')

  const schemeClass =
    urlParts.scheme === 'https' || urlParts.scheme === 'wss' ? 'url-scheme https' : 'url-scheme http'

  return (
    <div className="detail-root" data-content-layout={contentLayout ?? 'horizontal'}>
      {captureInfo.some(info => info?.previewTruncated || info?.error) && <div role="status" className="detail-capture-info" style={{padding:'6px 12px',fontSize:12,background:'var(--bg-secondary)'}}>{captureInfo.some(info=>info?.error) ? tt('Some body data could not be stored. See connection notes; full export will report the error.') : tt('Showing a limited body preview. Full captured bodies are available when saving or exporting.')}</div>}
      <div className="detail-urlbar">
        <span className={'detail-method method-' + transaction.request.method.toLowerCase()}>{transaction.request.method}</span>
        {transaction.response && <span className={'badge badge-' + statusClass(transaction.response.status)}>{transaction.response.status}</span>}
        <span
          className="detail-url linkish"
          onClick={() => void api.shellOpenExternal(urlParts.full).catch(() => undefined)}
          title={urlParts.full}
        >
          <span className={schemeClass}>{urlParts.scheme}://</span>
          <span className="url-host">{urlParts.host}</span>
          <span className="url-path">{urlParts.path}</span>
        </span>
        {clientName && <span className="detail-client">{clientName}</span>}
      </div>

      <div className={'detail-split ' + (contentLayout === 'vertical' ? 'detail-vertical' : 'detail-horizontal')}>
        {/* Request side */}
        <div className="detail-side">
          <DetailTabStrip<ReqTab> label={tt('Request')} tabs={reqTabs} extraTabs={reqExtra} active={reqTab} onSelect={setReqTab} filterOpen={requestFilterOpen} onToggleFilter={() => { setReqTab('header'); setRequestFilterOpen(open => !open) }} />
          <div className="detail-side-body">{renderRequest(reqTab, transaction, userTabs, requestFilterOpen)}</div>
        </div>

        {/* Response side */}
        <div className="detail-side">
          <DetailTabStrip<ResTab> label={tt('Response')} tabs={resTabs} extraTabs={resExtra} active={resTab} onSelect={setResTab} filterOpen={responseFilterOpen} onToggleFilter={() => { setResTab('header'); setResponseFilterOpen(open => !open) }} />
          <div className="detail-side-body">
            {resTab === 'body' && responseState !== 'response' ? (
              <ResponsePlaceholder state={responseState} error={transaction.error} />
            ) : (
              renderResponse(resTab, transaction, userTabs, responseFilterOpen)
            )}
          </div>
        </div>
      </div>
    </div>
  )
}


function DetailTabStrip<T extends string>({ label, tabs, extraTabs, active, onSelect, filterOpen, onToggleFilter }: {
  label: string
  tabs: T[]
  extraTabs: T[]
  active: T
  onSelect(tab: T): void
  filterOpen: boolean
  onToggleFilter(): void
}): React.JSX.Element {
  const tt = useT()
  const [menu, setMenu] = useState<{x: number; y: number} | null>(null)
  const visible = tabs.includes(active) ? tabs : [...tabs, active]
  return <div className="detail-side-bar">
    <strong className="detail-side-title">{label}</strong>
    <div className="side-tabs-group" role="tablist" aria-label={`${label} views`} onKeyDown={event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
      if (current < 0) return
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
      buttons[next]?.focus()
      buttons[next]?.click()
    }}>
      {visible.map(tab => <button key={tab} type="button" role="tab" aria-selected={active === tab} tabIndex={active === tab ? 0 : -1} className={'mini-tab' + (active === tab ? ' active' : '')} onClick={() => onSelect(tab)}>{tab === 'comment' ? tt('Comment') : tabLabel(tab, tt)}</button>)}
    </div>
    <button type="button" className="detail-more-views" aria-label={`More ${label.toLowerCase()} views`} aria-haspopup="menu" onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({x: rect.left, y: rect.bottom}) }}><AddRegular /></button>
    <button type="button" className="detail-filter-toggle" aria-label={`Filter ${label.toLowerCase()} headers`} aria-pressed={filterOpen} onClick={onToggleFilter}><FilterRegular /></button>
    {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
      ...extraTabs.map(tab => ({type:'item' as const, label:tab === 'comment' ? tt('Comment') : tabLabel(tab,tt), checked:tab === active, onClick:() => onSelect(tab)})),
      {type:'separator'},
      {type:'item', label:tt('Customize Previewer Tab...'), onClick:() => window.dispatchEvent(new CustomEvent('palette-command',{detail:'customizePreviewerTab'}))}
    ]} />}
  </div>
}

function statusClass(status: number): string {
  return status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : status >= 200 ? '2xx' : 'none'
}

/** Comment tab (spec §6 / G45): inline editor with the upstream placeholder;
 *  saves on blur via the existing engine:addComment IPC. */
function CommentView({ transactionId, comment }: { transactionId: string; comment?: string }): React.JSX.Element {
  const [value, setValue] = useState<string>(comment ?? '')
  useEffect(() => {
    setValue(comment ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transactionId])
  return (
    <div className="comment-view" style={{ padding: 8, height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
      <textarea
        className="comment-input"
        placeholder="Click to Add Comment..."
        value={value}
        spellCheck={false}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          if (value !== (comment ?? '')) void api.addComment(transactionId, value === '' ? undefined : value)
        }}
        style={{
          flex: 1,
          minHeight: 120,
          resize: 'vertical',
          border: '1px solid var(--line)',
          borderRadius: 6,
          background: 'var(--bg-group)',
          color: 'var(--text)',
          padding: 8,
          font: 'inherit',
          outline: 'none'
        }}
      />
    </div>
  )
}

const TAB_I18N: Record<string, string> = {
  header: 'detail.header',
  query: 'detail.query',
  form: 'detail.form',
  multipart: 'detail.multipart',
  auth: 'detail.auth',
  cookies: 'detail.cookies',
  setcookie: 'detail.setcookie',
  other: 'detail.other',
  body: 'detail.body',
  raw: 'detail.raw',
  timing: 'detail.timing',
  ws: 'detail.ws',
  grpc: 'detail.grpc',
  sse: 'detail.sse'
}

function tabLabel(tabId: string, tt: (key: string) => string): string {
  if (tabId === 'code') return tt('Code')
  if (tabId === 'summary') return tt('Summary')
  const key = TAB_I18N[tabId]
  return key ? tt(key) : tabId
}

function renderRequest(tab: ReqTab, transaction: Transaction, userTabs?: UserCustomTabDef[], filterOpen = false): React.ReactNode {
  const headers = transaction.request.headers
  const body = transaction.request.body
  const contentType = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value

  switch (tab) {
    case 'code': return <CodeGenerationView transaction={transaction} />
    case 'summary': return <OverviewView transaction={transaction} />
    case 'query':
      return <QueryView url={transaction.request.scheme + '://' + transaction.request.host + transaction.request.path} />
    case 'form':
      return <FormView bodyBase64={body} contentType={contentType} />
    case 'multipart':
      return <MultipartView bodyBase64={body} contentType={contentType} />
    case 'auth':
      return <AuthView headers={headers} />
    case 'cookies':
      return <CookiesView headers={headers} side="request" />
    case 'body':
      return (
        <BodyView
          body={body}
          contentType={contentType}
          headers={headers}
          side="request"
          userTabs={userTabs?.filter((t) => t.location === 'request')}
          customTabs={transaction.customTabData?.request}
        />
      )
    case 'timing':
      return <TimingView timing={transaction.timing} totalDuration={transaction.duration} />
    case 'comment':
      return <CommentView transactionId={transaction.id} comment={transaction.comment} />
    case 'raw': {
      const lines = headers.map((h) => `${h.name}: ${h.value}`).join('\n')
      const rawText = `${transaction.request.method} ${transaction.request.path} HTTP/${transaction.request.httpVersion}\n${lines}`
      return (
        <div className="raw-wrap">
          <div className="raw-toolbar">
            <button className="raw-copy" title="Copy raw message" onClick={() => void navigator.clipboard.writeText(rawText)}>
              Copy
            </button>
          </div>
          <pre className="raw-view mono">{rawText}</pre>
        </div>
      )
    }
    default:
      return <HeaderTable headers={headers} toolbarOpen={filterOpen} />
  }
}

function renderResponse(tab: ResTab, transaction: Transaction, userTabs?: UserCustomTabDef[], filterOpen = false): React.ReactNode {
  const headers = transaction.response?.headers ?? []
  const body = transaction.response?.body
  const contentType = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? transaction.contentType
  const status = transaction.response?.status

  switch (tab) {
    case 'header':
      return <HeaderTable headers={headers} status={status} toolbarOpen={filterOpen} />
    case 'cookies':
      return <CookiesView headers={headers} side="response" />
    case 'setcookie':
      return <SetCookieView headers={headers} />
    case 'other':
      return <OverviewView transaction={transaction} />
    case 'body':
      return (
        <BodyView
          body={body}
          contentType={contentType}
          headers={headers}
          side="response"
          userTabs={userTabs?.filter((t) => t.location === 'response')}
          customTabs={transaction.customTabData?.response}
        />
      )
    case 'ws':
      return <WsFramesView frames={transaction.wsFrames ?? []} />
    case 'grpc':
      return <GrpcView body={body} messages={transaction.grpcMessages ?? []} direction="receive" />
    case 'sse':
      return <SseView body={body} streaming={transaction.response?.incomplete} />
    case 'raw': {
      const lines = headers.map((h) => `${h.name}: ${h.value}`).join('\n')
      const rawText = `HTTP/${transaction.response?.httpVersion ?? '1.1'} ${status ?? ''} ${transaction.response?.statusMessage ?? ''}\n${lines}`
      return (
        <div className="raw-wrap">
          <div className="raw-toolbar">
            <button className="raw-copy" title="Copy raw message" onClick={() => void navigator.clipboard.writeText(rawText)}>
              Copy
            </button>
          </div>
          <pre className="raw-view mono">{rawText}</pre>
        </div>
      )
    }
    default:
      return <HeaderTable headers={headers} status={status} toolbarOpen={filterOpen} />
  }
}

function ResponsePlaceholder({ state, error }: { state: Exclude<ResponseDisplay, 'response'>; error?: string }): React.JSX.Element {
  const t = useT()
  const content = {
    connection: {
      title: 'Connection tunnel',
      description: 'This CONNECT entry describes the connection and has no response body.',
      hint: 'HTTPS requests are decrypted automatically. Their response bodies appear in the separate GET/POST entries.'
    },
    waiting: { title: 'Waiting for response', description: 'Captured response content will appear automatically.', hint: '' },
    failed: { title: 'Request failed', description: error || 'No response was received.', hint: '' },
    unavailable: { title: 'Response unavailable', description: 'No response body was saved for this request.', hint: '' }
  }[state]
  return (
    <div className="response-placeholder" data-response-state={state} role="status">
      <div className="response-placeholder-icon" aria-hidden="true">{state === 'connection' ? '↔' : state === 'failed' ? '!' : '…'}</div>
      <div className="response-placeholder-title">{t(content.title)}</div>
      <div className="response-placeholder-description">{t(content.description)}</div>
      {content.hint && <div className="response-placeholder-description">{t(content.hint)}</div>}
    </div>
  )
}
