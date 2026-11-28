// Command Palette (Ctrl+Alt+P) — Proxyman v26.3.0 parity (ui_spec interactions §6).
// Structure: welcome header ("Welcome to Proxyman" / "What would you like to
// do first?") → filter tag row → title+description two-line command entries →
// footer shortcut hints. Commands come verbatim (title/description, EN) from
// the upstream i18n extraction (en_flat.txt windows.commandPalette.items.*).
// Execution: entries with an actionId dispatch the existing 'palette-command'
// CustomEvent (→ App handleMenu id system); entries for capabilities this fork
// does not have yet open the matching docs.proxyman.com page instead.
import { useEffect, useMemo, useRef, useState } from 'react'
import { PhoneRegular, CodeRegular, LaptopRegular, GlobeRegular, FolderRegular, SettingsRegular, ShieldRegular, StarRegular, StarFilled, SearchRegular, ArrowSwapRegular } from '@fluentui/react-icons'
import { api } from '../api'
import './CommandPalette.css'

type CmdTag =
  | 'iOS'
  | 'Android'
  | 'NodeJS'
  | 'Backend'
  | 'Frontend'
  | 'Copy'
  | 'Debugging Tools'
  | 'Export'
  | 'Reset'
  | 'Setup Guide'
  | 'Web Browser'

const FILTER_TAGS: CmdTag[] = ['iOS','Android','Setup Guide','Debugging Tools','Web Browser','Backend','Frontend','NodeJS','Copy','Export','Reset']

const DOCS = 'https://docs.proxyman.com/docs'

interface Command {
  /** upstream i18n key under windows.commandPalette.items.* */
  key: string
  title: string
  description: string
  tags?: CmdTag[]
  /** dispatched via 'palette-command' → App handleMenu (existing or NEW id) */
  actionId?: string
  /** docs.proxyman.com fallback when the capability does not exist yet */
  docsUrl?: string
}

