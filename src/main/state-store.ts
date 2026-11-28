// Persistent app state (settings + rules) stored at <userData>/storage/state.json.
// Writes are debounced; load failures fall back to defaults.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { AppSettings, Rules } from '@shared/protocol'

export interface PersistedState {
  settings?: Partial<AppSettings>
  rules?: Partial<Rules>
}

const RETIRED_ACCOUNT_SETTINGS = new Set([
  'githubOAuthClientId', 'gistToken', 'gistTokenEncrypted', 'gistUser',
  'gistPublic', 'gistRedact', 'gistCopyUrl', 'gistOpenUrl'
])

/** Discard retired account data without decrypting or exposing old credentials. */
export function stripRetiredAccountSettings<T extends Partial<AppSettings>>(settings: T): T {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => !RETIRED_ACCOUNT_SETTINGS.has(key))) as T
}

export class StateStore {
  private file: string
  private saveTimer: NodeJS.Timeout | null = null

  constructor(userDataDir: string) {
    const dir = path.join(userDataDir, 'storage')
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, 'state.json')
    try { fs.rmSync(path.join(dir, 'workspace-auth.json'), { force: true }) } catch { /* Retry cleanup on the next startup. */ }
  }

  load(): PersistedState {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as PersistedState
      if (parsed && typeof parsed === 'object') {
        if (parsed.settings && typeof parsed.settings === 'object') {
          const settings = stripRetiredAccountSettings(parsed.settings)
          if (Object.keys(settings).length !== Object.keys(parsed.settings).length) {
            parsed.settings = settings
            this.write(parsed)
          }
        }
        return parsed
      }
    } catch {
      /* missing/corrupt state: defaults */
    }
    return {}
  }

  /** Merge-patch and schedule a debounced write. */
  update(patch: Partial<PersistedState>): void {
    this.pending = { ...this.pending, ...patch }
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.flush(), 400)
    this.saveTimer.unref?.()
  }

  private pending: PersistedState = {}

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    if (Object.keys(this.pending).length === 0) return
    const current = this.load()
    const next = { ...current, ...this.pending }
    this.pending = {}
    if (next.settings) next.settings = stripRetiredAccountSettings(next.settings)
    this.write(next)
  }

  private write(state: PersistedState): void {
    try {
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      fs.renameSync(tmp, this.file)
    } catch {
      /* best-effort persistence */
    }
  }
}
