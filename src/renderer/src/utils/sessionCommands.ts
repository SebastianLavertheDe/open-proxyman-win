import { withProgress } from '../components/P2Dialogs'
import type { RefObject } from 'react'
import type { Transaction } from '@shared/protocol'
import { api } from '../api'
import { trafficStore } from '../store/traffic'
import { toast } from '../components/Toast'
import { toHar, importHar } from './har'
import { getDetailForSave, getDetailsForIds } from './trafficDetail'
import { b64ToUtf8 } from './bodyText'

const MAX_SESSION_SAVE_BYTES = 1536 * 1024 * 1024

export function createSessionCommands(sessionBusy: RefObject<boolean>) {
  const doSaveSession = async (): Promise<void> => {
    const path = await api.showSaveDialog({
      title: 'Save Session',
      defaultPath: 'session.proxymansessionv2',
      filters: [{ name: 'Proxyman Session V2', extensions: ['proxymansessionv2'] }, { name: 'OpenProxyman JSON', extensions: ['json'] }]
    })
    if (!path) return
    if (sessionBusy.current) return
    sessionBusy.current = true
    try {
      // v2 manual save fetches EVERY transaction (bodies included) — no silent
      // budget truncation. Locally imported (session/HAR/CHLZ) rows are
      // included via the unified reader. Only an extreme total refuses the
      // save explicitly instead of writing a partial file.
      const ids = trafficStore.state.rows.map((r) => r.id)
      const { details, bytes } = await getDetailsForIds(ids)
      if (bytes > MAX_SESSION_SAVE_BYTES) {
        toast.show({
          title: 'Session too large to save',
          description: `Captured bodies total ~${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB, over the ${(MAX_SESSION_SAVE_BYTES / 1024 / 1024 / 1024).toFixed(1)} GiB save limit. Delete some traffic or export a selection instead. Nothing was written.`,
          variant: 'destructive'
        })
        return
      }
      await withProgress('Saving session...', () => api.saveSession(path, { version: 2, createdAt: Date.now(), transactions: details }))
      if (details.length < ids.length) {
        toast.show({ title: 'Saved with gaps', description: `${ids.length - details.length} row(s) had no detail available and were skipped.`, variant: 'warning' })
      }
    } finally {
      sessionBusy.current = false
    }
  }

  /** Export the traffic of one sidebar tree node (by host parsed from nodeId). */
  const exportNode = async (nodeId: string, format: 'proxyman-log' | 'har' | 'csv'): Promise<void> => {
    let host: string | null = null
    let processName: string | null = null
    if (nodeId.startsWith('domain:')) host = nodeId.slice('domain:'.length)
    else if (nodeId.startsWith('path:')) host = nodeId.split(':')[1]
    else if (nodeId.startsWith('app:')) {
      const parts = nodeId.split(':')
      processName = parts[1]
      const di = parts.indexOf('domain')
      if (di >= 0) host = parts[di + 1]
    }
    const rows = trafficStore.state.rows.filter((r) => (host ? r.request.host === host : true) && (processName ? r.client?.processName === processName : true))
    if (rows.length === 0) {
      toast.show({ title: 'Nothing to export', variant: 'warning' })
      return
    }
    const ids = rows.map((r) => r.id)
    // CSV uses only the visible row metadata, including rows whose full body
    // is no longer available. Other formats require complete body details.
    const details = format === 'csv' ? [] : (await getDetailsForIds(ids)).details
    if (format === 'har') {
      const path = await api.showSaveDialog({ title: 'Export HAR', defaultPath: `${host ?? processName ?? 'traffic'}.har`, filters: [{ name: 'HAR', extensions: ['har'] }] })
      if (path) await api.saveSession(path, toHar(details))
    } else if (format === 'csv') {
      const header = 'id,time,method,host,path,status,duration'
      const lines = rows.map((r) => [r.id, new Date(r.startedAt).toISOString(), r.request.method, r.request.host, r.request.path, r.responseStatus ?? '', r.duration ?? ''].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))
      const path = await api.showSaveDialog({ title: 'Export CSV', defaultPath: `${host ?? processName ?? 'traffic'}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] })
      if (path) await api.writeFile(path, [header, ...lines].join('\n'))
    } else {
      const path = await api.showSaveDialog({ title: 'Export Proxyman Log', defaultPath: `${host ?? processName ?? 'traffic'}.proxymanlogv2`, filters: [{ name: 'Proxyman Log V2', extensions: ['proxymanlogv2'] }] })
      if (path) await api.saveSession(path, { version: 2, createdAt: Date.now(), transactions: details })
    }
  }

  const importSessionPath = async (path: string): Promise<void> => {
    // File → Open File: OpenProxyman session JSON, HAR, or Charles CHLZ archive
    const lower = path.toLowerCase()
    if (lower.endsWith('.chlz')) {
      const transactions = (await api.openChlz(path).catch(() => null)) as Transaction[] | null
      if (transactions && transactions.length > 0) {
        trafficStore.loadTransactions(transactions)
      } else {
        toast.show({ title: 'No importable Charles CHLZ streams found in this archive.', variant: 'warning' })
      }
      return
    }
    if (lower.endsWith('.har')) {
      const transactions = await importHar(path)
      if (transactions.length > 0) trafficStore.loadTransactions(transactions)
      return
    }
    const session = (await api.openSession(path)) as { version?: number; transactions?: unknown }
    if (Array.isArray(session?.transactions) && session.transactions.length > 0) {
      const first = session.transactions[0] as { request?: unknown; response?: unknown }
      if (first && typeof first === 'object' && 'request' in first && 'id' in first) {
        // v2: full transactions (bodies included) — browsable locally
        trafficStore.loadTransactions(session.transactions as never)
      } else {
        // v1 legacy: compact rows without bodies
        trafficStore.applyRows(session.transactions as never)
      }
    }
  }

  const doOpenSession = async (): Promise<void> => {
    const path = await api.showOpenDialog({ title: 'Open File', filters: [{ name: 'Session / HTTP Archive / Charles CHLZ', extensions: ['json', 'har', 'chlz', 'proxymanlog', 'proxymanlogv2', 'proxymansessionv2'] }] })
    if (path) await importSessionPath(path)
  }

  /** Diff the selected response body against the current clipboard text. */
  const doDiffClipboard = async (): Promise<void> => {
    const id = trafficStore.state.selectedId
    if (!id) return
    const detail = (await getDetailForSave(id)) as Transaction | null
    const text = detail?.response?.body ? b64ToUtf8(detail.response.body) : ''
    const clipboardText = await api.clipboardReadText()
    window.dispatchEvent(new CustomEvent('open-diff', { detail: { left: clipboardText, right: text } }))
  }

  const doImportHar = async (): Promise<void> => {
    const path = await api.showOpenDialog({ title: 'Import HAR', filters: [{ name: 'HAR', extensions: ['har', 'json'] }] })
    if (!path) return
    window.dispatchEvent(new CustomEvent('import-har', { detail: path }))
  }

  const guarded = (command: () => Promise<void>) => async (): Promise<void> => {
    try { await command() } catch (error) { toast.show({ title: 'Session operation failed', description: (error as Error).message, variant: 'destructive' }) }
  }
  return { doSaveSession: guarded(doSaveSession), doOpenSession: guarded(doOpenSession), importSessionPath, doDiffClipboard: guarded(doDiffClipboard), doImportHar: guarded(doImportHar), exportNode }
}
