// Body view: Proxyman-style previewer tab group (JSON / Treeview / Hex /
// Preview / Images / GraphQL), with the Search / Filter / JSON Path / jq bar
// on the JSON tab (same modes as Proxyman's JSON tree filter) and a
// Sort-JSON-Keys toggle on the Treeview tab.
import { useEffect, useMemo, useState } from 'react'
import * as jsonpath from 'jsonpath'
import { api } from '../../api'
import type { HeaderEntry, UserCustomTabDef } from '@shared/protocol'
import { JsonHighlight } from './JsonHighlight'
import { useObjectUrl } from './useObjectUrl'
import { decodeMessagePack } from '../../utils/messagepack'
import './BodyView.css'

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

interface MultipartPart {
  headers: HeaderEntry[]
  name: string
  filename?: string
  contentType?: string
  bytes: Uint8Array
}

/** Parse a multipart/form-data body into parts (boundary from content-type).
 *  Parsing happens in latin1 string space which round-trips bytes exactly. */
function parseMultipart(bytes: Uint8Array, contentType: string): MultipartPart[] {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  if (!boundaryMatch) return []
  const boundary = `--${(boundaryMatch[1] ?? boundaryMatch[2]).trim()}`
  const latin1 = (b: Uint8Array): string => {
    let s = ''
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i])
    return s
  }
  const latin1ToBytes = (s: string): Uint8Array => {
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff
    return out
  }
  const text = latin1(bytes)
  const parts: MultipartPart[] = []
  const segments = text.split(boundary).slice(1, -1) // drop preamble + closing
  for (const seg of segments) {
    const split = seg.indexOf('\r\n\r\n')
    if (split < 0) continue
    const headText = seg.slice(0, split)
    let bodyText = seg.slice(split + 4)
    if (bodyText.endsWith('\r\n')) bodyText = bodyText.slice(0, -2)
    const headers: HeaderEntry[] = headText
      .split('\r\n')
      .filter((l) => l.trim().length > 0)
      .map((line) => {
        const idx = line.indexOf(':')
        return idx > 0 ? { name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() } : { name: line.trim(), value: '' }
      })
    const disposition = headers.find((h) => h.name.toLowerCase() === 'content-disposition')?.value ?? ''
    const nameMatch = /name="([^"]*)"/i.exec(disposition)
    const fileMatch = /filename="([^"]*)"/i.exec(disposition)
    parts.push({
      headers,
      name: nameMatch?.[1] ?? '',
      filename: fileMatch?.[1],
      contentType: headers.find((h) => h.name.toLowerCase() === 'content-type')?.value,
      bytes: latin1ToBytes(bodyText)
    })
  }
  return parts
}

type BodyTab = 'json' | 'tree' | 'hex' | 'preview' | 'image' | 'graphql' | 'msgpack'
const userTabKey = (id: string): string => 'user:' + id