const COMMANDS: Command[] = [
  {
    key: 'accessControl',
    title: 'Access Control',
    description: 'Choose which remote devices can connect to Proxyman.',
    actionId: 'accessControl'
  },
  {
    key: 'activeBreakpoints',
    title: 'Active Breakpoints',
    description: 'List of all active breakpoints that you can review and edit.',
    tags: ['Debugging Tools'],
    actionId: 'breakpoints'
  },
  {
    key: 'addComment',
    title: 'Add Comment',
    description: 'Add a comment to the selected request.',
    actionId: 'addComment' // NEW — needs an App handleMenu case
  },
  {
    key: 'addToDiffView',
    title: 'Add to Diff View',
    description: 'Add selected requests to Diff View for comparison.',
    actionId: 'addToDiffPool' // NEW — needs an App handleMenu case
  },
  {
    key: 'allowList',
    title: 'Allow List',
    description: 'Only show or allow selected domains or patterns in the session.',
    tags: ['Debugging Tools'],
    actionId: 'allowList'
  },
  {
    key: 'androidDevices',
    title: 'Android Devices',
    description:
      'Capture HTTP/HTTPS from your Android Device. Setup guide to install Proxyman Certificate to physical Android Devices.',
    tags: ['Setup Guide'],
    docsUrl: `${DOCS}/debug-devices/android-device`
  },
  {
    key: 'androidEmulators',
    title: 'Android Emulators',
    description:
      '1 click to prepare your Android Emulators to capture HTTPS traffic. Auto config the proxy settings and install the Proxyman Certificate to System Store.',
    tags: ['Setup Guide'],
    docsUrl: `${DOCS}/debug-devices/android-device`
  },
  {
    key: 'blockList',
    title: 'Block List',
    description: 'Block requests by host, wildcard, or client to reduce noise.',
    tags: ['Debugging Tools'],
    actionId: 'blockList'
  },
  {
    key: 'brave',
    title: 'Brave',
    description: 'Capture HTTP/HTTPS from Brave with a new profile.',
    tags: ['Web Browser', 'Setup Guide'],
    docsUrl: `${DOCS}/automatic-setup/automatic-setup`
  },
  {
    key: 'breakpointRules',
    title: 'Breakpoint Rules',
    description: 'Create rules to intercept and modify request/response on the fly.',
    tags: ['Debugging Tools'],
    actionId: 'breakpoint'
  },
  {
    key: 'clearSession',
    title: 'Clear Session',
    description: 'Clear all captured requests in the current session.',
    tags: ['Reset'],
    actionId: 'clearSession'
  },
  {
    key: 'clearTable',
    title: 'Clear Table',
    description: 'Clear the current table view content.',
    tags: ['Reset'],
    actionId: 'clearSession' // same capability in this fork (single session table)
  },
  {
    key: 'composeRequest',
    title: 'Compose Request',
    description: 'Compose and send HTTP requests, inspect responses like a mini-Postman.',
    tags: ['Debugging Tools'],
    actionId: 'compose'
  },
  {
    key: 'copyAsCurl',
    title: 'Copy as cURL',
    description: 'Copy request as cURL.',
    tags: ['Copy'],
    actionId: 'copyCurl'
  },
  {
    key: 'copyRequestBody',
    title: 'Copy Request Body',
    description: 'Copy the request body to clipboard.',
    tags: ['Copy'],
    actionId: 'copyRequestBody' // NEW — needs an App handleMenu case
  },
  {
    key: 'copyRequestHeaders',
    title: 'Copy Request Headers',
    description: 'Copy the request headers to clipboard.',
    tags: ['Copy'],
    actionId: 'copyRequestHeaders' // NEW — needs an App handleMenu case
  },
  {
    key: 'copyResponseBody',
    title: 'Copy Response Body',
    description: 'Copy the response body to clipboard.',
    tags: ['Copy'],
    actionId: 'copyResponseBody' // NEW — needs an App handleMenu case
  },
  {
    key: 'copyResponseHeaders',
    title: 'Copy Response Headers',
    description: 'Copy the response headers to clipboard.',
    tags: ['Copy'],
    actionId: 'copyResponseHeaders' // NEW — needs an App handleMenu case
  },
  {
    key: 'customCertificates',
    title: 'Custom Certificates',
    description: 'Use custom root/intermediate certificates for specialized domains.',
    actionId: 'addCustomCertificates'
  },
  {
    key: 'customColumns',
    title: 'Custom Columns',
    description: 'Customize columns in the session list to display headers or fields.',
    actionId: 'customizeColumns'
  },
  {
    key: 'customPreviewerTab',
    title: 'Custom Previewer Tab',
    description: 'Add custom tabs to the response previewer for specialized formats.',
    actionId: 'customizePreviewerTab'
  },
  {
    key: 'diffView',
    title: 'Diff View',
    description: 'Compare HTTP requests/responses side-by-side to spot differences.',
    tags: ['Debugging Tools'],
    actionId: 'diff'
  },
  {
    key: 'editAndRepeat',
    title: 'Edit and Repeat',
    description: 'Edit and repeat the selected request.',
    actionId: 'editAndRepeat' // NEW — needs an App handleMenu case
  },
  {
    key: 'exportAsHar',
    title: 'Export as HAR',
    description: 'Export the selected requests to a HAR file.',
    tags: ['Export'],
    actionId: 'exportHar'
  },
  {
    key: 'exportAsProxymanLog',
    title: 'Export as Proxyman Log',
    description: 'Export requests as Proxyman Log for sharing or replay.',
    tags: ['Export'],
    actionId: 'saveSession' // same capability in this fork (session log export)
  },
  {
    key: 'exportRawRequestResponse',
    title: 'Export Raw Request/Response',
    description: 'Export raw HTTP messages for low-level inspection.',
    tags: ['Export'],
    actionId: 'exportRawRequestResponse' // NEW — needs an App handleMenu case
  },
  {
    key: 'externalProxy',
    title: 'External Proxy',
    description: 'Chain traffic to an external HTTP/HTTPS/SOCKS proxy from Proxyman.',
    actionId: 'externalProxy'
  },
  {
    key: 'factoryReset',
    title: 'Factory Reset',
    description: 'Reset Proxyman to defaults. Removes data and custom settings.',
    tags: ['Reset'],
    docsUrl: `${DOCS}/` // capability not implemented — docs fallback
  },
  {
    key: 'firefox',
    title: 'Firefox',
    description: 'Capture HTTP/HTTPS from Firefox with a new profile.',
    tags: ['Web Browser', 'Setup Guide'],
    docsUrl: `${DOCS}/debug-devices/firefox`
  },
  {
    key: 'flutter',
    title: 'Flutter',
    description: 'Capture HTTPS from Flutter apps on iOS/Android simulators and devices.',
    tags: ['Setup Guide', 'Frontend'],
    docsUrl: `${DOCS}/debug-devices/flutter`
  },
  {
    key: 'golang',
    title: 'Golang',
    description: 'Capture Golang traffic. Works with net/http, fasthttp, resty, and more.',
    tags: ['Setup Guide', 'Backend'],
    docsUrl: `${DOCS}/debug-devices/golang`
  },
  {
    key: 'googleChrome',
    title: 'Google Chrome',
    description: 'Capture HTTP/HTTPS from Google Chrome with a new profile.',
    tags: ['Web Browser', 'Setup Guide'],
    docsUrl: `${DOCS}/automatic-setup/automatic-setup`
  },
  {
    key: 'iosDevice',
    title: 'iOS Device',
    description:
      'Capture HTTP/HTTPS from your iPhone. Setup guide for Proxyman to physical iOS Devices. Support iPhone/iPad/tvOS/VisionOS',
    tags: ['Setup Guide'],
    docsUrl: `${DOCS}/debug-devices/ios-device`
  },
  {
    key: 'manualSetup',
    title: 'Manual Setup',
    description: 'Manual setup for NodeJS, Python, and Ruby to capture HTTPS quickly.',
    tags: ['Setup Guide', 'Backend'],
    docsUrl: `${DOCS}/automatic-setup/manual-setup`
  },
  {
    key: 'mapLocal',
    title: 'Map Local',
    description: 'Map a local file (MOCK) or directory as HTTP responses for selected requests.',
    tags: ['Debugging Tools'],
    actionId: 'mapLocal'
  },
  {
    key: 'microsoftEdge',
    title: 'Microsoft Edge',
    description: 'Capture HTTP/HTTPS from Microsoft Edge with a new profile.',
    tags: ['Web Browser', 'Setup Guide'],
    docsUrl: `${DOCS}/automatic-setup/automatic-setup`
  },
  {
    key: 'networkConditions',
    title: 'Network Conditions',
    description: 'Simulate slow/unstable networks, throttling, and latency profiles.',
    tags: ['Debugging Tools'],
    actionId: 'networkConditions'
  },
  {
    key: 'nodejs',
    title: 'NodeJS',
    description: 'Capture NodeJS traffic. Works with Axios, Got, Fetch, Node-Fetch, and more.',
    tags: ['Setup Guide', 'Backend'],
    docsUrl: `${DOCS}/debug-devices/nodejs`
  },
  {
    key: 'openFilter',
    title: 'Open Filter',
    description: 'Open the filter UI to quickly narrow session results.',
    actionId: 'filter'
  },
  {
    key: 'proxymanDocumentation',
    title: 'Proxyman Documentation',
    description: 'Explore guides, tutorials, and references for all Proxyman features.',
    docsUrl: `${DOCS}/`
  },
  {
    key: 'python',
    title: 'Python',
    description: 'Capture Python traffic. Works with http, https, aiohttp, requests, and more.',
    tags: ['Setup Guide', 'Backend'],
    docsUrl: `${DOCS}/debug-devices/python`
  },
  {
    key: 'reactNative',
    title: 'React Native',
    description: 'Capture HTTPS from React Native iOS/Android apps and emulators.',
    tags: ['Setup Guide', 'Frontend'],
    docsUrl: `${DOCS}/debug-devices/react-native`
  },
  {
    key: 'repeat',
    title: 'Repeat',
    description: 'Repeat the selected request.',
    actionId: 'repeat' // NEW — needs an App handleMenu case
  },
  {
    key: 'resetCertificate',
    title: 'Reset Certificate',
    description: 'Remove the Proxyman root certificate from System Keychain.',
    tags: ['Reset'],
    actionId: 'certRemove'
  },
  {
    key: 'reverseProxy',
    title: 'Reverse Proxy',
    description: 'Forward a local port to a remote HTTP or HTTPS server and capture its traffic.',
    actionId: 'reverseProxy'
  },
  {
    key: 'ruby',
    title: 'Ruby',
    description: 'Capture Ruby traffic. Works with http, net/http, net/https, Faraday, and more.',
    tags: ['Setup Guide', 'Backend'],
    docsUrl: `${DOCS}/debug-devices/ruby`
  },
  {
    key: 'saveRequest',
    title: 'Save Request',
    description: 'Save the selected request to a file.',
    tags: ['Export'],
    actionId: 'saveRequest' // NEW — needs an App handleMenu case
  },
  {
    key: 'scripting',
    title: 'Scripting',
    description: 'Use JavaScript to modify requests/responses, add-ons, and automations.',
    tags: ['Debugging Tools'],
    actionId: 'scripting'
  },
  {
    key: 'settings',
    title: 'Settings',
    description: 'Open Proxyman Settings to configure proxy, SSL, tools, and more.',
    actionId: 'settings'
  },
  {
    key: 'socksProxy',
    title: 'SOCKS Proxy',
    description: 'Open SOCKS Proxy Settings.',
    actionId: 'socksProxySettings'
  },
  {
    key: 'sslProxyingList',
    title: 'SSL Proxying List',
    description: 'Enable HTTPS decryption for selected hosts/regex to inspect payloads.',
    tags: ['Debugging Tools'],
    actionId: 'sslProxyingList'
  },
  {
    key: 'terminal',
    title: 'Terminal',
    description: 'Capture HTTP/HTTPS from Terminal. Works with cURL, Python, Ruby, Golang, and more.',
    tags: ['Setup Guide', 'Backend'],
    docsUrl: `${DOCS}/command-line`
  },
  {
    key: 'tlsKeyLogging',
    title: 'TLS Key Logging',
    description: 'Record TLS session keys for Wireshark decryption and analysis.',
    tags: ['Debugging Tools'],
    actionId: 'tlsKeyLogging'
  },
  {
    key: 'toggleAllowList',
    title: 'Toggle Allow List',
    description: 'Enable/disable Allow List Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleAllowList' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleBlockList',
    title: 'Toggle Block List',
    description: 'Enable/disable Block List Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleBlockList' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleBreakpointTool',
    title: 'Toggle Breakpoint Tool',
    description: 'Enable/disable Breakpoint Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleBreakpointTool' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleExternalProxy',
    title: 'Toggle External Proxy',
    description: 'Enable/disable External Proxy Tool.',
    tags: ['Debugging Tools'],
    actionId: 'useExternalProxy' // existing App id
  },
  {
    key: 'toggleMapLocal',
    title: 'Toggle Map Local',
    description: 'Enable/disable Map Local Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleMapLocal' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleNoCaching',
    title: 'Toggle No Caching',
    description: 'Enable/disable No Caching Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleNoCaching' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleRecording',
    title: 'Toggle Recording',
    description: 'Start/stop recording HTTP sessions.',
    actionId: 'toggleRecording'
  },
  {
    key: 'toggleReverseProxy',
    title: 'Toggle Reverse Proxy',
    description: 'Enable/disable Reverse Proxy Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleReverseProxy' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleScripting',
    title: 'Toggle Scripting',
    description: 'Enable/disable Scripting Tool.',
    tags: ['Debugging Tools'],
    actionId: 'scriptingToggle' // existing App id
  },
  {
    key: 'toggleSocksProxy',
    title: 'Toggle SOCKS Proxy',
    description: 'Enable/disable SOCKS Proxy Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleSocksProxy' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'toggleSslProxyingListTool',
    title: 'Toggle SSL Proxying List Tool',
    description: 'Enable/disable SSL Proxying List Tool.',
    tags: ['Debugging Tools'],
    actionId: 'toggleSslProxyingListTool' // NEW — needs an App handleMenu case (toolToggles)
  },
  {
    key: 'vpnCompatibility',
    title: 'VPN Compatibility',
    description: 'Notes on using Proxyman alongside VPN apps and possible limitations.',
    tags: ['Setup Guide'],
    docsUrl: `${DOCS}/troubleshooting/proxyman-does-not-work-with-vpn-apps`
  }
]

