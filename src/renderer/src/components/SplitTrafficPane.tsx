import { t as translate } from '../utils/i18n'
import { useSelectedDetail } from '../hooks/useSelectedDetail'
import { useEffect, useState, useRef } from 'react'
import type { AppSettings, Transaction, TrafficRow } from '@shared/protocol'
import { trafficStore, TrafficStore, useTrafficSelector } from '../store/traffic'
import { TrafficTable } from './TrafficTable'
import { DetailPane } from './DetailPane'

export function SplitTrafficPane({ settings, onSettingsChange, domain, onClose }: { settings: AppSettings; onSettingsChange(patch: Partial<AppSettings>): void; domain?: string; onClose(): void }): React.JSX.Element {
  const rows = useTrafficSelector(state => state.rows), [store] = useState(() => new TrafficStore())
  const detail = useTrafficSelector(state => state.detail, Object.is, store)
  const previous = useRef(new Map<string, TrafficRow>())
  useSelectedDetail(store)
  const [filter, setFilter] = useState('')
  useEffect(() => {
    const removed = [...previous.current.keys()].filter(id => !trafficStore.state.byId.has(id))
    if (removed.length) store.removeRows(removed)
    const changed = rows.filter(row => previous.current.get(row.id) !== row)
    const local = changed.map(row => trafficStore.localDetail(row.id)).filter((value): value is Transaction => !!value)
    if (local.length) store.loadTransactions(local, false)
    if (changed.length) store.applyRows(changed)
    previous.current = new Map(rows.map(row => [row.id, row]))
  }, [rows, store])
  useEffect(() => { store.setFilter({ domain: domain || null }) }, [domain, store])
  useEffect(() => () => store.reset(), [store])
  return <section className="split-traffic-pane" data-traffic-pane="right" aria-label={translate("Right traffic pane")} style={{ flex: 1, minWidth: 300, display: 'flex', flexDirection: 'column', overflow: 'hidden', borderLeft: '1px solid var(--line)' }}>
    <div className="rw-flex-row" style={{ padding: 6 }}><strong>{translate("Split View")}</strong><input aria-label={translate("Right pane filter")} placeholder={translate("Filter this pane")} value={filter} onChange={e => { setFilter(e.target.value); store.setFilter({ text: e.target.value }) }} /><span>{domain}</span><button className="rw-btn" onClick={onClose}>{translate("Close Split View")}</button></div>
    <div style={{ flex: 1, minHeight: 160, overflow: 'hidden' }}><TrafficTable store={store} settings={settings} onSettingsChange={onSettingsChange} onOpenDetail={() => {}} /></div>
    {detail && <div style={{ height: 300, overflow: 'auto' }}><DetailPane transaction={detail} onClose={() => store.select(null)} userTabs={settings.userCustomTabs} contentLayout={settings.contentLayout} /></div>}
  </section>
}
