import type { HeaderEntry } from '@shared/protocol'

export interface RawRequest {
  method: string
  url: string
  headers: HeaderEntry[]
  body: string
}

export function serializeRawRequest(request: RawRequest): string {
  const lines = [`${request.method} ${request.url} HTTP/1.1`, ...request.headers
    .filter(header => header.name.trim())
    .map(header => `${header.name}: ${header.value}`)]
  return `${lines.join('\r\n')}\r\n\r\n${request.body}`
}

export function parseRawRequest(raw: string): RawRequest | null {
  const separator = /\r?\n\r?\n/.exec(raw)
  if (!separator) return null
  const [first, ...lines] = raw.slice(0, separator.index).split(/\r?\n/)
  const match = /^(\S+)\s+(https?:\/\/\S+)\s+HTTP\/1\.[01]$/.exec(first)
  if (!match) return null
  const headers: HeaderEntry[] = []
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) return null
    headers.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() })
  }
  return { method: match[1].toUpperCase(), url: match[2], headers, body: raw.slice(separator.index + separator[0].length) }
}
