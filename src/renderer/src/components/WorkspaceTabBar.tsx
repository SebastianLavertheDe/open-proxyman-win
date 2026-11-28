/* =====================================================================
   WorkspaceTabBar — workspace tab strip (spec §4.1 row 2 / §4.3 CSS).
   - Whole bar is only rendered when >= 2 tabs exist.
   - 36px bar, 28px pill tabs, flex `1 0 100px`, 1px divider between
     adjacent unselected tabs, 28px "+" button, hidden horizontal
     scrollbar (all values verbatim from tokens.md §4.3).
   - 20px close button appears on hover (`workspace-tab-close`).
   - Keyboard: role=tablist + roving tabindex, ArrowRight/ArrowLeft
     cycle, Home/End first/last (spec §2.3 tab strip model).
   ===================================================================== */
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useState } from 'react'
import { ContextMenu } from './ContextMenu'
import './WorkspaceTabBar.css'

export interface WorkspaceTab {
  id: string
  title: string
  /** e.g. 'traffic' | 'diff' | 'scripting' | 'overview' (App-defined). */
  kind: string
}

interface WorkspaceTabBarProps {
  tabs: WorkspaceTab[]
  activeId: string | null
  onSelect(id: string): void
  onClose(id: string): void
  onCloseMany?(ids: string[], keepId: string): void
  onNew(): void
}

export function WorkspaceTabBar(props: WorkspaceTabBarProps): React.JSX.Element | null {
  const { tabs, activeId, onSelect, onClose, onNew } = props
  const [menu, setMenu] = useState<{ x: number; y: number; index: number } | null>(null)

  // upstream: the tab strip only exists once there are 2+ workspaces
  if (tabs.length < 2) return null

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, index: number): void => {
    let next = -1
    if (e.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = tabs.length - 1
    else return
    e.preventDefault()
    const tab = tabs[next]
    if (!tab) return
    onSelect(tab.id)
    document.getElementById(`workspace-tab-${tab.id}`)?.focus()
  }

  return (
    <div className="workspace-tab-bar">
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
        { type: 'item', label: 'Close Tab', disabled: tabs.length <= 1, onClick: () => onClose(tabs[menu.index].id) },
        ...(['others', 'left', 'right'] as const).map((side) => {
          const targets = tabs.filter((_, i) => side === 'others' ? i !== menu.index : side === 'left' ? i < menu.index : i > menu.index)
          return { type: 'item' as const, label: side === 'others' ? 'Close Other Tabs' : side === 'left' ? 'Close Tabs to the Left' : 'Close Tabs to the Right', disabled: !targets.length,
            onClick: () => { const keep = tabs[menu.index].id; if (props.onCloseMany) props.onCloseMany(targets.map((tab) => tab.id), keep); else { onSelect(keep); targets.forEach((tab) => onClose(tab.id)) } } }
        })
      ]} />}
      <div className="workspace-tabs" role="tablist" aria-label="Workspaces">
        {tabs.map((tab, index) => {
          const selected = tab.id === activeId
          return (
            <div
              key={tab.id}
              id={`workspace-tab-${tab.id}`}
              role="tab"
              aria-selected={selected}
              aria-label={tab.title}
              data-selected={selected ? 'true' : 'false'}
              tabIndex={selected ? 0 : -1}
              className="workspace-tab"
              onClick={() => onSelect(tab.id)}
              onKeyDown={(e) => onTabKeyDown(e, index)}
              onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, index }) }}
            >
              <span className="workspace-tab-title">{tab.title}</span>
              <button
                type="button"
                className="workspace-tab-close"
                tabIndex={-1}
                aria-label={`Close ${tab.title}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onClose(tab.id)
                }}
              >
                <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                  <path d="M0.6 0.6l6.8 6.8M7.4 0.6L0.6 7.4" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )
        })}
      </div>
      <button type="button" className="workspace-tab-add" aria-label="New Tab" title="New Tab (Ctrl+T)" onClick={onNew}>
        <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
          <path d="M5.5 1v9M1 5.5h9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}
