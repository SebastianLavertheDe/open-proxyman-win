import type { TrafficRow } from '@shared/protocol'

export function sortTraffic(rows: TrafficRow[], sort?: { field: string; direction: 'asc' | 'desc' }): TrafficRow[] {
  if (!sort) return rows
  const value = (r: TrafficRow): string | number => {
    const req = r.request
    switch (sort.field) {
      case 'id': return r.seq
      case 'status': return r.responseStatus ?? -1
      case 'statusIcon': return r.state
      case 'url': return `${req.scheme}://${req.host}:${req.port ?? ''}${req.path}`
      case 'host': return req.host
      case 'hostHeader': return req.headers.find((h) => h.name.toLowerCase() === 'host')?.value ?? ''
      case 'path': return req.path
      case 'method': return req.method
      case 'date': case 'time': return r.startedAt
      case 'timeComplete': return r.startedAt + (r.duration ?? 0)
      case 'duration': return r.duration ?? 0
      case 'reqSize': return req.bodySize ?? 0
      case 'resSize': return r.response?.bodySize ?? 0
      case 'reqSizeC': case 'resSizeC': return ''
      case 'graphqlQuery': {
        const query = new URLSearchParams(req.path.split('?')[1] ?? '')
        return query.get('operationName') ?? /\b(?:query|mutation|subscription)\s+([A-Za-z0-9_]+)/.exec(query.get('query') ?? '')?.[1] ?? ''
      }
      case 'client': return r.client?.displayName ?? r.client?.processName ?? ''
      case 'comment': return r.comment ?? ''
      case 'ssl': return req.scheme === 'https' || req.scheme === 'wss' ? 1 : 0
      case 'edited': return Object.values(r.edited ?? {}).some(Boolean) ? 1 : 0
      case 'tools': return Object.values(r.tools ?? {}).filter(Boolean).length
      default: {
        const match = /^(reqH|respH):(.+)$/.exec(sort.field)
        const headers = match?.[1] === 'reqH' ? req.headers : r.response?.headers
        return match ? headers?.find(h => h.name.toLowerCase() === match[2].toLowerCase())?.value ?? '' : ''
      }
    }
  }
  const direction = sort.direction === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const av = value(a), bv = value(b)
    return direction * (typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), undefined, { numeric: true }))
  })
}
