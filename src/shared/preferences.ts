import type { AppSettings } from './protocol'

export const PREFERENCE_DEFAULTS = {
  mcpEnabled:true,mcpRedact:true,captureStorageEnabled:true,captureDiskLimitMiB:4096,captureMaxTransactions:100000,capturePreviewKiB:256,
  contentLayout: 'horizontal', truncationStyle: 'tail', stayOnTop: false,
  showQuitAlert: false, restorePreviousProxy: true, use24HourTime: true,
  displayFullTime: false, autoCleanupMemory: true, showResourceUsage: true,
  showUpdateNotification: true, appendToolHeaders: true, curlShell: 'bash',
  curlIncludeProxy: false, requestTimeoutSeconds: 30, mapLocalDirectory: '', mapLocalDelayMs: 0,
  leafCertificateValidityDays: 1095,
  outboundProxy: { enabled: false, protocol: 'http', host: '', port: 8080, authentication: false, username: '', password: '' }
} satisfies Partial<AppSettings>

export function validProxyHost(host: string): boolean {
  if (!host || /[\s/@?#]/.test(host)) return false
  try { const u = new URL(`http://${host}:8080`); return u.hostname.length > 0 && u.port === '8080' } catch { return false }
}

export function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function formatTimestamp(ts: number, settings: Pick<AppSettings, 'use24HourTime' | 'displayFullTime'>): string {
  const date = new Date(ts)
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: settings.use24HourTime === false }
  if (settings.displayFullTime) Object.assign(options, { year: 'numeric', month: '2-digit', day: '2-digit', timeZoneName: 'short' })
  return date.toLocaleString(undefined, options)
}
