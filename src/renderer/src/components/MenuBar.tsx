/* =====================================================================
   MenuBar — self-drawn Radix-style application menubar (spec §1).
   9 fixed top menus: Proxyman / File / View / Tools / Diff / Scripting /
   Certificate / Setup / Help. Hover switches open dropdowns; the full
   menu tree is verbatim from interactions.md §1. Shortcut annotations
   come from the central registry (Shortcuts.ts) — never hardcoded here.

   App wires behavior through MenuActions.run(actionId) — the full id
   list is documented in _re_work/ui_spec/handoff_shell.md.
   ===================================================================== */
import { useEffect, useRef, useState } from 'react'
import { useT } from '../utils/i18n'
import { api } from '../api'
import { getShortcutCombo, MENU_ONLY_COMBOS } from './Shortcuts'
import type { WorkspaceTab } from './WorkspaceTabBar'
import './MenuBar.css'

/* ------------------------------ props ------------------------------ */

export type MenuActionMap = Record<string, () => void>

export interface MenuActions {
  /** Execute a named menu action (see handoff_shell.md for the id list). */
  run(actionId: string): void
  /** Execute an action with an argument — used for `selectTab` + tab id. */
  runWith?(actionId: string, arg: string): void
  /** Checked state for checkbox items not derived from props. */
  isChecked?(id: string): boolean
  /** Enabled override for items not derived from props. */
  isEnabled?(id: string): boolean
}

export interface MenuBarCertInfo {
  installed: boolean
  trusted: boolean
}

export interface MenuBarToolStates {
  noCaching: boolean
  externalProxy: boolean
}

export interface MenuBarProps {
  actions: MenuActions
  certInfo: MenuBarCertInfo | null
  toolStates: MenuBarToolStates
  systemProxyOverridden: boolean
  tabs: WorkspaceTab[]
  activeTabId: string | null
  hasSelection: boolean
  scriptingEditorOpen: boolean
}

/* --------------------------- menu model ---------------------------- */

interface SepEntry {
  kind: 'separator'
}
interface ItemEntry {
  inset?: boolean
  kind: 'item'
  label: string
  /** action id dispatched via actions.run */
  action?: string
  /** external URL opened via api.shellOpenExternal */
  url?: string
  combo?: string
  disabled?: boolean
}
interface CheckEntry {
  kind: 'check'
  label: string
  checkId: string
  action: string
  combo?: string
  disabled?: boolean
}
interface TabCheckEntry {
  kind: 'tabCheck'
  tab: WorkspaceTab
  active: boolean
  ordinal: string
}
interface SubEntry {
  inset?: boolean
  kind: 'submenu'
  label: string
  /** fixed submenu width in px (spec w-72 = 288), or null for auto */
  width?: number | null
  entries: MenuEntry[]
}
type MenuEntry = SepEntry | ItemEntry | CheckEntry | TabCheckEntry | SubEntry

interface TopMenu {
  id: string
  label: string
  /** fixed panel width in px, or null for auto */
  width: number | null
  entries: MenuEntry[]
}

const sep = (): MenuEntry => ({ kind: 'separator' })
const comboOf = (id: string): string => getShortcutCombo(id)

/* ---------------------------- component ---------------------------- */

