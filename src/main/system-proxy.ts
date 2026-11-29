// Windows system proxy control via WinINET registry (HKCU Internet Settings).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { formatHost } from '../shared/url'

const exec = promisify(execFile)

const INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

export interface SavedProxyState {
  proxyEnable: string
  proxyServer: string
  proxyOverride: string
  autoConfigUrl?: string
}

function regAdd(valueName: string, type: 'REG_DWORD' | 'REG_SZ', data: string): Promise<void> {
  return exec('reg', ['add', INTERNET_SETTINGS_KEY, '/v', valueName, '/t', type, '/d', data, '/f']).then(() => undefined)
}

async function regQuery(strict = false): Promise<Record<string, string>> {
  try {
    const { stdout } = await exec('reg', ['query', INTERNET_SETTINGS_KEY])
    const out: Record<string, string> = {}
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s+(\S+)\s+REG_(DWORD|SZ)\s+(.*)$/.exec(line)
      if (m) out[m[1]] = m[3].trim()
    }
    return out
  } catch (error) {
    if (strict) throw error
    return {}
  }
}

/** Notify WinINET that settings changed so running apps pick them up. */
async function notifySettingsChanged(): Promise<void> {
  const script = `
$sig = '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'
$type = Add-Type -MemberDefinition $sig -Name WinINetNotify -Namespace Proxy -PassThru
$type::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
$type::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
`
  try {
    await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15000 })
  } catch {
    // refresh is best-effort; Chrome/Edge poll the registry anyway
  }
}

export class SystemProxyManager {
  private operations: Promise<unknown> = Promise.resolve()
  private saved: SavedProxyState | null = null
  private overridden = false
  private server = ''
  private bypass = ['<local>']

  get isOverridden(): boolean {
    return this.overridden
  }

  /** Take over the system proxy, saving the previous state. */
  override(host: string, port: number, bypassList: string[] = ['<local>']): Promise<boolean> {
    return this.serialize(() => this.overrideInternal(host, port, bypassList))
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.catch(() => undefined).then(operation)
    this.operations = task
    return task
  }

  private async overrideInternal(host: string, port: number, bypassList: string[]): Promise<boolean> {
    if (this.overridden) return true
    const current = await regQuery(true)
    this.saved = {
      proxyEnable: current['ProxyEnable'] ?? '0x0',
      proxyServer: current['ProxyServer'] ?? '',
      proxyOverride: current['ProxyOverride'] ?? '',
      autoConfigUrl: current['AutoConfigURL']
    }
    this.server = `${formatHost(host)}:${port}`
    this.bypass = bypassList.length > 0 ? bypassList : ['<local>']
    // Retain ownership as soon as mutation can begin, including on failures.
    this.overridden = true
    try {
    await regAdd('ProxyServer', 'REG_SZ', this.server)
    await regAdd('ProxyOverride', 'REG_SZ', this.bypass.join(';'))
    if (this.saved.autoConfigUrl) {
      // PAC conflicts with manual proxy; remember it and clear
      await exec('reg', ['delete', INTERNET_SETTINGS_KEY, '/v', 'AutoConfigURL', '/f'])
    }
    await regAdd('ProxyEnable', 'REG_DWORD', '0x1')
    await notifySettingsChanged()
    return true
    } catch (error) {
      try { await this.restoreInternal(true) }
      catch (rollback) { throw new Error(`System proxy takeover failed and restoration must be retried: ${String(rollback)}`, { cause: error }) }
      throw error
    }
  }

  /** Live-update the exclusion list while the override is active (Bypass Proxy List tool). */
  updateBypassList(bypassList: string[]): Promise<void> {
    return this.serialize(() => this.updateBypassInternal(bypassList))
  }

  private async updateBypassInternal(bypassList: string[]): Promise<void> {
    if (!this.overridden) {
      this.bypass = bypassList.length > 0 ? bypassList : ['<local>']
      return
    }
    this.bypass = bypassList.length > 0 ? bypassList : ['<local>']
    await regAdd('ProxyOverride', 'REG_SZ', this.bypass.join(';'))
    await notifySettingsChanged()
  }

  /** Restore the previously saved proxy state. */
  restore(restorePrevious = true): Promise<boolean> {
    return this.serialize(() => this.restoreInternal(restorePrevious))
  }

  private async restoreInternal(restorePrevious: boolean): Promise<boolean> {
    if (!this.overridden || !this.saved) return true
    await regAdd('ProxyEnable', 'REG_DWORD', '0x0')
    await regAdd('ProxyServer', 'REG_SZ', this.saved.proxyServer)
    await regAdd('ProxyOverride', 'REG_SZ', this.saved.proxyOverride)
    if (restorePrevious && this.saved.autoConfigUrl) await regAdd('AutoConfigURL', 'REG_SZ', this.saved.autoConfigUrl)
    if (restorePrevious && this.saved.proxyEnable === '0x1') await regAdd('ProxyEnable', 'REG_DWORD', '0x1')
    await notifySettingsChanged()
    this.overridden = false
    this.saved = null
    return true
  }

  /** Read current proxy state (for UI display). */
  async readCurrent(): Promise<{ enabled: boolean; server: string; override: string }> {
    const current = await regQuery()
    return {
      enabled: (current['ProxyEnable'] ?? '0x0').startsWith('0x1'),
      server: current['ProxyServer'] ?? '',
      override: current['ProxyOverride'] ?? ''
    }
  }
}
