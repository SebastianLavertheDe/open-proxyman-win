// JSON syntax highlighter with Proxyman palette.
import { useMemo } from 'react'
import './JsonHighlight.css'

interface Token {
  text: string
  cls: 'key' | 'string' | 'number' | 'bool' | 'null' | 'plain' | 'url'
}

function tokenize(json: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const n = json.length
  while (i < n) {
    const ch = json[i]
    if (ch === '"') {
      // string
      let j = i + 1
      let escaped = false
      while (j < n) {
        const c = json[j]
        if (escaped) {
          escaped = false
        } else if (c === '\\') {
          escaped = true
        } else if (c === '"') {
          break
        }
        j++
      }
      const text = json.slice(i, j + 1)
      // is it a key? (followed by colon)
      let k = j + 1
      while (k < n && /\s/.test(json[k])) k++
      const isKey = json[k] === ':'
      const isUrl = /^"https?:\/\//.test(text)
      tokens.push({ text, cls: isKey ? 'key' : isUrl ? 'url' : 'string' })
      i = j + 1
    } else if (/[-0-9]/.test(ch)) {
      let j = i
      while (j < n && /[-0-9.eE+]/.test(json[j])) j++
      tokens.push({ text: json.slice(i, j), cls: 'number' })
      i = j
    } else if (json.startsWith('true', i) || json.startsWith('false', i)) {
      tokens.push({ text: json.startsWith('true', i) ? 'true' : 'false', cls: 'bool' })
      i += 4
    } else if (json.startsWith('null', i)) {
      tokens.push({ text: 'null', cls: 'null' })
      i += 4
    } else {
      let j = i
      while (j < n && json[j] !== '"' && !/[-0-9]/.test(json[j])) j++
      if (j === i) j = i + 1
      tokens.push({ text: json.slice(i, j), cls: 'plain' })
      i = j
    }
  }
  return tokens
}

function tryPretty(text: string): string {
  if (text.length > 128 * 1024) return text
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

export function JsonHighlight({ text }: { text: string }): React.JSX.Element {
  const pretty = useMemo(() => tryPretty(text), [text])
  const large = pretty.length > 128 * 1024
  const tokens = useMemo(() => large ? [] : tokenize(pretty), [pretty, large])
  if (large) return (
    <div className="json-large">
      <div className="json-large-notice">Large body — showing the first 128 KiB without syntax highlighting. Save the body to view all content.</div>
      <pre className="json-hl">{pretty.slice(0, 128 * 1024)}</pre>
    </div>
  )
  return (
    <div className="json-hl">
      {tokens.map((t, i) => (
        <span key={i} className={'jh-' + t.cls}>
          {t.text}
        </span>
      ))}
    </div>
  )
}
