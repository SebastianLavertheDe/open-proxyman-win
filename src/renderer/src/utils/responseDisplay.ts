import type { Transaction } from '@shared/protocol'

export type ResponseDisplay = 'connection' | 'waiting' | 'failed' | 'unavailable' | 'response'

/** Missing/streaming bodies are not evidence that HTTPS decryption is disabled. */
export function responseDisplay(transaction: Transaction): ResponseDisplay {
  if (transaction.request.method === 'CONNECT') return 'connection'
  const response = transaction.response
  if (response && (response.body !== undefined || response.status > 0)) return 'response'
  if (transaction.state === 'failure') return 'failed'
  if (transaction.state === 'active' || transaction.state === 'breakpoint') return 'waiting'
  return 'unavailable'
}
