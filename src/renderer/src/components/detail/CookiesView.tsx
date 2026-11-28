// Cookies tab: request Cookie header + response Set-Cookie headers parsed
// into a readable name/value/attributes table.
import type { HeaderEntry } from '@shared/protocol'
import './CookiesView.css'

interface CookieRow {
  name: string
  value: string
  attributes: string
}

function parseCookieHeader(value: string): CookieRow[] {
  return value
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((pair) => {
      const eq = pair.indexOf('=')
      if (eq < 0) return { name: pair, value: '', attributes: '' }
      return { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), attributes: '' }
    })
}

function parseSetCookie(value: string): CookieRow {
  const parts = value.split(';').map((p) => p.trim())
  const first = parts[0] ?? ''
  const eq = first.indexOf('=')
  const name = eq >= 0 ? first.slice(0, eq).trim() : first
  const cookieValue = eq >= 0 ? first.slice(eq + 1).trim() : ''
  const attrs = parts.slice(1).join('; ')
  return { name, value: cookieValue, attributes: attrs }
}

export function CookiesView({ headers, side }: { headers: HeaderEntry[]; side: 'request' | 'response' }): React.JSX.Element {
  let rows: CookieRow[] = []
  if (side === 'request') {
    const cookieHeader = headers.filter((h) => h.name.toLowerCase() === 'cookie')
    for (const h of cookieHeader) rows = rows.concat(parseCookieHeader(h.value))
  } else {
    for (const h of headers.filter((x) => x.name.toLowerCase() === 'set-cookie')) rows.push(parseSetCookie(h.value))
  }

  if (rows.length === 0) {
    return <div className="cookies-empty">No cookies {side === 'request' ? 'sent' : 'received'}</div>
  }

  return (
    <div className="cookies-view">
      <div className="cv-toolbar">
        <span className="cv-count">{rows.length} cookies</span>
        <button
          className="cv-copy"
          title="Copy cookies"
          onClick={() => void navigator.clipboard.writeText(rows.map((r) => `${r.name}=${r.value}`).join('; '))}
        >
          Copy
        </button>
      </div>
      <div className="cv-cols">
        <div className="cv-col cv-name">Name</div>
        <div className="cv-col">Value</div>
        {side === 'response' && <div className="cv-col">Attributes</div>}
      </div>
      <div className="cv-rows">
        {rows.map((r, i) => (
          <div className="cv-row" key={i}>
            <div className="cv-name" title={r.name}>
              {r.name}
            </div>
            <div className="cv-value" title={r.value}>
              {r.value}
            </div>
            {side === 'response' && (
              <div className="cv-attrs" title={r.attributes}>
                {r.attributes}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
