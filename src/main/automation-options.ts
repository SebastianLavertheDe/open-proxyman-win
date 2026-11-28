import type { AppSettings } from '../shared/protocol'
import { PREFERENCE_DEFAULTS } from '../shared/preferences'
import * as path from 'node:path'

export function parseAutomationOptions(argv: string[]): { headless: boolean; ownerPid?: number; userData?: string } {
  const pidArgument = argv.find(value => value.startsWith('--owner-pid='))?.slice('--owner-pid='.length)
  const ownerPid = pidArgument === undefined ? undefined : Number(pidArgument)
  if (ownerPid !== undefined && (!Number.isSafeInteger(ownerPid) || ownerPid < 1)) throw Error('--owner-pid must be a positive process ID')
  const directoryIndex = argv.indexOf('--user-data-dir'), userData = directoryIndex < 0 ? undefined : argv[directoryIndex + 1]
  if (directoryIndex >= 0 && (!userData || !path.isAbsolute(userData))) throw Error('--user-data-dir requires an absolute directory')
  return { headless: argv.includes('--headless'), ownerPid, userData }
}

/** Main owns defaults even when no renderer exists to initialize the engine. */
export function automationSettings(saved?: Partial<AppSettings>): AppSettings {
  return { ...PREFERENCE_DEFAULTS, listenHost: '127.0.0.1', listenPort: 9090, autoOverrideSystemProxy: true, lanProxyEnabled: false, lanAllowedIps: [], bodySizeLimit: 8 * 1024 * 1024, autoSelectLatest: false, theme: 'light', keepCommentsOnClear: true, showConnectTunnels: true, fonts: { ui: 'Segoe UI', mono: 'Consolas' }, columns: ['id', 'url', 'client', 'method', 'status', 'time', 'duration', 'request', 'response', 'ssl', 'edited', 'tools', 'comment'], tlsKeyLogEnabled: false, autoStartRecording: false, mcpEnabled: true, mcpRedact: true, ...saved }
}
