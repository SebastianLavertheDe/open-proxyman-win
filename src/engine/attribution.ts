// Lightweight in-engine client attribution: netstat port table + tasklist names.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Socket } from 'node:net'

const exec = promisify(execFile)

/** On the accepted proxy socket the peer port belongs to the local client.
 * The listening port belongs to the proxy process; remote devices have no
 * matching process on this computer. */
export function localClientPort(socket: Pick<Socket, 'remoteAddress' | 'remotePort'>): number {
  const address = socket.remoteAddress?.replace(/^::ffff:/, '')
  return address === '::1' || address?.startsWith('127.') ? socket.remotePort ?? 0 : 0
}

export interface AttributionResult {
  processName: string
  pid: number
  executablePath?: string
  displayName?: string
}

interface PortEntry {
  pid: number
  at: number
}

export class ClientAttribution {
  private portTable = new Map<number, PortEntry>()
  private pidNames = new Map<number, string>()
  private refreshing: Promise<void> | null = null
  private lastRefresh = 0
  private warmTimer: NodeJS.Timeout | null = null

  /** Synchronous cache lookup (warm table). */
  lookup(localPort: number): AttributionResult | null {
    const entry = this.portTable.get(localPort)
    if (!entry) return null
    if (Date.now() - entry.at > 15000) return null
    const name = this.pidNames.get(entry.pid)
    return name ? { processName: name, pid: entry.pid } : null
  }

  /** Async lookup with table refresh; resolves even when cache misses. */
  async lookupAsync(localPort: number): Promise<AttributionResult | null> {
    if (!localPort) return null
    const entry = this.portTable.get(localPort)
    if (entry && Date.now() - entry.at < 15000) {
      const name = await this.nameFor(entry.pid)
      return { processName: name ?? `pid:${entry.pid}`, pid: entry.pid, ...await this.metadataFor(entry.pid) }
    }
    await this.refresh()
    const fresh = this.portTable.get(localPort)
    if (!fresh) return null
    const name = await this.nameFor(fresh.pid)
    return { processName: name ?? `pid:${fresh.pid}`, pid: fresh.pid, ...await this.metadataFor(fresh.pid) }
  }

  /** Keep the port table warm while the listener is active. */
  startWarm(intervalMs = 1200): void {
    if (this.warmTimer) return
    this.warmTimer = setInterval(() => void this.refresh(), intervalMs)
    this.warmTimer.unref?.()
    void this.refresh()
  }

  stopWarm(): void {
    if (this.warmTimer) {
      clearInterval(this.warmTimer)
      this.warmTimer = null
    }
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      try {
        const { stdout } = await exec('netstat', ['-ano', '-p', 'tcp'], {
          timeout: 8000,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024
        })
        for (const line of stdout.split(/\r?\n/)) {
          // TCP    127.0.0.1:49676    93.184.216.34:443    ESTABLISHED    2232
          const m = /^\s*TCP\s+\[?[^\s\]]*\]?:(\d+)\s+\[?[^\s\]]*\]?:(\d+)\s+\S+\s+(\d+)\s*$/i.exec(line)
          if (m) {
            const localPort = parseInt(m[1], 10)
            const pid = parseInt(m[3], 10)
            if (pid > 0) this.portTable.set(localPort, { pid, at: Date.now() })
          }
        }
        for (const [port, entry] of this.portTable) {
          if (Date.now() - entry.at > 60_000) this.portTable.delete(port)
        }
      } catch {
        // keep old table on failure
      } finally {
        this.refreshing = null
        this.lastRefresh = Date.now()
      }
    })()
    return this.refreshing
  }

  private nameCache = new Map<number, Promise<string | null>>()
  private metadataCache = new Map<number, Promise<{ executablePath?: string; displayName?: string }>>()

  private metadataFor(pid: number): Promise<{ executablePath?: string; displayName?: string }> {
    const existing = this.metadataCache.get(pid)
    if (existing) return existing
    const work = (async () => {
      if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid < 1) return {}
      try {
        const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${pid} -ErrorAction Stop; @{ executablePath=$p.Path; displayName=$p.Description } | ConvertTo-Json -Compress`], { timeout: 2000, windowsHide: true, maxBuffer: 65536 })
        const value = JSON.parse(stdout)
        return { executablePath: typeof value.executablePath === 'string' ? value.executablePath : undefined, displayName: typeof value.displayName === 'string' ? value.displayName : undefined }
      } catch { return {} }
    })()
    if (this.metadataCache.size > 500) this.metadataCache.clear()
    this.metadataCache.set(pid, work)
    return work
  }

  private async nameFor(pid: number): Promise<string | null> {
    const existing = this.nameCache.get(pid)
    if (existing) return existing
    const promise = (async () => {
      try {
        const { stdout } = await exec('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
          timeout: 8000,
          windowsHide: true
        })
        const name = /"([^"]+\.exe)"/i.exec(stdout)?.[1]?.toLowerCase() ?? null
        if (name) {
          if (this.pidNames.size > 500) this.pidNames.clear()
          this.pidNames.set(pid, name)
        }
        return name
      } catch {
        return null
      }
    })()
    this.nameCache.set(pid, promise)
    // prevent unbounded growth
    if (this.nameCache.size > 500) this.nameCache.clear()
    return promise
  }
}