export function BodyView({
  body,
  contentType,
  headers,
  userTabs,
  customTabs,
  side = 'response'
}: {
  body?: string
  contentType?: string
  headers: HeaderEntry[]
  /** user-defined previewer tabs for this panel (Tools → Customize Previewer Tab) */
  userTabs?: UserCustomTabDef[]
  /** script-written tab data for this transaction (name → text) */
  customTabs?: Record<string, string>
  side?: 'request' | 'response'
}): React.JSX.Element {
  const [textFilter, setTextFilter] = useState('')
  // JSON view filter bar modes (mirrors Proxyman's Search / Filter / JSON Path / jq bar)
  const [jsonMode, setJsonMode] = useState<'search' | 'filter' | 'jsonpath' | 'jq'>('search')
  const [jsonExpr, setJsonExpr] = useState('')
  const [sortKeys, setSortKeys] = useState(false)
  const [infoTab, setInfoTab] = useState<UserCustomTabDef | null>(null)
  const [fullJsonTools, setFullJsonTools] = useState(false)

  const bytes = useMemo(() => (body ? base64ToBytes(body) : new Uint8Array(0)), [body])
  const isImage = !!contentType && /^image\//i.test(contentType)
  const isSvg = !!contentType && /svg/i.test(contentType)
  const isVideo = !!contentType && /^video\//i.test(contentType)
  const isJson = !!contentType && /json/i.test(contentType) && !/graphql/i.test(contentType)
  const isGraphql = !!contentType && /graphql/i.test(contentType)
  const isHtml = !!contentType && /html/i.test(contentType)
  const isMultipart = !!contentType && /multipart\/form-data/i.test(contentType)
  const isMessagePack = !!contentType && /(?:msgpack|messagepack|x-msgpack)/i.test(contentType)
  const messagePack = useMemo(() => {
    if (!isMessagePack || !body) return null
    try { return { value: decodeMessagePack(bytes), error: '' } }
    catch (error) { return { value: null, error: String(error) } }
  }, [isMessagePack, bytes, body])
  const multipartParts = useMemo(() => (isMultipart && body ? parseMultipart(bytes, contentType) : []), [isMultipart, body, contentType, bytes])

  const text = useMemo(() => {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    } catch {
      return ''
    }
  }, [bytes])

  const size = bytes.length
  const largeJson = isJson && size > 128 * 1024 && !fullJsonTools
  const videoUrl = useObjectUrl(bytes, contentType, isVideo && !!body)

  // JSONPath evaluation (npm `jsonpath`, same engine Proxyman bundles)
  const jsonParsed = useMemo(() => {
    if (!isJson || isGraphql || largeJson) return null
    try {
      return JSON.parse(text) as unknown
    } catch {
      return null
    }
  }, [isJson, isGraphql, text, largeJson])
  const jpResult = useMemo(() => {
    if (!isJson || jsonMode !== 'jsonpath' || !jsonExpr.trim() || jsonParsed === null) return null
    try {
      return { values: jsonpath.query(jsonParsed, jsonExpr.trim()) as unknown[], error: null as string | null }
    } catch (err) {
      return { values: [], error: (err as Error).message }
    }
  }, [isJson, jsonMode, jsonExpr, jsonParsed])
  // jq evaluation runs in the background worker through IPC
  const [jqResult, setJqResult] = useState<{ ok: boolean; values?: unknown[]; error?: string } | null>(null)
  useEffect(() => {
    if (!isJson || jsonMode !== 'jq' || !jsonExpr.trim() || jsonParsed === null) {
      setJqResult(null)
      return
    }
    const timer = setTimeout(() => {
      void api
        .processJqFilter(jsonExpr, jsonParsed)
        .then(setJqResult)
        .catch(() => setJqResult({ ok: false, error: 'JQ processing failed' }))
    }, 300)
    return () => clearTimeout(timer)
  }, [isJson, jsonMode, jsonExpr, jsonParsed])

  // applicable previewer tabs (Proxyman Body tab group)
  const tabs: BodyTab[] = []
  if (isMessagePack) tabs.push('msgpack')
  if (isJson) { tabs.push('json'); if (!largeJson) tabs.push('tree') }
  tabs.push('preview', 'hex')
  if (isImage || isSvg) tabs.unshift('image')
  if (isGraphql || /graphql/i.test(text.slice(0, 200))) tabs.push('graphql')
  const [tab, setTab] = useState<string>(tabs[0] ?? 'preview')
  // keep the selection valid when content type changes across selections
  useEffect(() => {
    const isUser = tab.startsWith('user:') && (userTabs ?? []).some((t) => userTabKey(t.id) === tab)
    if (!tabs.includes(tab as BodyTab) && !isUser) setTab(tabs[0] ?? 'preview')
  }, [tabs.join('|'), tab]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!body || size === 0) {
    return <div className="body-empty">Empty Body</div>
  }

  const filteredText = textFilter ? text.split('\n').filter((line) => line.toLowerCase().includes(textFilter.toLowerCase())).join('\n') : text
  // Filter mode: keep only lines whose KEY or VALUE matches (Proxyman
  // "Filter JSON keys/values"), dropping bare structural lines
  const keyOrValueLines =
    jsonMode === 'filter' && jsonExpr.trim() && isJson
      ? text.split('\n').filter((line) => {
          const m = /^\s*"((?:[^"\\]|\\.)*)"\s*:/.exec(line)
          const term = jsonExpr.trim().toLowerCase()
          if (m) {
            if (m[1].toLowerCase().includes(term)) return true
            return line.slice(m[0].length).toLowerCase().includes(term)
          }
          return false
        })
      : null
  const filterText = keyOrValueLines ? keyOrValueLines.join('\n') : null
  const jpText =
    jpResult && !jpResult.error && jsonMode === 'jsonpath' && jsonExpr.trim()
      ? JSON.stringify(jpResult.values, null, 2)
      : null
  const jqText =
    jqResult && jqResult.ok && jsonMode === 'jq' && jsonExpr.trim() ? JSON.stringify(jqResult.values, null, 2) : null

  const TAB_LABEL: Record<BodyTab, string> = {
    json: 'JSON',
    tree: 'Treeview',
    hex: 'Hex',
    preview: isVideo ? 'Video' : 'Preview',
    image: 'Images',
    graphql: 'GraphQL',
    msgpack: 'MessagePack'
  }

  return (
    <div className="body-view">
      <div className="body-tabs">
        {tabs.map((t) => (
          <button key={t} className={'body-tab' + (tab === t ? ' active' : '')} onClick={() => setTab(t)}>
            {TAB_LABEL[t]}
          </button>
        ))}
        {(userTabs ?? []).map((ut) => (
          <span key={ut.id} className={'body-tab body-tab-user' + (tab === userTabKey(ut.id) ? ' active' : '')}>
            <button className="body-tab-user-name" onClick={() => setTab(userTabKey(ut.id))}>
              {ut.name}
            </button>
            <button
              className="body-tab-user-info"
              title="Javascript Scripting"
              onClick={(e) => {
                e.stopPropagation()
                setTab(userTabKey(ut.id))
                setInfoTab(ut)
              }}
            >
              ⓘ
            </button>
          </span>
        ))}
        <span className="body-tabs-spacer" />
        {tab === 'tree' && (
          <label className="body-sortkeys">
            <input type="checkbox" checked={sortKeys} onChange={(e) => setSortKeys(e.target.checked)} />
            Sort JSON Keys
          </label>
        )}
        <span className="body-meta">
          {contentType ?? 'unknown'} · {formatSize(size)}
        </span>
        <button className="mode-btn" title="Copy body" onClick={() => void navigator.clipboard.writeText(text)}>
          Copy
        </button>
        <button
          className="mode-btn"
          title="Save body to file"
          onClick={() =>
            void api.saveData({
              defaultName: guessFileName(contentType),
              ...(isTextual(contentType) ? { text } : { base64: body })
            })
          }
        >
          Save…
        </button>
      </div>
      {tab.startsWith('user:') && (
        <UserTabView
          def={userTabs?.find((t) => userTabKey(t.id) === tab)}
          content={customTabs?.[(userTabs ?? []).find((t) => userTabKey(t.id) === tab)?.name ?? '']}
          side={side}
          infoTab={infoTab}
          clearInfoTab={() => setInfoTab(null)}
        />
      )}
      {tab === 'json' && largeJson && <button className="mode-btn" onClick={() => setFullJsonTools(true)}>Enable full JSON tools (may take longer)</button>}
      {tab === 'json' && !largeJson && (
        <div className="body-toolbar">
          <select className="body-jp-mode" value={jsonMode} onChange={(e) => setJsonMode(e.target.value as 'search' | 'filter' | 'jsonpath' | 'jq')}>
            <option value="search">Search</option>
            <option value="filter">Filter</option>
            <option value="jsonpath">JSON Path</option>
            <option value="jq">jq</option>
          </select>
          <input
            className="body-filter"
            placeholder={
              jsonMode === 'search'
                ? 'Search all Keys/Values'
                : jsonMode === 'filter'
                  ? 'Filter JSON keys/values'
                  : jsonMode === 'jsonpath'
                    ? 'e.g. $.users[0].name'
                    : 'e.g. .[42] | {name: .last_name}'
            }
            value={jsonExpr}
            onChange={(e) => setJsonExpr(e.target.value)}
          />
          {jsonMode === 'jsonpath' && jsonExpr.trim() && (
            <span className={'body-meta' + (jpResult?.error ? ' jp-error' : '')}>
              {jpResult?.error ? 'Invalid JSONPath' : `${jpResult?.values.length ?? 0} match${(jpResult?.values.length ?? 0) === 1 ? '' : 'es'}`}
            </span>
          )}
          {jsonMode === 'jq' && jsonExpr.trim() && jqResult && (
            <span className={'body-meta' + (!jqResult.ok ? ' jp-error' : '')}>
              {jqResult.ok ? `${jqResult.values?.length ?? 0} match${(jqResult?.values?.length ?? 0) === 1 ? '' : 'es'}` : jqResult.error}
            </span>
          )}
        </div>
      )}
      {tab === 'preview' && !isVideo && (
        <div className="body-toolbar">
          <input className="body-filter" placeholder="Filter lines" value={textFilter} onChange={(e) => setTextFilter(e.target.value)} />
        </div>
      )}
      <div className={'body-content' + (tab === 'json' ? ' json' : '')}>
        {tab === 'msgpack' ? (
          messagePack?.error ? <div className="jp-error-box" role="alert">Invalid MessagePack Data: {messagePack.error}</div> : <><pre className="body-pre mono">{JSON.stringify(messagePack?.value, null, 2)}</pre><TreeView data={messagePack?.value} sort={false} /></>
        ) : tab === 'image' ? (
          <ImageBody bytes={bytes} contentType={isSvg ? 'image/svg+xml' : contentType} />
        ) : tab === 'hex' ? (
          <HexView bytes={bytes} />
        ) : tab === 'tree' ? (
          jsonParsed !== null ? (
            <TreeView data={jsonParsed} sort={sortKeys} />
          ) : (
            <div className="jp-error-box">Invalid JSON Data</div>
          )
        ) : tab === 'graphql' ? (
          <GraphQLView text={text} />
        ) : tab === 'preview' && isVideo && videoUrl ? (
          <video controls src={videoUrl} className="body-video" />
        ) : isMultipart ? (
          multipartParts.length > 0 ? (
            <MultipartView parts={multipartParts} />
          ) : (
            <div className="jp-error-box">Invalid Form Data</div>
          )
        ) : tab === 'json' ? (
          largeJson ? <JsonHighlight text={text} /> : jpText !== null ? (
            <JsonHighlight text={jpText} />
          ) : jsonMode === 'jsonpath' && jsonExpr.trim() && jpResult?.error ? (
            <div className="jp-error-box">
              Invalid JSONPath expression — see the docs for syntax ($..field, $[?(@.price&lt;10)], …)
            </div>
          ) : jqText !== null ? (
            <JsonHighlight text={jqText} />
          ) : jsonMode === 'jq' && jsonExpr.trim() && jqResult && !jqResult.ok ? (
            <div className="jp-error-box">jq: {jqResult.error}</div>
          ) : filterText !== null ? (
            filterText.length > 0 ? <JsonHighlight text={filterText} /> : <div className="jp-error-box">No keys/values match the filter</div>
          ) : jsonParsed === null ? (
            <div className="jp-error-box">Invalid JSON Data</div>
          ) : (
            <JsonHighlight text={filteredText} />
          )
        ) : (
          <pre className={'body-pre mono' + (isHtml ? ' html' : '')}>{filteredText}</pre>
        )}
      </div>
    </div>
  )
}

