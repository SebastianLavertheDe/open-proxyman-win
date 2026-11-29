// Unified detail reader shared by every save/export path (session save,
// autosave, HAR export, node export, curl/diff helpers): locally imported
// rows (session/HAR/CHLZ) resolve from the store's local cache, live rows
// from the engine. Call sites previously hand-rolled engine-only lookups,
// which silently dropped imported transactions and crashed Export HAR on
// them (`Cannot read properties of undefined (reading 'request')`).
import { api } from '../api'
import { trafficStore } from '../store/traffic'
import type { Transaction } from '@shared/protocol'

/** Details fetched per batch (keeps IPC + renderer responsive mid-fetch). */
const DETAIL_BATCH = 20

/** Rough serialized size of a transaction (base64 bodies dominate). */
export function approxTransactionBytes(t: Transaction): number {
  const headers = [...t.request.headers, ...(t.response?.headers ?? [])]
  return (t.request.body?.length ?? 0) + (t.response?.body?.length ?? 0) + 4096 +
    headers.reduce((n, h) => n + (h.name.length + h.value.length) * 3, 0) +
    (t.wsFrames ?? []).reduce((n, frame) => n + frame.data.length + 256, 0) +
    (t.grpcMessages ?? []).reduce((n, message) => n + message.data.length + 256, 0) +
    (t.notes ?? []).reduce((n, note) => n + note.length * 3, 0)
}

/** Detail for saving: locally imported rows come from the store cache, live
 * rows from the engine; missing rows resolve to null instead of failing. */
export function getDetailForSave(id: string, allowIncomplete = false): Promise<Transaction | null> {
  const local = trafficStore.localDetail(id)
  if (local) return Promise.resolve(local)
  return api.engineGetDetail(id, true).catch(async error => {
    if (/not found|no longer|gone/i.test(String(error))) return null
    if (allowIncomplete) {
      const preview = await api.engineGetDetail(id)
      if (preview && [preview.request, preview.response].some(message => message?.bodyStorage?.complete === false)) return preview
    }
    throw error
  })
}

export interface DetailsFetchResult {
  details: Transaction[]
  /** approximate body-bytes fetched (base64 lengths dominate) */
  bytes: number
  /** true when a byte budget stopped the fetch early */
  truncated: boolean
}

/**
 * Fetch details for ids in small batches.
 *
 * - `maxBytes` unset: fetch EVERYTHING — manual saves and exports must write
 *   complete data (the first budgeted revision silently dropped records once
 *   the budget was hit: two 20 MiB bodies saved as one).
 * - `maxBytes` set: stop at the budget (autosave snapshots are capped by
 *   design); `truncated` tells the caller the result is partial.
 */
export async function getDetailsForIds(ids: string[], opts: { maxBytes?: number; allowIncomplete?: boolean } = {}): Promise<DetailsFetchResult> {
  const out: Transaction[] = []
  let bytes = 0
  let truncated = false
  const batchSize = opts.maxBytes === undefined ? DETAIL_BATCH : 1
  for (let i = 0; i < ids.length; i += batchSize) {
    if (opts.maxBytes !== undefined && opts.maxBytes - bytes < 4096) { truncated = true; break }
    const batch = ids.slice(i, i + batchSize)
    const details = await Promise.all(batch.map(id => getDetailForSave(id, opts.allowIncomplete)))
    for (const d of details) {
      if (!d) continue
      if ([d.request, d.response].some(message => message?.bodyStorage?.complete === false)) truncated = true
      const size = approxTransactionBytes(d)
      if (opts.maxBytes !== undefined && size > opts.maxBytes - bytes) {
        // does not fit the remaining budget: skip this detail, keep scanning —
        // one huge transaction must not block the rest of the snapshot
        truncated = true
        continue
      }
      bytes += size
      out.push(d)
    }
  }
  return { details: out, bytes, truncated }
}
