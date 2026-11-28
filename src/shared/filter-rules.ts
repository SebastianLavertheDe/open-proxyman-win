export interface FilterRule { id: string; enabled: boolean; field: string; matching: string; value: string }
export const FILTER_FIELDS = [['host', 'Host'], ['method', 'Method'], ['status', 'Status Code'], ['querystring', 'Query String'], ['requestbody', 'Request Body'], ['responsebody', 'Response Body'], ['requestheaders', 'Request Header'], ['responseheaders', 'Response Header'], ['requestsize', 'Request Body Size (KB)'], ['responsesize', 'Response Body Size (KB)'], ['duration', 'Duration (ms)'], ['ip', 'IP Address'], ['comment', 'Comment'], ['color', 'Color'], ['graphql', 'GraphQL']] as const
export const FILTER_MATCHES = ['Contains', 'Not Contains', 'Equal', 'Not Equal', 'Start With', 'End With', 'Match Regex', 'Not Match Regex', 'Match Wildcard', 'Not Match Wildcard', 'Greater Than', 'Less Than', 'At Least', 'At Most'] as const
export function filterMatchesFor(field: string): readonly string[] { return ['requestsize','responsesize','duration','status'].includes(field) ? ['Equal','Not Equal','Greater Than','Less Than','At Least','At Most'] : ['graphql','color'].includes(field) ? ['Equal','Not Equal'] : FILTER_MATCHES.slice(0,10) }
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function filterExpression(rules: FilterRule[], logic: 'AND' | 'OR'): string {
  return rules.filter((r) => r.enabled).map((r) => {
    const matching = filterMatchesFor(r.field).includes(r.matching) ? r.matching : 'Equal'
    let op = ({ Contains: 'contains', 'Not Contains': '!contains', Equal: '=', 'Not Equal': '!=', 'Greater Than': '>', 'Less Than': '<', 'At Least': '>=', 'At Most': '<=' } as Record<string, string>)[matching]
    let value = r.value
    if (!op) {
      op = matching.startsWith('Not') ? '!~' : '=~'
      if (matching.endsWith('Wildcard')) value = '^' + [...value].map((c) => c === '*' ? '.*' : c === '?' ? '.' : escapeRegex(c)).join('') + '$'
      if (matching === 'Start With') value = '^' + escapeRegex(value)
      if (matching === 'End With') value = escapeRegex(value) + '$'
    }
    if (r.field.endsWith('size') && ['=','!=','>','<','>=','<='].includes(op)) value += 'kb'
    return `(${r.field} ${op} ${JSON.stringify(value)})`
  }).join(` ${logic} `)
}