/** Image previewer with the upstream "Invalid Image Data" failure state. */
function ImageBody({ bytes, contentType, inline = false, alt = 'body' }: { bytes: Uint8Array; contentType?: string; inline?: boolean; alt?: string }): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  const src = useObjectUrl(bytes, contentType)
  useEffect(() => setFailed(false), [bytes])
  if (failed) {
    return <div className="body-empty">Invalid Image Data</div>
  }
  if (inline) return <img src={src ?? undefined} alt={alt} className="mp-image" onError={() => setFailed(true)} />
  return (
    <div className="body-image">
      <img src={src ?? undefined} alt="body" onError={() => setFailed(true)} />
    </div>
  )
}

/** Collapsible JSON tree with optional key sorting (Proxyman "Treeview"). */
export function TreeView({ data, sort }: { data: unknown; sort: boolean }): React.JSX.Element {
  return (
    <div className="tree-view mono">
      <TreeNode label="" value={data} depth={0} sort={sort} root />
    </div>
  )
}

function TreeNode({ label, value, depth, sort, root }: { label: string; value: unknown; depth: number; sort: boolean; root?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(depth < 2)
  const isObj = value !== null && typeof value === 'object'
  const entries = isObj
    ? Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (sort ? a.localeCompare(b) : 0))
    : []
  const typeColor =
    value === null || value === undefined
      ? 't-null'
      : typeof value === 'string'
        ? 't-str'
        : typeof value === 'number'
          ? 't-num'
          : typeof value === 'boolean'
            ? 't-bool'
            : 't-key'
  const preview = isObj
    ? Array.isArray(value)
      ? `[] ${entries.length} items`
      : `{} ${entries.length} keys`
    : typeof value === 'string'
      ? `"${value}"`
      : String(value)
  return (
    <div className="tree-node" style={{ paddingLeft: root ? 0 : depth > 0 ? 14 : 0 }}>
      <div className="tree-row" onClick={() => isObj && setOpen((v) => !v)}>
        <span className={'tree-caret' + (isObj ? (open ? ' open' : '') : ' leaf')} />
        {label !== '' && (
          <span className="tree-label">
            {label}
            {Array.isArray(value) && label !== '' ? '' : ''}
          </span>
        )}
        {isObj ? (
          <span className="tree-brace">{open ? (Array.isArray(value) ? '[' : '{') : Array.isArray(value) ? '[…]' : '{…}'}</span>
        ) : (
          <span className={'tree-value ' + typeColor}>{preview}</span>
        )}
      </div>
      {isObj && open && (
        <div className="tree-children">
          {entries.map(([k, v]) => (
            <TreeNode key={k} label={k} value={v} depth={depth + 1} sort={sort} />
          ))}
          <div className="tree-row">
            <span className="tree-caret leaf" />
            <span className="tree-brace">{Array.isArray(value) ? ']' : '}'}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/** GraphQL tab: pretty query + variables (Proxyman GraphQL preview). */
function GraphQLView({ text }: { text: string }): React.JSX.Element {
  let query = text
  let variables: unknown = null
  let valid = false
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { query?: string; variables?: unknown; operationName?: string }
      if (typeof parsed.query === 'string') {
        query = parsed.query
        variables = parsed.variables ?? null
        valid = true
      }
    } catch {
      /* keep raw */
    }
  }
  if (!valid) {
    return (
      <div className="graphql-view">
        <div className="cw-loading" style={{ padding: '18px 8px' }}>
          Invalid GraphQL Data!
        </div>
      </div>
    )
  }
  return (
    <div className="graphql-view">
      {variables !== null && (
        <>
          <div className="gv-subtitle">GraphQL Variables</div>
          <JsonHighlight text={JSON.stringify(variables, null, 2)} />
        </>
      )}
      <div className="gv-subtitle">GraphQL Query</div>
      <pre className="gv-query mono">{query}</pre>
    </div>
  )
}

function MultipartView({ parts }: { parts: MultipartPart[] }): React.JSX.Element {
  return (
    <div className="multipart-view">
      {parts.map((p, i) => {
        const isPartImage = !!p.contentType && /^image\//i.test(p.contentType)
        const partText = new TextDecoder('utf-8', { fatal: false }).decode(p.bytes)
        return (
          <div className="mp-part" key={i}>
            <div className="mp-head">
              <span className="mp-name">{p.name || `part ${i + 1}`}</span>
              {p.filename && <span className="mp-file">{p.filename}</span>}
              {p.contentType && <span className="mp-type">{p.contentType}</span>}
              <span className="mp-size">{formatSize(p.bytes.length)}</span>
            </div>
            {p.headers.filter((h) => h.name.toLowerCase() !== 'content-disposition').length > 0 && (
              <div className="mp-headers mono">
                {p.headers
                  .filter((h) => h.name.toLowerCase() !== 'content-disposition')
                  .map((h, j) => (
                    <div key={j}>
                      {h.name}: {h.value}
                    </div>
                  ))}
              </div>
            )}
            <div className="mp-body">
              {isPartImage ? (
                <ImageBody bytes={p.bytes} contentType={p.contentType} inline alt={p.filename ?? p.name} />
              ) : (
                <pre className="mp-pre mono">{partText}</pre>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function HexView({ bytes }: { bytes: Uint8Array }): React.JSX.Element {
  const lines: React.ReactNode[] = []
  const limit = Math.min(bytes.length, 16 * 1024)
  for (let off = 0; off < limit; off += 16) {
    const slice = bytes.subarray(off, Math.min(off + 16, bytes.length))
    const hex = [...slice].map((b) => b.toString(16).padStart(2, '0')).join(' ')
    const ascii = [...slice].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')
    lines.push(
      <div className="hex-line" key={off}>
        <span className="hex-offset">{off.toString(16).padStart(8, '0')}</span>
        <span className="hex-bytes">{hex}</span>
        <span className="hex-ascii">{ascii}</span>
      </div>
    )
  }
  return (
    <div className="hex-view mono">
      {lines}
      {bytes.length > limit && <div className="hex-truncated">… truncated ({bytes.length - limit} more bytes)</div>}
    </div>
  )
}

function isTextual(contentType?: string): boolean {
  return !!contentType && /(text|json|xml|javascript|urlencoded|graphql|html|svg)/i.test(contentType)
}

function guessFileName(contentType?: string): string {
  const extMap: Record<string, string> = {
    'application/json': 'json',
    'text/html': 'html',
    'text/plain': 'txt',
    'text/css': 'css',
    'application/xml': 'xml',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'video/mp4': 'mp4',
    'application/wasm': 'wasm'
  }
  const base = contentType?.split(';')[0].trim().toLowerCase()
  const ext = base ? (extMap[base] ?? 'bin') : 'bin'
  return `body.${ext}`
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** User custom previewer tab: script-written content, or the Scripting hint
 *  popover Proxyman shows until data is written (same snippet text). */
function UserTabView({
  def,
  content,
  side,
  infoTab,
  clearInfoTab
}: {
  def?: UserCustomTabDef
  content?: string
  side: 'request' | 'response'
  infoTab: UserCustomTabDef | null
  clearInfoTab(): void
}): React.JSX.Element {
  if (!def) {
    return (
      <div className="cw-loading" style={{ padding: '18px 8px' }}>
        This custom tab was removed. Re-add it in Tools → Customize Previewer Tab…
      </div>
    )
  }
  let shown = content ?? ''
  let pretty = shown
  if (def.beautify && shown.trim()) {
    try {
      pretty = JSON.stringify(JSON.parse(shown), null, 2)
    } catch {
      pretty = shown
    }
  }
  const snippet = `\n\n${side}.customPreviewerTabs["${def.name}"] = JSON.stringify(obj, null, 2);`
  return (
    <div className="usertab-view">
      {(content ?? '').length === 0 ? (
        <div className="usertab-hint">
          <div className="usertab-hint-title">Javascript Scripting:</div>
          <div className="usertab-hint-text">Use Scripting Tool to write your custom data to this tab.</div>
          <div className="usertab-snippet">
            <button className="mode-btn usertab-copy" onClick={() => void navigator.clipboard.writeText(snippet)}>
              Copy
            </button>
            <pre className="mono">{snippet}</pre>
          </div>
          <button className="usertab-learn" onClick={() => void api.shellOpenExternal('https://docs.proxyman.io/scripting/scripting-tools/custom-previewer-tab')}>
            Learn how to use?...
          </button>
        </div>
      ) : def.syntax === 'json' ? (
        <div className="body-scroll">
          <JsonHighlight text={pretty} />
        </div>
      ) : (
        <pre className="body-pre mono">{pretty}</pre>
      )}
      {infoTab?.id === def.id && (
        <div className="usertab-pop-overlay" onMouseDown={(e) => e.target === e.currentTarget && clearInfoTab()}>
          <div className="usertab-pop" role="dialog" aria-label="Custom tab">
            <div className="usertab-hint-title">Javascript Scripting:</div>
            <div className="usertab-hint-text">Use Scripting Tool to write your custom data to this tab.</div>
            <div className="usertab-snippet">
              <button className="mode-btn usertab-copy" onClick={() => void navigator.clipboard.writeText(snippet)}>
                Copy
              </button>
              <pre className="mono">{snippet}</pre>
            </div>
            <button className="usertab-learn" onClick={() => void api.shellOpenExternal('https://docs.proxyman.io/scripting/scripting-tools/custom-previewer-tab')}>
              Learn how to use?...
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
