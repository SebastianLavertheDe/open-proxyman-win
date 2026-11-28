/* =====================================================================
   TitleBar — 28px frameless window title bar (spec §1 / §4.1 row 1).
   `display:flex; height:28px; width:100%;
   background:hsl(var(--background-topbar)); -webkit-app-region:drag`,
   children no-drag. Left: 16px app icon + the 9-menu MenuBar.
   Right: standard Windows controls (46x28) — minimize / maximize
   (restore glyph when maximized) / close (hover #dc2626 white glyph).
   F11 full screen is handled by Shortcuts.ts (windowToggleFullScreen);
   the maximize button itself calls api.windowMaximize (main toggles).
   ===================================================================== */
import { useEffect, useState } from 'react'
import { api } from '../api'
import { MenuBar } from './MenuBar'
import type { MenuActions, MenuBarCertInfo, MenuBarToolStates } from './MenuBar'
import type { WorkspaceTab } from './WorkspaceTabBar'
import './TitleBar.css'

export interface TitleBarProps {
  /** Extra right-aligned widgets before the window controls (badges/tool toggles). */
  rightExtras?: React.ReactNode
  actions: MenuActions
  certInfo: MenuBarCertInfo | null
  toolStates: MenuBarToolStates
  systemProxyOverridden: boolean
  tabs: WorkspaceTab[]
  activeTabId: string | null
  hasSelection: boolean
  scriptingEditorOpen: boolean
}

function AppIcon(): React.JSX.Element {
  return (
    <svg className="titlebar-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="8" cy="8" r="2.1" fill="currentColor" />
    </svg>
  )
}

export function TitleBar(props: TitleBarProps): React.JSX.Element {
  const [isMaximized, setIsMaximized] = useState(false)

  useEffect(() => {
    const off = api.on('window:maximized', (value) => setIsMaximized(Boolean(value)))
    return off
  }, [])

  return (
    <div className="titlebar">
      <div className="titlebar-left">
        <AppIcon />
        <MenuBar
          actions={props.actions}
          certInfo={props.certInfo}
          toolStates={props.toolStates}
          systemProxyOverridden={props.systemProxyOverridden}
          tabs={props.tabs}
          activeTabId={props.activeTabId}
          hasSelection={props.hasSelection}
          scriptingEditorOpen={props.scriptingEditorOpen}
        />
      </div>
      <div className="titlebar-extras">{props.rightExtras}</div>
      <div className="titlebar-controls">
        <button type="button" className="window-btn" aria-label="Minimize" title="Minimize" onClick={() => api.windowMinimize()}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 5h10" stroke="currentColor" strokeWidth="1" />
          </svg>
        </button>
        <button
          type="button"
          className="window-btn"
          aria-label={isMaximized ? 'Restore' : 'Maximize'}
          title={isMaximized ? 'Restore' : 'Maximize'}
          onClick={() => api.windowMaximize()}
        >
          {isMaximized ? (
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <rect x="0.5" y="3.5" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1" />
              <path d="M2.5 3.5v-2h7v7h-2" fill="none" stroke="currentColor" strokeWidth="1" />
            </svg>
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
            </svg>
          )}
        </button>
        <button type="button" className="window-btn close" aria-label="Close" title="Close" onClick={() => api.windowClose()}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0.7 0.7l8.6 8.6M9.3 0.7L0.7 9.3" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        </button>
      </div>
    </div>
  )
}
