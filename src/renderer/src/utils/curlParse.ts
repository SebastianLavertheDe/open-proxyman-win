import { utf8ToBase64 } from './bodyText'
// cURL command parsing for Compose → "Import from cURL...", including the
// Charles-proxy variant auto-detection (same contract as Proxyman):
// detectCharlesProxyCurlFormat(curl) = contains BOTH --data-binary and
// --compressed. convertCharlesProxyCurlToNormalCurl strips Charles' trailing
// URL reference comments, keeps the curl/curl.exe head, rebuilds
// `curl '<url>' \` and rewrites --data-binary → --data-raw before the normal
// parser runs.

export interface CurlRequest {
  method: string
  url: string
  headers: { name: string; value: string }[]
  body?: string
}

export function detectCharlesProxyCurlFormat(curl: string): boolean {
  return curl.includes('--data-binary') && curl.includes('--compressed')
}

/**
 * Normalize a Charles-style cURL into a plain cURL: drop comment lines
 * (Charles appends a trailing URL reference), accept curl/curl.exe heads,
 * rebuild `curl '<url>' \` and rewrite --data-binary → --data-raw.
 */
export function convertCharlesProxyCurlToNormalCurl(curl: string): string {
  const lines = curl
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l)) // comment lines incl. trailing URL reference
  // drop trailing empty lines
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  let body = lines.join('\n')
  body = body.replace(/^\s*curl(\.exe)?\s+/i, 'curl ')
  body = body.replace(/--data-binary/g, '--data-raw')
  // rebuild head: first token after curl is the URL when it isn't an option
  const m = /^curl\s+(?!-)(?:"|')?([^"'\s\\]+)/.exec(body)
  if (m) {
    const url = m[1]
    const rest = body.slice(m.index + m[0].length)
    body = `curl '${url}' \\${rest}`
  }
  return body
}

/** Split a shell-ish command line into tokens honoring quotes and line continuations
 * (bash `\`+newline and PowerShell backtick+newline, curl.exe style). */
function tokenizeShell(src: string): string[] {
  const joined = src.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ')
  const toks: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i]
    if (quote) {
      if (c === quote) {
        quote = null
      } else if (quote === '"' && c === '\\' && i + 1 < joined.length) {
        // basic double-quote escapes
        const n = joined[i + 1]
        if (n === '"' || n === '\\' || n === '$' || n === '`') {
          cur += n
          i++
        } else cur += c
      } else cur += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      started = true
      continue
    }
    if (c === '\\' && i + 1 < joined.length) {
      cur += joined[i + 1]
      i++
      continue
    }
    if (/\s/.test(c)) {
      if (started || cur !== '') toks.push(cur)
      cur = ''
      started = false
      continue
    }
    cur += c
    started = true
  }
  if (started || cur !== '') toks.push(cur)
  return toks
}

const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'])

/**
 * Parse a (normal) cURL command into a request. Throws Error with a
 * user-facing message when the input is not recognizable as cURL.
 */
export function parseCurl(curl: string): CurlRequest {
  const toks = tokenizeShell(curl.trim())
  if (toks.length === 0 || !/^curl(\.exe)?$/i.test(toks[0])) {
    throw new Error('Not a cURL command (expected it to start with curl)')
  }
  let method: string | undefined
  let url = ''
  const headers: { name: string; value: string }[] = []
  const bodies: string[] = []
  let urlEncoded = false
  let getAfterData = false
  let auth: string | undefined

  const isOption = (t: string): boolean => t.startsWith('-')

  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]
    const next = toks[i + 1]
    if (!isOption(t)) {
      if (!url) url = t
      continue
    }
    switch (t) {
      case '-X':
      case '--request':
        if (next) {
          method = next.toUpperCase()
          i++
        }
        break
      case '-H':
      case '--header': {
        if (next) {
          i++
          const idx = next.indexOf(':')
          if (idx > 0) headers.push({ name: next.slice(0, idx).trim(), value: next.slice(idx + 1).trim() })
        }
        break
      }
      case '-d':
      case '--data':
      case '--data-raw':
      case '--data-binary':
      case '--data-ascii':
        if (next) {
          i++
          bodies.push(next)
        }
        break
      case '--data-urlencode': {
        if (next) {
          i++
          urlEncoded = true
          bodies.push(next)
        }
        break
      }
      case '-F':
      case '--form': {
        if (next) {
          i++
          // multipart: approximate as a body with a multipart content type
          bodies.push(next)
          if (!headers.some((h) => h.name.toLowerCase() === 'content-type')) {
            headers.push({ name: 'Content-Type', value: 'multipart/form-data' })
          }
        }
        break
      }
      case '-u':
      case '--user':
        if (next) {
          i++
          auth = next
        }
        break
      case '--url':
        if (next) {
          i++
          if (!url) url = next
        }
        break
      case '-G':
      case '--get':
        getAfterData = true
        break
      case '-A':
      case '--user-agent':
        if (next) {
          i++
          headers.push({ name: 'User-Agent', value: next })
        }
        break
      case '-e':
      case '--referer':
        if (next) {
          i++
          headers.push({ name: 'Referer', value: next })
        }
        break
      case '-L':
      case '--location':
      case '-k':
      case '--insecure':
      case '-s':
      case '--silent':
      case '--compressed':
      case '-v':
      case '--verbose':
      case '-i':
      case '--include':
      case '-#':
      case '--progress-bar':
        // flags with no effect on the composed request
        break
      default:
        if (/^-\w$/.test(t) && next && !isOption(next)) {
          // unknown short option with a value — consume it
          i++
        }
        break
    }
  }

  if (!url) throw new Error('No URL found in the cURL command')

  let body: string | undefined
  if (bodies.length > 0) {
    if (urlEncoded) {
      body = bodies
        .map((b) => {
          const eq = b.indexOf('=')
          if (eq < 0) return `${encodeURIComponent(b)}=`
          const k = b.slice(0, eq)
          const v = b.slice(eq + 1)
          // --data-urlencode supports name=content / content (no name)
          if (/^[A-Za-z_][\w-]*=/.test(b)) return `${k}=${encodeURIComponent(v)}`
          return `${encodeURIComponent(k)}`
        })
        .join('&')
    } else {
      body = bodies.join('&')
    }
  }

  const finalMethod = method ?? (body !== undefined && !getAfterData ? 'POST' : getAfterData && body !== undefined ? 'GET' : 'GET')
  const safeMethod = KNOWN_METHODS.has(finalMethod) ? finalMethod : 'GET'
  const outHeaders = [...headers]
  if (auth && !outHeaders.some((h) => h.name.toLowerCase() === 'authorization')) {
    const encoded = utf8ToBase64(auth)
    outHeaders.push({ name: 'Authorization', value: `Basic ${encoded}` })
  }
  return {
    method: safeMethod,
    url,
    headers: outHeaders,
    ...(body !== undefined ? { body } : {})
  }
}

/** Full pipeline: Charles detection/conversion + parse. */
export function parseCurlAuto(curl: string): CurlRequest {
  const text = curl.trim()
  const normalized = detectCharlesProxyCurlFormat(text) ? convertCharlesProxyCurlToNormalCurl(text) : text.replace(/^\s*-L\s+/gm, '').replace(/(^|\s)--location(\s|$)/g, '$1 ')
  return parseCurl(normalized)
}
