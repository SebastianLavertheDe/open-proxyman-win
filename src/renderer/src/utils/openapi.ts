import { base64ToText } from './bodyText'
// OpenAPI export from captured traffic (Proxyman "Export → OpenAPI HTML /
// YAML Schema" parity): builds an OpenAPI 3.0 document (paths grouped by
// host into servers+tags), a minimal YAML writer, and the single-file
// swagger-ui-dist@5 HTML wrapper.
import type { Transaction, HeaderEntry } from '@shared/protocol'

export interface BuiltSpec {
  spec: Record<string, unknown>
  hostCount: number
}

function fullUrlOf(t: Transaction): string {
  if (/^https?:\/\//i.test(t.request.path)) return t.request.path
  const scheme = t.request.scheme === 'https' || t.request.scheme === 'wss' || t.request.scheme === 'tunnel' ? 'https' : 'http'
  const portPart = t.request.port && !((scheme === 'https' && t.request.port === 443) || (scheme === 'http' && t.request.port === 80)) ? `:${t.request.port}` : ''
  const path = t.request.path.startsWith('/') ? t.request.path : `/${t.request.path}`
  return `${scheme}://${t.request.host}${portPart}${path}`
}

function headerValue(headers: HeaderEntry[] | undefined, name: string): string | undefined {
  const lower = name.toLowerCase()
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value
}

function decodeBodyText(b64: string | undefined): string | undefined {
  if (!b64) return undefined
  try {
    const text = base64ToText(b64)
    return text.includes('\uFFFD') ? undefined : text
  } catch {
    return undefined
  }
}

/** Loose JSON-schema inference (Proxyman generateSpec uses relaxed inference too). */
function inferSchema(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { type: 'string', nullable: true }
  if (Array.isArray(value)) {
    return { type: 'array', items: value.length > 0 ? inferSchema(value[0]) : {} }
  }
  switch (typeof value) {
    case 'object': {
      const properties: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
        properties[k] = inferSchema(v)
      }
      return { type: 'object', properties }
    }
    case 'number':
      return { type: 'number' }
    case 'boolean':
      return { type: 'boolean' }
    default:
      return { type: 'string' }
  }
}

function queryEntries(url: string): { name: string; value: string }[] {
  const qi = url.indexOf('?')
  if (qi < 0) return []
  const out: { name: string; value: string }[] = []
  for (const pair of url.slice(qi + 1).split('&')) {
    if (!pair) continue
    const eq = pair.indexOf('=')
    let k = eq >= 0 ? pair.slice(0, eq) : pair
    let v = eq >= 0 ? pair.slice(eq + 1) : ''
    try {
      k = decodeURIComponent(k)
      v = decodeURIComponent(v.replace(/\+/g, ' '))
    } catch {
      /* raw */
    }
    out.push({ name: k, value: v })
  }
  return out
}

interface HostBucket {
  serverUrl: string
  host: string
  paths: Record<string, Record<string, unknown>>
}

/**
 * Build an OpenAPI 3.0 document from transactions. Paths are grouped under
 * one servers entry per host with a matching tag (single tagged document;
 * multi-host directory export uses buildHostSpecs instead).
 */