export function MenuBar(props: MenuBarProps): React.JSX.Element {
  const { actions, certInfo, toolStates, systemProxyOverridden, tabs, activeTabId, hasSelection, scriptingEditorOpen } = props
  const t = useT()
  const [openId, setOpenId] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const close = (): void => setOpenId(null)

  // close on outside press; Esc closes the menu and swallows the event so
  // the global shortcut engine's Esc handler does not also fire
  useEffect(() => {
    if (!openId) return
    const onDoc = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpenId(null)
    }
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpenId(null)
      }
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onEsc, true)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onEsc, true)
    }
  }, [openId])

  const isCheckedFor = (id: string): boolean => {
    switch (id) {
      case 'noCaching':
        return toolStates.noCaching
      case 'useExternalProxy':
        return toolStates.externalProxy
      case 'overrideProxy':
        return systemProxyOverridden
      default:
        return actions.isChecked ? actions.isChecked(id) : false
    }
  }

  const isEnabledFor = (id: string): boolean => {
    switch (id) {
      case 'diffView': {
        const active = tabs.find((tab) => tab.id === activeTabId)
        return !active || active.kind !== 'diff'
      }
      case 'diffAddPool':
        return hasSelection
      case 'scriptingBeautify':
      case 'scriptingSaveActivate':
        return scriptingEditorOpen
      case 'exportPrivateKey':
        return certInfo != null
      case 'certReset':
        return certInfo != null && certInfo.installed && certInfo.trusted
      case 'closeOtherTabs':
      case 'closeTab':
        return tabs.length > 1
      default:
        return actions.isEnabled ? actions.isEnabled(id) : true
    }
  }

  const openUrl = (url: string): void => {
    void api.shellOpenExternal(url).catch(() => undefined)
  }

  const runEntryAction = (action: string, arg?: string): void => {
    close()
    if (arg != null) {
      if (actions.runWith) actions.runWith(action, arg)
      else actions.run(`${action}:${arg}`)
      return
    }
    actions.run(action)
  }

  /* --------- menu tree (spec §1, verbatim labels) --------- */

  const multiTab = tabs.length >= 2
  const tabCombo = (index: number): string => {
    if (index < 9) return `Ctrl+${index + 1}`
    return ''
  }

  const menus: TopMenu[] = [
    {
      id: 'proxyman',
      label: 'OpenProxyman',
      width: 224, // w-56
      entries: [
        { kind: 'item', label: 'About Proxyman', action: 'about' },
        sep(),
        { kind: 'item', label: 'Settings...', action: 'settings', combo: comboOf('openSettings') },
        sep(),
        { kind: 'item', label: 'Check for Update...', action: 'checkUpdate' },
        { kind: 'item', label: 'Changelogs...', url: 'https://proxyman.com/changelog-windows' },
        sep(),
        { kind: 'item', label: 'Close', action: 'closeApp' }
      ]
    },
    {
      id: 'file',
      label: 'File',
      width: 160, // w-40
      entries: [
        { kind: 'item', label: 'Open File', action: 'openFile', combo: comboOf('openFile') },
        sep(),
        { kind: 'item', label: 'Close', action: 'closeApp' }
      ]
    },
    {
      id: 'view',
      label: 'View',
      width: 320, // w-80
      entries: [
        { kind: 'item', label: 'Toggle Full Screen', action: 'toggleFullScreen', combo: comboOf('toggleFullScreen') },
        sep(),
        { kind: 'item', label: 'Show Filter', action: 'showFilter', combo: comboOf('showFilter'), disabled: actions.isEnabled?.('showFilter') === false },
        { kind: 'item', label: 'Show Command Palette', action: 'commandPalette', combo: comboOf('commandPalette'), disabled: actions.isEnabled?.('showFilter') === false },
        sep(),
        { kind: 'item', label: 'New Tab', action: 'newTab', combo: comboOf('newTab') },
        ...(multiTab
          ? ([
              { kind: 'item', label: 'Select Next Tab', action: 'selectNextTab', combo: comboOf('selectNextTab') },
              { kind: 'item', label: 'Select Previous Tab', action: 'selectPrevTab', combo: comboOf('selectPrevTab') }
            ] as MenuEntry[])
          : []),
        {
          kind: 'item',
          label: 'Close this Tab',
          action: 'closeTab',
          combo: comboOf('closeTab'),
          disabled: !isEnabledFor('closeTab')
        },
        { kind: 'item', label: 'Close Other Tabs', action: 'closeOtherTabs', disabled: !isEnabledFor('closeOtherTabs') },
        ...(multiTab
          ? ([
              sep(),
              ...tabs.map(
                (tab, index): MenuEntry => ({
                  kind: 'tabCheck',
                  tab,
                  active: tab.id === activeTabId,
                  ordinal: tabCombo(index)
                })
              )
            ] as MenuEntry[])
          : [])
      ]
    },
    {
      id: 'tools',
      label: 'Tools',
      width: 320, // w-80
      entries: [
        { kind: 'item', label: 'SSL Proxying List...', action: 'sslProxyingList', combo: comboOf('sslProxyingList') },
        { kind: 'item', label: 'Compose Request...', action: 'compose', combo: comboOf('compose') },
        sep(),
        {
          kind: 'submenu',
          label: 'Breakpoint',
          width: 288, // w-72
          entries: [
            { kind: 'item', label: 'Rules...', action: 'breakpoint', combo: comboOf('breakpointRules') },
            sep(),
            { kind: 'item', label: 'Breakpoints...', action: 'breakpoints', combo: comboOf('breakpointsList') }
          ]
        },
        { kind: 'item', label: 'Map Local...', action: 'mapLocal', combo: comboOf('mapLocal') },
        { kind: 'item', label: 'Map Remote...', action: 'mapRemote', combo: comboOf('mapRemote') },
        { kind: 'item', label: 'Reverse Proxy...', action: 'reverseProxy' },
        { kind: 'item', label: 'Block List...', action: 'blockList', combo: comboOf('blockList') },
        { kind: 'item', label: 'Allow List...', action: 'allowList', combo: comboOf('allowList') },
        { kind: 'check', label: 'No caching', checkId: 'noCaching', action: 'noCaching', combo: comboOf('noCaching') },
        sep(),
        { kind: 'item', label: 'Network Conditions', action: 'networkConditions', combo: comboOf('networkConditions') },
        { kind: 'item', label: 'TLS Key Logging...', action: 'tlsKeyLogging' },
        sep(),
        { kind: 'item', label: 'Customize Previewer Tab...', action: 'customizePreviewerTab' },
        { kind: 'item', label: 'Customize Columns...', action: 'customizeColumns' },
        sep(),
        {
          kind: 'submenu',
          label: 'Proxy Settings',
          width: 288, // w-72
          entries: [
            {
              kind: 'check',
              label: 'Use External Proxy',
              checkId: 'useExternalProxy',
              action: 'useExternalProxy',
              combo: comboOf('toggleExternalProxy')
            },
            { kind: 'item', label: 'External Proxy Settings...', action: 'externalProxySettings' },
            sep(),
            { kind: 'item', label: 'SOCKS Proxy Settings...', action: 'socksProxySettings' },
            sep(),
            { kind: 'item', label: 'Access Control...', action: 'accessControl' }
          ]
        },
        sep(),
        {
          kind: 'check',
          label: 'Override Windows Proxy',
          checkId: 'overrideProxy',
          action: 'overrideProxy',
          combo: comboOf('overrideProxy')
        }
      ]
    },
    {
      id: 'diff',
      label: 'Diff',
      width: 320, // w-80
      entries: [
        {
          kind: 'item',
          label: 'Open Diff View...',
          action: 'diffView',
          combo: comboOf('diffView'),
          disabled: !isEnabledFor('diffView')
        },
        sep(),
        {
          kind: 'item',
          label: 'Add selected items to Diff Pool...',
          action: 'diffAddPool',
          combo: comboOf('diffAddPool'),
          disabled: !hasSelection
        },
        sep(),
        { kind: 'item', label: 'Left Side', action: 'diffLeft', combo: MENU_ONLY_COMBOS['Left Side'], disabled: !isEnabledFor('diffLeft') },
        { kind: 'item', label: 'Right Side', action: 'diffRight', combo: MENU_ONLY_COMBOS['Right Side'], disabled: !isEnabledFor('diffRight') }
      ]
    },
    {
      id: 'scripting',
      label: 'Scripting',
      width: 256, // w-64
      entries: [
        { kind: 'item', label: 'Script List...', action: 'scripting', combo: comboOf('scriptingList') },
        sep(),
        {
          kind: 'item',
          label: 'Beautify...',
          action: 'scriptingBeautify',
          combo: comboOf('beautifyScripting'),
          disabled: !scriptingEditorOpen
        },
        {
          kind: 'item',
          label: 'Save and Activate',
          action: 'scriptingSaveActivate',
          combo: MENU_ONLY_COMBOS['Save and Activate'],
          disabled: !scriptingEditorOpen
        }
      ]
    },
    {
      id: 'certificate',
      label: 'Certificate',
      width: 320, // w-80
      entries: [
        { kind: 'item', label: 'Install Certificate on this Windows...', action: 'certInstall' },
        sep(),
        {
          kind: 'submenu',
          label: 'Install Certificate on iOS',
          entries: [{ kind: 'item', label: 'Physical Devices...', action: 'certGuideIOS' }]
        },
        sep(),
        {
          kind: 'submenu',
          label: 'Install Certificate on Android',
          entries: [
            { kind: 'item', label: 'Physical Devices...', action: 'certGuideAndroid' },
            sep(),
            { kind: 'item', label: 'Emulators...', action: 'certGuideAndroidEmulator' }
          ]
        },
        {
          kind: 'submenu',
          label: 'Install Certificate on Developments',
          entries: [
            {
              kind: 'item',
              label: 'HTTP Clients...',
              url: 'https://docs.proxyman.com/debug-devices/http-clients'
            },
            sep(),
            { kind: 'item', label: 'Docker...', url: 'https://docs.proxyman.com/debug-devices/docker' },
            sep(),
            { kind: 'item', label: 'React Native...', url: 'https://docs.proxyman.com/debug-devices/react-native' },
            { kind: 'item', label: 'Flutter...', url: 'https://docs.proxyman.com/debug-devices/flutter' },
            sep(),
            { kind: 'item', label: 'Python...', url: 'https://docs.proxyman.com/debug-devices/python' },
            { kind: 'item', label: 'Ruby...', url: 'https://docs.proxyman.com/debug-devices/ruby' },
            { kind: 'item', label: 'VPN...', url: 'https://docs.proxyman.com/troubleshooting/proxyman-does-not-work-with-vpn-apps' }
          ]
        },
        {
          kind: 'item',
          label: 'Install Certificate on Firefox Browsers...',
          url: 'https://docs.proxyman.com/debug-devices/firefox'
        },
        sep(),
        { kind: 'item', label: 'Add Custom Certificates...', action: 'addCustomCertificates' },
        sep(),
        {
          kind: 'submenu',
          label: 'Export',
          entries: [
            {
              kind: 'item',
              label: 'Private Key...',
              action: 'exportPrivateKey',
              disabled: certInfo == null
            },
            sep(),
            { kind: 'item', label: 'Root Certificate as P12...', action: 'certExportP12', disabled: certInfo == null },
            sep(),
            { kind: 'item', label: 'Root Certificate as PEM...', action: 'certExportPem', disabled: certInfo == null },
            { kind: 'item', label: 'Root Certificate as DER...', action: 'certExportDer', disabled: certInfo == null }
          ]
        },
        sep(),
        {
          kind: 'item',
          label: 'Reset all Proxyman Certificate',
          action: 'certReset',
          disabled: certInfo == null || !certInfo.trusted
        }
      ]
    },
    {
      id: 'setup',
      label: 'Setup',
      width: null, // auto
      entries: [{ kind: 'item', label: 'Manual Setup...', action: 'manualSetup' }]
    },
    {
      id: 'help',
      label: 'Help',
      width: 256, // w-64
      entries: [
        {
          kind: 'submenu',
          label: 'Getting Started',
          entries: [
            { kind: 'item', label: 'Proxyman for macOS...', url: 'https://proxyman.io' },
            sep(),
            { kind: 'item', label: 'Proxyman for iOS...', url: 'https://proxyman.com/posts/2021-10-17-Introducing-Proxyman-for-iOS' }
          ]
        },
        sep(),
        { kind: 'item', label: 'Homepage...', url: 'https://proxyman.com' },
        { kind: 'item', label: 'Twitter...', url: 'https://twitter.com/proxyman_app' },
        { kind: 'item', label: 'Github...', url: 'https://github.com/ProxymanApp/proxyman-windows-linux' },
        { kind: 'item', label: 'Technical Documents...', url: 'https://docs.proxyman.com' },
        sep(),
        { kind: 'item', label: 'Report Bugs?...', url: 'https://github.com/ProxymanApp/proxyman-windows-linux/issues' },
        { kind: 'item', label: 'Copy Client Detection Diagnostics', action: 'copyDiagnostics' },
        sep(),
        {
          kind: 'submenu',
          label: 'Troubleshooting',
          entries: [
            {
              kind: 'item',
              label: 'My Remote devices (iOS, Android) could not connect to Proxyman?...',
              url: 'https://docs.proxyman.com/troubleshooting/my-ios-devices-couldnt-connect-to-proxyman-via-proxy'
            },
            {
              kind: 'item',
              label: 'Get SSL Errors from HTTPS Request and Response?...',
              url: 'https://docs.proxyman.com/troubleshooting/get-ssl-error-from-https-request-and-response'
            },
            {
              kind: 'item',
              label: 'I could not see any requests from my localhost server?...',
              url: 'https://docs.proxyman.com/troubleshooting/couldnt-see-any-request-from-localhost-server'
            },
            {
              kind: 'item',
              label: '*.local requests do not appear on Proxyman?...',
              url: 'https://docs.proxyman.com/troubleshooting/.local-doesnt-appear-in-proxyman'
            },
            {
              kind: 'item',
              label: 'I could not see any traffics on Proxyman?...',
              url: 'https://docs.proxyman.com/troubleshooting/i-couldnt-see-any-traffics-on-proxyman'
            },
            sep(),
            {
              kind: 'item',
              label: 'Proxyman does not work with my VPN?..',
              url: 'https://docs.proxyman.com/troubleshooting/proxyman-does-not-work-with-vpn-apps'
            }
          ]
        },
        sep(),
        {
          kind: 'submenu',
          label: 'Advanced',
          entries: [
            { kind: 'item', label: 'Factory Reset...', action: 'factoryReset' },
            sep(),
            { kind: 'item', label: 'Open User Data Folder...', action: 'openDataDir' }
          ]
        }
      ]
    }
  ]

  const tools = menus.find(menu => menu.id === 'tools')
  if(tools && (toolStates.externalProxy || systemProxyOverridden)) tools.entries = tools.entries.map(entry => entry.kind === 'item' || entry.kind === 'submenu' ? { ...entry, inset: true } : entry)

  const ctx: MenuRenderCtx = { isCheckedFor, isEnabledFor, runEntryAction, openUrl, selectTab: (id) => runEntryAction('selectTab', id) }

  return (
    <div className="menubar" ref={rootRef}>
      {menus.map((menu) => (
        <div
          className="menubar-top"
          key={menu.id}
          onMouseEnter={() => {
            // once a dropdown is open, horizontal hover switches menus
            if (openId && openId !== menu.id) setOpenId(menu.id)
          }}
        >
          <button
            type="button"
            className={'menubar-trigger' + (openId === menu.id ? ' open' : '')}
            onMouseDown={(e) => {
              e.preventDefault()
              setOpenId(openId === menu.id ? null : menu.id)
            }}
          >
            {t(menu.label)}
          </button>
          {openId === menu.id && (
            <MenuPanel entries={menu.entries} width={menu.width} renderCtx={ctx} />
          )}
        </div>
      ))}
    </div>
  )
}

