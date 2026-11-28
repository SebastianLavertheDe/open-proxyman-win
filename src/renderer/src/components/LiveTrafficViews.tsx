import { useT } from '../utils/i18n'
import { memo, type ComponentProps } from 'react'
import { trafficStore, useTrafficSelector, shallowEqual } from '../store/traffic'
import { DetailPane } from './DetailPane'
import { OverviewTab } from './OverviewTab'
import { SystemBar } from './SystemBar'
import { BottomNavBar } from './BottomNavBar'

export const LiveDetailPane = memo(function LiveDetailPane(props: Omit<ComponentProps<typeof DetailPane>, 'transaction'>) {
  const t = useT()
  const data = useTrafficSelector((s) => ({ detail: s.detail, selected: s.selectedId, filterVersion: s.filterVersion, structureVersion: s.structureVersion }), shallowEqual)
  const hidden = data.selected && !trafficStore.filteredRows.some((r) => r.id === data.selected)
  return <>{!data.detail && <div className="selection-notice">{t('Active filters :')} {[trafficStore.filter.text, trafficStore.filter.domain, trafficStore.filter.app, trafficStore.filter.tab !== 'all' ? trafficStore.filter.tab : '', trafficStore.filter.favoritesOnly !== 'all' ? trafficStore.filter.favoritesOnly : ''].filter(Boolean).join(' · ') || t('None')}</div>}{hidden && <div className="selection-notice" role="status">{t(trafficStore.state.byId.has(data.selected!) ? 'This request is hidden by the filter' : 'This request is no longer in the session')}<button onClick={() => { trafficStore.setFilter({ text: '', domain: null, app: null, favoritesOnly: 'all', tab: 'all' }); window.dispatchEvent(new CustomEvent('reset-traffic-filters')) }}>Reset Filters</button></div>}<DetailPane {...props} transaction={data.detail} /></>
})

export function LiveOverview(props: Omit<ComponentProps<typeof OverviewTab>, 'rows'>): React.JSX.Element {
  const rows = useTrafficSelector((s) => s.rows)
  return <OverviewTab {...props} rows={rows} />
}

export function LiveSystemBar(props: Omit<ComponentProps<typeof SystemBar>, 'totalRows'>): React.JSX.Element {
  const count = useTrafficSelector((s) => s.rows.length)
  return <SystemBar {...props} totalRows={count} />
}

export function LiveBottomNav(props: Omit<ComponentProps<typeof BottomNavBar>, 'totalRows' | 'visibleCount' | 'selectedCount' | 'autoSelect'>): React.JSX.Element {
  const counts = useTrafficSelector((s) => ({ total: s.rows.length, visible: trafficStore.filteredRows.length, selected: trafficStore.visibleSelectedIds.length, auto: trafficStore.autoSelect }), shallowEqual)
  return <BottomNavBar {...props} totalRows={counts.total} visibleCount={counts.visible} selectedCount={counts.selected} autoSelect={counts.auto} />
}
