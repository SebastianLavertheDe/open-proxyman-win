import type { FilterTabId } from '../store/traffic'
import { useT } from '../utils/i18n'
import './FilterTabs.css'

const TABS: { id: FilterTabId; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'http', label: 'HTTP' },
  { id: 'https', label: 'HTTPS' },
  { id: 'websocket', label: 'WebSocket' },
  { id: 'json', label: 'JSON' },
  { id: 'form', label: 'Form' },
  { id: 'xml', label: 'XML' },
  { id: 'js', label: 'JS' },
  { id: 'css', label: 'CSS' },
  { id: 'graphql', label: 'GraphQL' },
  { id: 'document', label: 'Document' },
  { id: 'media', label: 'Media' },
  { id: 'other', label: 'Other' }
]

export function FilterTabs({ value, onChange }: { value: FilterTabId; onChange(tab: FilterTabId): void }): React.JSX.Element {
  const t = useT()
  return (
    <div className="filter-tabs">
      {TABS.map((tab) => (
        <button
          key={tab.id}
          className={'filter-tab' + (value === tab.id ? ' active' : '')}
          onClick={() => onChange(tab.id)}
        >
          {t(`tabs.${tab.id}`)}
        </button>
      ))}
    </div>
  )
}