interface MenuRenderCtx {
  isCheckedFor(id: string): boolean
  isEnabledFor(id: string): boolean
  runEntryAction(action: string, arg?: string): void
  openUrl(url: string): void
  selectTab(id: string): void
}

/* ---------------------------- panels ------------------------------- */

function MenuPanel(props: { entries: MenuEntry[]; width: number | null; renderCtx: MenuRenderCtx }): React.JSX.Element {
  return (
    <div className="menubar-panel" style={props.width ? { width: props.width } : undefined} role="menu">
      <MenuList entries={props.entries} renderCtx={props.renderCtx} />
    </div>
  )
}

function MenuList(props: { entries: MenuEntry[]; renderCtx: MenuRenderCtx }): React.JSX.Element {
  const { entries, renderCtx } = props
  const t = useT()
  const [openSub, setOpenSub] = useState<number | null>(null)

  const hover = (index: number, entry: MenuEntry): void => {
    // hovering a submenu trigger opens it; hovering any other row closes subs
    setOpenSub(entry.kind === 'submenu' ? index : null)
  }

  return (
    <>
      {entries.map((entry, index) => {
        if (entry.kind === 'separator') return <div className="menubar-sep" key={index} role="separator" />
        if (entry.kind === 'submenu') {
          const disabled = entry.entries.length === 0
          return (
            <div className="menubar-sub" key={index} onMouseEnter={() => hover(index, entry)}>
              <button
                type="button"
                className={'menubar-item' + (entry.inset ? ' inset' : '')}
                disabled={disabled}
                data-active={openSub === index}
                onMouseEnter={() => setOpenSub(index)}
              >
                <span className="menubar-gutter" />
                <span className="menubar-label">{t(entry.label)}</span>
                <svg className="menubar-arrow" width="7" height="10" viewBox="0 0 7 10" aria-hidden="true">
                  <path d="M1 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              </button>
              {openSub === index && <MenuPanel entries={entry.entries} width={entry.width ?? null} renderCtx={renderCtx} />}
            </div>
          )
        }
        if (entry.kind === 'tabCheck') {
          return (
            <button
              type="button"
              className="menubar-item"
              key={index}
              onMouseEnter={() => hover(index, entry)}
              onClick={() => renderCtx.selectTab(entry.tab.id)}
            >
              <span className="menubar-gutter">{entry.active ? <CheckIcon /> : null}</span>
              <span className="menubar-label">{entry.tab.title}</span>
              {entry.ordinal ? <span className="menubar-combo">{entry.ordinal}</span> : null}
            </button>
          )
        }
        if (entry.kind === 'check') {
          const checked = renderCtx.isCheckedFor(entry.checkId)
          return (
            <button
              type="button"
              role="menuitemcheckbox" aria-checked={checked}
              className="menubar-item"
              key={index}
              disabled={entry.disabled}
              onMouseEnter={() => hover(index, entry)}
              onClick={() => renderCtx.runEntryAction(entry.action)}
            >
              <span className={'menubar-gutter' + (checked ? ' menubar-checkbox' : ' menubar-inset')}>{checked ? <CheckIcon /> : null}</span>
              <span className="menubar-label">{t(entry.label)}</span>
              {entry.combo ? <span className="menubar-combo">{entry.combo}</span> : null}
            </button>
          )
        }
        const item = entry
        return (
          <button
            type="button"
            className={'menubar-item' + (item.inset ? ' inset' : '')}
            key={index}
            disabled={item.disabled}
            onMouseEnter={() => hover(index, entry)}
            onClick={() => {
              if (item.url) {
                renderCtx.openUrl(item.url)
                return
              }
              if (item.action) renderCtx.runEntryAction(item.action)
            }}
          >
            <span className="menubar-gutter" />
            <span className="menubar-label">{t(item.label)}</span>
            {item.combo ? <span className="menubar-combo">{item.combo}</span> : null}
          </button>
        )
      })}
    </>
  )
}

function CheckIcon(): React.JSX.Element {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M1.5 5.5l2.5 2.5 4.5-6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
