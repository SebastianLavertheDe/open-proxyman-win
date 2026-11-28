import type { RequestRuleMatch } from '../shared/protocol'

export interface MatchingRule extends RequestRuleMatch { url?: string; isRegex?: boolean }

/** GraphQL operationName wins; otherwise recover a named query/mutation/subscription. */
export function extractGraphQLOperationNames(url: string, body?: Uint8Array | string): string[] {
  const names = new Set<string>()
  const query = (text: unknown): void => {
    if (typeof text !== 'string') return
    const cleaned = text.replace(/#[^\r\n]*/g, '')
    for (const match of cleaned.matchAll(/\b(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)\b/g)) names.add(match[1])
  }
  try {
    const params = new URL(url).searchParams
    const operation = params.get('operationName')
    if (operation) names.add(operation)
    else query(params.get('query'))
  } catch { /* Partial URLs may still be used by user rules. */ }
  if (body !== undefined) {
    const text = typeof body === 'string' ? body : new TextDecoder().decode(body)
    try {
      const parsed: unknown = JSON.parse(text)
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!item || typeof item !== 'object') continue
        const data = item as Record<string, unknown>
        if (typeof data.operationName === 'string' && data.operationName) names.add(data.operationName)
        else query(data.query)
      }
    } catch { query(text) }
  }
  return [...names]
}

const cache = new Map<string, RegExp>()
function expression(pattern: string, regex: boolean, partial: boolean): RegExp | undefined {
  const key = JSON.stringify([pattern, regex, partial])
  let compiled = cache.get(key)
  if (compiled) return compiled
  try {
    const source = regex ? pattern : pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
    compiled = new RegExp(partial ? source : '^(?:' + source + ')$', 'i')
    if (cache.size > 2000) cache.clear()
    cache.set(key, compiled)
    return compiled
  } catch { return undefined }
}

/** One matching contract used by mappings, block/allow, breakpoints and scripts. */
export function matchesRequestRule(rule: MatchingRule, url: string, method: string, body?: Uint8Array | string, allowUnresolvedGraphQL = false): boolean {
  const expectedMethod = rule.method?.trim().toUpperCase()
  if (expectedMethod && !['*', 'ANY', 'ALL'].includes(expectedMethod) && expectedMethod !== method.toUpperCase()) return false
  const pattern = rule.url?.trim() || '*'
  const includingPath = !rule.isRegex && rule.includeSubpaths && !pattern.includes('*') &&
    (url === pattern || url.startsWith(pattern.replace(/\/$/, '') + '/') || url.startsWith(pattern + '?'))
  if (!includingPath && !expression(pattern, !!rule.isRegex, !!rule.isRegex && rule.fullMatchingRegex === false)?.test(url)) return false
  if (rule.graphqlQueryName?.trim()) {
    const names = extractGraphQLOperationNames(url, body)
    if (!names.length && body === undefined && allowUnresolvedGraphQL) return true
    if (!names.includes(rule.graphqlQueryName.trim())) return false
  }
  return true
}
