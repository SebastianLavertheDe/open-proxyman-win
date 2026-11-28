import { useEffect, type RefObject } from 'react'
import { api } from '../api'
import { trafficStore } from '../store/traffic'
import { getDetailsForIds } from '../utils/trafficDetail'
export const MAX_AUTOSAVE_BYTES = 48 * 1024 * 1024

/** A bounded periodic snapshot; shares the manual-save reentrancy guard. */
export function useSessionAutosave(busy: RefObject<boolean>): void {
  useEffect(() => {
    let alive = true
    const save = async (): Promise<void> => {
      if (busy.current) return
      busy.current = true
      try {
        const ids = trafficStore.state.rows.slice(-300).map((r) => r.id)
        const { details, truncated } = await getDetailsForIds(ids, { maxBytes: MAX_AUTOSAVE_BYTES })
        if (alive) await api.sessionAutosave({ savedAt: Date.now(), transactions: details, truncated })
      } catch (error) {
        console.warn('Session autosave failed:', (error as Error).message)
      } finally { busy.current = false }
    }
    const timer = setInterval(() => void save(), 30_000)
    const beforeUnload = (): void => { void save() }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      alive = false
      clearInterval(timer)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [busy])
}
