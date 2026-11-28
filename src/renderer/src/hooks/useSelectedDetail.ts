import { useEffect } from 'react'
import { api } from '../api'
import { trafficStore, TrafficStore, useTrafficSelector } from '../store/traffic'

/** One read in flight, at most one stream refresh per 800ms, no body stringify. */
export function useSelectedDetail(store: TrafficStore = trafficStore): void {
  const selectedId = useTrafficSelector((s) => s.selectedId, Object.is, store)
  const localDetail = useTrafficSelector(s => s.selectedId ? store.localDetail(s.selectedId) : null, Object.is, store)
  useEffect(() => {
    if (!selectedId) { store.setDetail(null); return }
    const local = localDetail
    if (local) { store.setDetail(local); return }
    let alive = true
    let busy = false
    let version: number | undefined
    let lastRow: unknown
    const read = async (): Promise<void> => {
      const row = store.state.byId.get(selectedId)
      if (busy || (version !== undefined && lastRow === row)) return
      busy = true
      lastRow = row
      try {
        const update = await api.engineGetDetailUpdate(selectedId, version)
        if (!alive) return
        if (update) {
          version = update.version
          if ('transaction' in update) store.setDetail(update.transaction ?? null)
        } else store.setDetail(null)
      } catch {
        lastRow = undefined
      } finally { busy = false }
    }
    store.setDetail(null)
    void read()
    const timer = setInterval(() => void read(), 800)
    return () => { alive = false; clearInterval(timer) }
  }, [selectedId, localDetail, store])
}
