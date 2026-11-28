import { base64ToText } from './bodyText'
// App-level window-event wiring for menu-driven actions:
//   'export-har'  -> save the selected transaction (or all) as a HAR file
//   'import-har'  -> load a HAR file (event.detail = path) into the traffic store
//   'copy-curl'   -> copy the selected transaction as a cURL command
//   'export-csv'  -> save the filtered rows as CSV
// Importing this module registers the listeners once (idempotent).
import { api } from '../api'
import { trafficStore } from '../store/traffic'
import { exportHar, importHar, toCsv, fullUrl } from './har'
import { getDetailForSave, getDetailsForIds } from './trafficDetail'
import type { AppSettings, Transaction, HeaderEntry, TrafficRow } from '@shared/protocol'
import { toCurl } from './codegen'

export interface CurlInput {
  method: string
  url: string
  headers: HeaderEntry[]
  /** plain utf8 body text (already decoded); omitted for body-less requests */
  bodyText?: string
}

/** Build a single-quoted cURL command (POSIX-style escaping). */
export function buildCurl(input: CurlInput): string {
  const esc = (s: string): string => s.replace(/'/g, "'\\''")
  let cmd = `curl -X ${input.method} '${esc(input.url)}'`
  for (const h of input.headers) {
    const n = h.name.toLowerCase()
    if (n === 'host' || n === 'content-length' || n.startsWith('proxy-')) continue
    cmd += ` \\\n  -H '${esc(`${h.name}: ${h.value}`)}'`
  }
  if (input.bodyText) {
    cmd += ` \\\n  --data-raw '${esc(input.bodyText)}'`
  }
  return cmd
}

function decodeBodyText(b64: string | undefined): string | undefined {
  if (!b64) return undefined
  return base64ToText(b64)
}

async function handleExportHar(): Promise<void> {
  try {
    const selectedId = trafficStore.state.selectedId
    if (selectedId) {
      // unified reader: covers locally imported rows too (engine-only lookups
      // returned null here and crashed toHar with `reading 'request'`)
      const detail = await getDetailForSave(selectedId)
      if (detail) {
        await exportHar([detail])
        return
      }
    }
    const rows = trafficStore.state.rows
    if (rows.length === 0) return
    // fetch full transactions (rows lack bodies); complete export, no budget
    const { details } = await getDetailsForIds(rows.map((r) => r.id))
    await exportHar(details.length > 0 ? details : rows)
  } catch (err) {
    console.error('[globalEvents] export-har failed:', err)
  }
}

async function handleImportHar(ev: Event): Promise<void> {
  try {
    const path = (ev as CustomEvent<string>).detail
    if (!path) return
    const transactions = await importHar(path)
    // load as full transactions so bodies/detail views survive the import
    trafficStore.loadTransactions(transactions)
  } catch (err) {
    console.error('[globalEvents] import-har failed:', err)
  }
}

async function handleCopyCurl(settings?: AppSettings): Promise<void> {
  try {
    const id = trafficStore.state.selectedId
    if (!id) return
    const t = await getDetailForSave(id)
    if (!t) return
    const cmd = toCurl(t, settings)
    await navigator.clipboard.writeText(cmd)
  } catch (err) {
    console.error('[globalEvents] copy-curl failed:', err)
  }
}

async function handleExportCsv(): Promise<void> {
  try {
    const path = await api.showSaveDialog({
      title: 'Export CSV',
      defaultPath: 'traffic.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (!path) return
    await api.writeFile(path, toCsv(trafficStore.filteredRows))
  } catch (err) {
    console.error('[globalEvents] export-csv failed:', err)
  }
}

let registered = false
function register(): void {
  if (registered) return
  registered = true
  window.addEventListener('export-har', () => void handleExportHar())
  window.addEventListener('import-har', (ev) => void handleImportHar(ev))
  window.addEventListener('copy-curl', (e) => void handleCopyCurl((e as CustomEvent<AppSettings>).detail))
  window.addEventListener('export-csv', () => void handleExportCsv())
}
register()
