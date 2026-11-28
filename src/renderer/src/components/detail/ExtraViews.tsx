// Form / Multipart / Auth / Set-Cookie tab views (Proxyman detail tabs).
import type { HeaderEntry } from '@shared/protocol'
import './ExtraViews.css'

/** base64 -> utf8 (best effort). */
function b64ToUtf8(b64: string): string {
  try {
    return decodeURIComponent(escape(atob(b64)))
  } catch {
    try {
      return atob(b64)
    } catch {
      return ''
    }
  }
}

function KVTable({ pairs, empty }: { pairs: { key: string; value: string }[]; empty: string }): React.JSX.Element {
  if (pairs.length === 0) return <div className="query-empty">{empty}</div>
  return (
    <div className="query-view">
      <div className="qv-cols">
        <div className="qv-col">Key</div>
        <div className="qv-col">Value</div>
      </div>
      {pairs.map((p, i) => (
        <div className="qv-row" key={i}>
          <div className="qv-key mono">{p.key}</div>
          <div className="qv-value mono">{p.value}</div>
        </div>
      ))}
    </div>
  )
}

/** application/x-www-form-urlencoded request body as a key/value table. */
export function FormView({ bodyBase64, contentType }: { bodyBase64?: string; contentType?: string }): React.JSX.Element {
  const text = bodyBase64 ? b64ToUtf8(bodyBase64) : ''
  const looksForm = (contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded')
  const pairs = looksForm
    ? text
        .split('&')
        .filter(Boolean)
        .map((pair) => {
          const eq = pair.indexOf('=')
          const k = eq >= 0 ? pair.slice(0, eq) : pair
          const v = eq >= 0 ? pair.slice(eq + 1) : ''
          return { key: safeDecode(k), value: safeDecode(v) }
        })
    : []
  return <KVTable pairs={pairs} empty="Not form-urlencoded or empty body" />
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

interface MultipartPart {
  name: string
  filename?: string
  contentType?: string
  preview: string
  truncated: boolean
}

/** multipart/form-data body parsed into a part list. */
export function MultipartView({ bodyBase64, contentType }: { bodyBase64?: string; contentType?: string }): React.JSX.Element {
  const text = bodyBase64 ? b64ToUtf8(bodyBase64) : ''
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '')
  if (!m || !text) {
    return <div className="query-empty">Not multipart or empty body</div>
  }
  const boundary = '--' + (m[1] ?? m[2]).trim()
  const parts: MultipartPart[] = []
  for (const raw of text.split(boundary)) {
    const seg = raw.replace(/^\r?\n/, '').replace(/\r?\n--?\s*$/, '')
    if (!seg || seg === '--') continue
    const split = seg.indexOf('\r\n\r\n') >= 0 ? seg.indexOf('\r\n\r\n') : seg.indexOf('\n\n')
    if (split < 0) continue
    const head = seg.slice(0, split)
    let body = seg.slice(split + (seg.includes('\r\n\r\n') ? 4 : 2))
    const name = /name="([^"]*)"/i.exec(head)?.[1] ?? ''
    const filename = /filename="([^"]*)"/i.exec(head)?.[1]
    const partCt = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim()
    const truncated = body.length > 2000
    if (truncated) body = body.slice(0, 2000)
    parts.push({ name, filename, contentType: partCt, preview: body, truncated })
  }
  if (parts.length === 0) return <div className="query-empty">No multipart parts parsed</div>
  return (
    <div className="multipart-view">
      {parts.map((p, i) => (
        <div className="mp-part" key={i}>
          <div className="mp-head">
            <span className="mp-name">{p.name}</span>
            {p.filename && <span className="mp-file">{p.filename}</span>}
            {p.contentType && <span className="mp-ct">{p.contentType}</span>}
          </div>
          <pre className="mp-body mono">
            {p.preview}
            {p.truncated ? '\n…' : ''}
          </pre>
        </div>
      ))}
    </div>
  )
}

/** Authorization / Proxy-Authorization decoded summary. */
export function AuthView({ headers }: { headers: HeaderEntry[] }): React.JSX.Element {
  const rows = headers.filter((h) => /authorization/i.test(h.name))
  if (rows.length === 0) return <div className="query-empty">No Authorization headers</div>
  return (
    <div className="auth-view">
      {rows.map((h, i) => {
        const sp = h.value.indexOf(' ')
        const scheme = sp > 0 ? h.value.slice(0, sp) : h.value
        const param = sp > 0 ? h.value.slice(sp + 1) : ''
        let decoded = ''
        if (scheme.toLowerCase() === 'basic') {
          const uv = b64ToUtf8(param)
          const c = uv.indexOf(':')
          decoded = c >= 0 ? `user: ${uv.slice(0, c)}    password: ${uv.slice(c + 1)}` : uv
        }
        return (
          <div className="auth-row" key={i}>
            <div className="auth-head">
              <span className="auth-name">{h.name}</span>
              <span className="auth-scheme">{scheme}</span>
            </div>
            {decoded && <div className="auth-decoded mono">{decoded}</div>}
            <div className="auth-param mono" title={param}>
              {param}
            </div>
          </div>
        )
      })}
    </div>
  )
}

interface CookieAttr {
  name: string
  value: string
  domain?: string
  path?: string
  expires?: string
  maxAge?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: string
}

/** Response Set-Cookie headers parsed into attribute rows. */
export function SetCookieView({ headers }: { headers: HeaderEntry[] }): React.JSX.Element {
  const cookies: CookieAttr[] = []
  for (const h of headers) {
    if (h.name.toLowerCase() !== 'set-cookie') continue
    const segs = h.value.split(';').map((s) => s.trim())
    const first = segs[0] ?? ''
    const eq = first.indexOf('=')
    const c: CookieAttr = {
      name: eq >= 0 ? first.slice(0, eq) : first,
      value: eq >= 0 ? first.slice(eq + 1) : ''
    }
    for (const s of segs.slice(1)) {
      const k = s.toLowerCase()
      if (k.startsWith('domain=')) c.domain = s.slice(7)
      else if (k.startsWith('path=')) c.path = s.slice(5)
      else if (k.startsWith('expires=')) c.expires = s.slice(8)
      else if (k.startsWith('max-age=')) c.maxAge = s.slice(8)
      else if (k === 'httponly') c.httpOnly = true
      else if (k === 'secure') c.secure = true
      else if (k.startsWith('samesite=')) c.sameSite = s.slice(9)
    }
    cookies.push(c)
  }
  if (cookies.length === 0) return <div className="query-empty">No Set-Cookie headers</div>
  return (
    <div className="setcookie-view">
      <div className="sc-cols">
        <div className="sc-col">Name</div>
        <div className="sc-col">Value</div>
        <div className="sc-col">Domain</div>
        <div className="sc-col">Path</div>
        <div className="sc-col">Expires</div>
        <div className="sc-col">Flags</div>
      </div>
      {cookies.map((c, i) => (
        <div className="sc-row" key={i}>
          <div className="sc-cell mono">{c.name}</div>
          <div className="sc-cell mono" title={c.value}>
            {c.value}
          </div>
          <div className="sc-cell">{c.domain ?? ''}</div>
          <div className="sc-cell">{c.path ?? ''}</div>
          <div className="sc-cell">{c.expires ?? (c.maxAge ? `Max-Age: ${c.maxAge}` : '')}</div>
          <div className="sc-cell">
            {[c.httpOnly ? 'HttpOnly' : '', c.secure ? 'Secure' : '', c.sameSite ? `SameSite=${c.sameSite}` : ''].filter(Boolean).join(', ')}
          </div>
        </div>
      ))}
    </div>
  )
}