/** Split `text` on case-insensitive `query` occurrences, wrapping hits in <mark>. */
function Highlight({ text, query }: { text: string; query: string }): React.JSX.Element {
  const q = query.trim().toLowerCase()
  if (!q) return <>{text}</>
  const nodes: React.ReactNode[] = []
  let rest = text
  let k = 0
  let at = rest.toLowerCase().indexOf(q)
  while (at >= 0) {
    if (at > 0) nodes.push(rest.slice(0, at))
    nodes.push(<mark key={k++}>{rest.slice(at, at + q.length)}</mark>)
    rest = rest.slice(at + q.length)
    at = rest.toLowerCase().indexOf(q)
  }
  if (rest.length > 0) nodes.push(rest)
  return <>{nodes}</>
}

const PRIORITY = ['iosDevice','iosDevices','androidDevices','androidEmulators','terminal','nodejs','nodeJs','golang','python','ruby','mapLocal','reverseProxy','breakpointRules']
function commandTags(command: Command): CmdTag[] {
  const platform: CmdTag[] = /ios/i.test(command.key) ? ['iOS'] : /android/i.test(command.key) ? ['Android'] : /nodejs/i.test(command.key) ? ['NodeJS'] : []
  return [...new Set([...platform,...(command.tags ?? [])])]
}
function commandIcon(command: Command) {
  if (/ios|android/i.test(command.key)) return PhoneRegular
  if (/map|folder/i.test(command.key)) return FolderRegular
  if (/terminal|node|golang|python|ruby|script/i.test(command.key)) return CodeRegular
  if (/browser|chrome|brave|firefox|edge/i.test(command.key)) return GlobeRegular
  if (/access|ssl|cert|block|allow/i.test(command.key)) return ShieldRegular
  if (/settings|custom/i.test(command.key)) return SettingsRegular
  if (/diff|repeat|compose/i.test(command.key)) return ArrowSwapRegular
  return LaptopRegular
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose(): void }): React.JSX.Element | null {
  const [favorites, setFavorites] = useState<string[]>(() => { try { const value=JSON.parse(localStorage.getItem('opx-command-favorites') ?? '[]'); return Array.isArray(value) ? value.filter(key => typeof key === 'string' && COMMANDS.some(command => command.key === key)) : [] } catch { return [] } })
  const toggleFavorite = (key: string): void => { setFavorites(prev => { const next = prev.includes(key) ? prev.filter(value => value !== key) : [...prev,key]; try {localStorage.setItem('opx-command-favorites',JSON.stringify(next))} catch { /* Session favorites remain usable. */ } return next }); setIndex(0) }
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState<CmdTag | null>(null)
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const activeRef = useRef<HTMLDivElement>(null)

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    return COMMANDS.filter((c) => {
      if (tag && !commandTags(c).includes(tag)) return false
      if (!q) return true
      const haystack = `${c.title} ${c.description} ${commandTags(c).join(' ')}`.toLowerCase()
      return haystack.includes(q)
    }).sort((a,b) => { const favorite = Number(favorites.includes(b.key))-Number(favorites.includes(a.key)); if (favorite) return favorite; if (q) return Number(!a.title.toLowerCase().startsWith(q))-Number(!b.title.toLowerCase().startsWith(q)); const rank = (key: string): number => { const i=PRIORITY.indexOf(key); return i < 0 ? 1000 : i }; return rank(a.key)-rank(b.key) })
  }, [query, tag, favorites])

  useEffect(() => {
    if (open) {
      setQuery('')
      setTag(null)
      setIndex(0)
      setTimeout(() => inputRef.current?.focus(), 30)
    }
  }, [open])

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [index, results.length])

  if (!open) return null

  const run = (c: Command): void => {
    onClose()
    if (c.docsUrl) {
      void api.shellOpenExternal(c.docsUrl).catch(() => undefined)
    } else if (c.actionId) {
      window.dispatchEvent(new CustomEvent('palette-command', { detail: c.actionId }))
    }
  }

  return (
    <div className="palette-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette-box" role="dialog" aria-label="Command Palette">
        <div className="palette-search"><SearchRegular />
        <input
          ref={inputRef}
          className="palette-input"
          id="commandPaletteSearchInput"
          aria-label="Search commands" role="combobox" aria-expanded="true" aria-controls="command-results" aria-activedescendant={results[index] ? `command-${results[index].key}` : undefined}
          placeholder="Search services, tools, tags..."
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            else if (e.key === 'Enter' && results[index]) run(results[index])
            else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setIndex((i) => Math.min(results.length - 1, i + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex((i) => Math.max(0, i - 1))
            }
          }}
        />
        </div>
        <div className="palette-tags" role="toolbar" aria-label="Filter tags">
          {FILTER_TAGS.map((t) => (
            <button
              key={t}
              className={'palette-tag' + (tag === t ? ' active' : '')}
              onClick={() => {
                setTag((cur) => (cur === t ? null : t))
                setIndex(0)
              }}
            >
              {t}
            </button>
          ))}
        </div>
        <div className="palette-list" id="command-results" role="listbox" aria-label="Commands">
          {results.length === 0 && (
            <div className="palette-empty">
              <div className="palette-empty-title">No matches found</div>
              <div className="palette-empty-sub">Try another name, category, or fewer filters.</div>
            </div>
          )}
          {results.map((c, i) => { const Icon = commandIcon(c); return <div key={c.key} id={`command-${c.key}`} ref={i === index ? activeRef : undefined} className={'palette-item' + (i === index ? ' active' : '')} role="option" aria-selected={i === index} onMouseEnter={() => setIndex(i)} onClick={() => run(c)}>
            <span className={'palette-item-icon palette-icon-' + (c.key.length % 6)}><Icon /></span>
            <div className="palette-item-content"><span className="palette-item-title"><Highlight text={c.title} query={query} /></span><span className="palette-item-desc"><Highlight text={c.description} query={query} /></span><div className="palette-item-tags">{commandTags(c).map(value => <span key={value}>{value}</span>)}</div></div>
            <button type="button" className="palette-favorite" aria-label={`${favorites.includes(c.key) ? 'Unfavorite' : 'Favorite'} ${c.title}`} aria-pressed={favorites.includes(c.key)} onClick={event => {event.stopPropagation();toggleFavorite(c.key)}}>{favorites.includes(c.key) ? <StarFilled /> : <StarRegular />}</button>
          </div> })}
        </div>
        <div className="palette-footer">
          <span>You can always open this with</span>
          <kbd>Ctrl+Alt+P</kbd>
          <span>or the Toolbar button</span>
          <kbd>Dismiss (ESC)</kbd>
        </div>
      </div>
    </div>
  )
}
