// Header key-value table.
import { useState } from 'react'
import type { HeaderEntry } from '@shared/protocol'
import './HeaderTable.css'

export function HeaderTable({ headers, status, toolbarOpen = true }: { headers: HeaderEntry[]; status?: number; toolbarOpen?: boolean }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const visible = toolbarOpen && filter ? headers.filter((h) => h.name.toLowerCase().includes(filter.toLowerCase()) || h.value.toLowerCase().includes(filter.toLowerCase())) : headers
  return (
    <div className="header-table">
      <div className="ht-toolbar" hidden={!toolbarOpen}>
        <input aria-label="Filter headers" placeholder="Filter headers" value={filter} onChange={(e) => setFilter(e.target.value)} className="ht-filter" />
        <span className="ht-count">{headers.length} headers</span>
        <button
          className="ht-copy"
          title="Copy all headers"
          onClick={() => void navigator.clipboard.writeText(headers.map((h) => `${h.name}: ${h.value}`).join('\n'))}
        >
          Copy
        </button>
      </div>
      <div className="ht-cols">
        <div className="ht-col">Key</div>
        <div className="ht-col">Value</div>
      </div>
      <div className="ht-rows">
        {visible.map((h, i) => (
          <div className="ht-row" key={i}>
            <div className="ht-key" title={h.name}>
              {h.name}
            </div>
            <div className="ht-value" title={h.value}>
              {h.value}
            </div>
          </div>
        ))}
        {visible.length === 0 && <div className="ht-empty">No headers</div>}
      </div>
    </div>
  )
}