export function buildOpenApiSpec(transactions: Transaction[]): BuiltSpec {
  const hostSpecs = buildHostSpecs(transactions)
  const servers: unknown[] = []
  const tags: unknown[] = []
  const paths: Record<string, unknown> = {}
  for (const hs of hostSpecs) {
    servers.push({ url: hs.origin })
    tags.push({ name: hs.host })
    for (const [p, item] of Object.entries(hs.spec.paths as Record<string, unknown>)) {
      // prefix paths with the tag host when several hosts are exported
      const key = hostSpecs.length > 1 ? `/${hs.host}${p === '/' ? '' : p}` : p
      paths[key] = item
    }
  }
  const spec: Record<string, unknown> = {
    openapi: '3.0.3',
    info: { title: 'API Documentation', version: '1.0.0' },
    ...(servers.length > 0 ? { servers } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    paths
  }
  return { spec, hostCount: hostSpecs.length }
}

/** Per-host independent specs (multi-host `.folder` directory export). */
export function buildHostSpecs(transactions: Transaction[]): { host: string; origin: string; spec: Record<string, unknown> }[] {
  const buckets = new Map<string, HostBucket>()
  for (const t of transactions) {
    const url = fullUrlOf(t)
    let origin = ''
    let pathWithQuery = '/'
    try {
      const u = new URL(url)
      origin = u.origin
      pathWithQuery = `${u.pathname}${u.search}`
    } catch {
      origin = `${t.request.scheme}://${t.request.host}`
      pathWithQuery = t.request.path
    }
    const bucket = buckets.get(origin) ?? { serverUrl: origin, host: t.request.host, paths: {} }
    buckets.set(origin, bucket)

    const [path, query = ''] = pathWithQuery.split('?')
    const cleanPath = (path || '/').replace(/\/\d+(?=\/|$)/g, '/{id}') // loose: numeric segments → {id}
    const method = t.request.method.toLowerCase()
    const paths = bucket.paths
    const item = (paths[cleanPath] ??= {})
    if (item[method]) {
      // already described: record the alternate status only
      const op = item[method] as Record<string, unknown>
      const responses = (op.responses ??= {}) as Record<string, unknown>
      const status = String(t.response?.status ?? 200)
      if (!responses[status]) responses[status] = { description: 'Response' }
      continue
    }

    const parameters = queryEntries(pathWithQuery.includes('?') ? pathWithQuery : `?${query}`)
      .map((q) => ({
        name: q.name,
        in: 'query',
        required: false,
        schema: { type: 'string' },
        example: q.value
      }))

    const reqMime = headerValue(t.request.headers, 'content-type')?.split(';')[0]
    const reqText = decodeBodyText(t.request.body)
    let requestBody: Record<string, unknown> | undefined
    if (reqText && reqMime) {
      let schema: Record<string, unknown> = { type: 'string' }
      if (/json/i.test(reqMime)) {
        try {
          schema = inferSchema(JSON.parse(reqText))
        } catch {
          /* keep string */
        }
      }
      requestBody = {
        required: false,
        content: { [reqMime]: { schema } }
      }
    }

    const status = String(t.response?.status ?? 200)
    const resMime = (headerValue(t.response?.headers, 'content-type') ?? t.contentType ?? 'application/json').split(';')[0]
    const resText = decodeBodyText(t.response?.body)
    let resSchema: Record<string, unknown> = { type: 'string' }
    if (resText && /json/i.test(resMime)) {
      try {
        resSchema = inferSchema(JSON.parse(resText))
      } catch {
        /* keep string */
      }
    }
    const op: Record<string, unknown> = {
      tags: [bucket.host],
      summary: `${t.request.method} ${cleanPath}`,
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses: {
        [status]: {
          description: 'Response',
          content: { [resMime]: { schema: resSchema } }
        }
      }
    }
    item[method] = op
  }

  // one independent document per host (multi-host `.folder` export)
  const out: { host: string; origin: string; spec: Record<string, unknown> }[] = []
  for (const bucket of buckets.values()) {
    out.push({
      host: bucket.host,
      origin: bucket.serverUrl,
      spec: {
        openapi: '3.0.3',
        info: { title: `API Documentation — ${bucket.host}`, version: '1.0.0' },
        servers: [{ url: bucket.serverUrl }],
        tags: [{ name: bucket.host }],
        paths: bucket.paths
      }
    })
  }
  return out
}

/** Proxyman folder naming: `<name>_MM_DD_YYYY_HH_mm_ss.folder`. */
export function folderName(name: string, at: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${name}_${p(at.getMonth() + 1)}_${p(at.getDate())}_${at.getFullYear()}_${p(at.getHours())}_${p(at.getMinutes())}_${p(at.getSeconds())}.folder`
}

/* ------------------------------ YAML writer ------------------------------ */

function yamlScalar(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  const s = String(v)
  // quote strings that would be ambiguous in YAML
  if (s === '' || /[:#{}[\],&*?|>'"%@`\n]/.test(s) || /^\s|\s$/.test(s) || /^(true|false|null|nulls|yes|no|on|off|\d+(\.\d+)?)$/i.test(s) || /^\d/.test(s) || /^-/.test(s)) {
    return JSON.stringify(s)
  }
  return s
}

function yamlValue(v: unknown, indent: number): string {
  const pad = '  '.repeat(indent)
  if (Array.isArray(v)) {
    if (v.length === 0) return `${pad}[]`
    return v.map((item) => `${pad}- ${yamlInlineOrBlock(item, indent + 1)}`).join('\n')
  }
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>)
      .map(([k, val]) => `${pad}${yamlScalar(k)}: ${yamlInlineOrBlock(val, indent + 1)}`)
      .join('\n')
  }
  return `${pad}${yamlScalar(v)}`
}

function yamlInlineOrBlock(v: unknown, indent: number): string {
  if (Array.isArray(v) && v.length === 0) return '[]'
  if (v && typeof v === 'object') {
    const entries = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)
    if (entries.length === 0) return '{}'
    const body = yamlValue(v, indent)
    return `\n${body}`
  }
  return yamlScalar(v)
}

/** Serialize a JSON-compatible spec as YAML. */
export function specToYaml(spec: Record<string, unknown>): string {
  return `${yamlValue(spec, 0).trim()}\n`
}

/* ---------------------------- Swagger HTML ------------------------------- */

/** Single-file Swagger UI HTML (CDN swagger-ui-dist@5, per Proxyman). */
export function generateSwaggerHtml(spec: Record<string, unknown>): string {
  const specJson = JSON.stringify(spec)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>API Documentation</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    body { margin: 0; }
    .swagger-ui .wrapper { max-width: 1460px; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
  <script>
    window.onload = () => {
      window.ui = SwaggerUIBundle({ spec: ${specJson}, dom_id: '#swagger-ui' });
    };
  </script>
</body>
</html>
`
}
