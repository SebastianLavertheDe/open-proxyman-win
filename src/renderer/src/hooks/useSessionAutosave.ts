import { useEffect, type RefObject } from 'react'
import { api } from '../api'
import { trafficStore } from '../store/traffic'
import { getDetailsForIds } from '../utils/trafficDetail'
export const MAX_AUTOSAVE_BYTES = 48 * 1024 * 1024

/** A bounded periodic snapshot; shares the manual-save reentrancy guard. */
export function useSessionAutosave(busy: RefObject<boolean>): void {
  useEffect(() => {
    let alive = true
    let active: Promise<void> | undefined
    const save = async (force = false): Promise<void> => {
      if (active) { await active; if (!force) return }
      if (force) while (busy.current && alive) await new Promise(resolve => setTimeout(resolve, 20))
      if (!alive || busy.current) return
      busy.current = true
      active = (async () => {
        try {
          const ids = trafficStore.state.rows.slice(-300).map((r) => r.id)
          const { details, truncated } = await getDetailsForIds(ids, { maxBytes: MAX_AUTOSAVE_BYTES, allowIncomplete: true })
          if (alive) {
            const result = await api.sessionAutosave({ savedAt: Date.now(), transactions: details, truncated })
            if (!result.ok) throw new Error('Session snapshot could not be written')
          }
        } catch (error) {
          console.warn('Session autosave failed:', (error as Error).message)
          if (force) throw error
        } finally {
          busy.current = false
        }
      })()
      try { await active } finally { active = undefined }
    }
    const timer = setInterval(() => void save(), 30_000)
    const off = api.on('session:prepareQuit', id => {
      void save(true).then(() => api.sessionPreparedQuit(id as number), error => api.sessionPreparedQuit(id as number, String(error)))
    })
    api.sessionAutosaveReady(true)
    return () => {
      alive = false
      clearInterval(timer)
      off()
      api.sessionAutosaveReady(false)
    }
  }, [busy])
}
