// Client attribution: map connection local port -> owning process (name/icon).
// Uses netstat/tasklist for ownership and the Windows shell for executable icons.
import { app } from 'electron'
import type { ClientInfo } from '@shared/protocol'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs'
import * as path from 'node:path'

const exec = promisify(execFile)

export interface ClientAttribution {
  processName: string
  pid: number
  displayName?: string
  icon?: string // base64 png
}

interface PortEntry {
  pid: number
  at: number
}

interface ProcessInfo {
  processName: string
  displayName?: string
  executablePath?: string
  icon?: string
  iconLoading?: boolean
}

export class ClientScanner {
  private portTable = new Map<number, PortEntry>()
  private processCache = new Map<number, ProcessInfo>()
  private lastTableRefresh = 0
  private refreshPromise: Promise<void> | null = null
  private iconDir: string
  private inflight = new Set<number>()
  private observedClients = new Set<string>()
  private discoveryQueue: Array<() => Promise<void>> = []
  private activeDiscoveries = 0

  constructor(private dataDir: string, private onClientsChanged: () => void = () => {}) {
    this.iconDir = path.join(dataDir, 'icons')
    fs.mkdirSync(this.iconDir, { recursive: true })
  }

  /** Discover metadata from captured traffic, including engine pid: fallbacks.
   * Deduplicate per process and bound native lookups during traffic bursts. */
  observeClients(clients: ClientInfo[]): void {
    for (const client of clients) {
      const name = client.processName?.toLowerCase() ?? ''
      const pid = client.pid ?? (/^pid:(\d+)$/.test(name) ? Number(name.slice(4)) : undefined)
      const validPid = Number.isInteger(pid) && Number(pid) > 0
      if (!validPid && !name.endsWith('.exe')) continue
      const key = validPid ? `pid:${pid}` : name
      if (this.observedClients.has(key)) continue
      this.observedClients.add(key)
      this.discoveryQueue.push(async () => {
        try {
          let processId = validPid ? pid : undefined
          if (!processId) {
            const { stdout } = await exec('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'], { timeout: 8000, windowsHide: true })
            processId = Number(/^"[^"\r\n]+","(\d+)"/m.exec(stdout)?.[1]) || undefined
          }
          if (processId) {
            const info = await this.processInfo(processId)
            if (info) await this.enrichWithIcon(processId, info.processName, info)
          }
        } catch { /* exited/protected processes keep the generic app icon */ }
      })
    }
    this.drainDiscoveries()
  }

  private drainDiscoveries(): void {
    while (this.activeDiscoveries < 3 && this.discoveryQueue.length) {
      const task = this.discoveryQueue.shift()!
      this.activeDiscoveries++
      void task().finally(() => { this.activeDiscoveries--; this.drainDiscoveries() })
    }
  }

  /** Look up the owning process for a local connection. */
  async attribute(localPort: number): Promise<ClientAttribution | null> {
    const pid = await this.lookupPid(localPort)
    if (!pid) return null
    const info = await this.processInfo(pid)
    if (!info) return { processName: `pid:${pid}`, pid }
    void this.enrichWithIcon(pid, info.processName, info)
    return {
      processName: info.processName,
      pid,
      displayName: info.displayName,
      icon: info.icon
    }
  }

  private async lookupPid(localPort: number): Promise<number | null> {
    const cached = this.portTable.get(localPort)
    const now = Date.now()
    if (cached && now - cached.at < 4000) return cached.pid
    await this.refreshTable()
    const fresh = this.portTable.get(localPort)
    return fresh?.pid ?? null
  }

  private async refreshTable(): Promise<void> {
    const now = Date.now()
    if (now - this.lastTableRefresh < 300 && !this.refreshPromise) return
    if (this.refreshPromise) {
      await this.refreshPromise
      return
    }
    this.lastTableRefresh = now
    this.refreshPromise = (async () => {
      try {
        const { stdout } = await exec('netstat', ['-ano', '-p', 'tcp'], { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
        for (const line of stdout.split(/\r?\n/)) {
          const m = /^\s*TCP\s+\S*?:(\d+)\s+\S+:(\d+)\s+\S+\s+(\d+)\s*$/i.exec(line)
          if (m) {
            const localPort = parseInt(m[1], 10)
            const pid = parseInt(m[3], 10)
            if (pid > 0) this.portTable.set(localPort, { pid, at: Date.now() })
          }
        }
        // prune stale
        for (const [port, entry] of this.portTable) {
          if (Date.now() - entry.at > 30_000) this.portTable.delete(port)
        }
      } catch {
        // netstat failed; keep old table
      } finally {
        this.refreshPromise = null
      }
    })()
    await this.refreshPromise
  }

  private async processInfo(pid: number): Promise<ProcessInfo | null> {
    const cached = this.processCache.get(pid)
    if (cached) return cached
    if (this.inflight.has(pid)) return null
    this.inflight.add(pid)
    try {
      const { stdout } = await exec('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 8000, windowsHide: true })
      const name = /"([^"]+\.exe)"/i.exec(stdout)?.[1]
      if (!name) return null
      const info: ProcessInfo = { processName: name.toLowerCase() }
      this.processCache.set(pid, info)
      this.onClientsChanged()
      return info
    } catch {
      return null
    } finally {
      this.inflight.delete(pid)
    }
  }

  private async enrichWithIcon(pid: number, exeName: string, info: ProcessInfo): Promise<void> {
    if (info.iconLoading || info.icon) return
    info.iconLoading = true
    const iconCachePath = path.join(this.iconDir, exeName.replace(/[^\w.-]/g, '_') + '.png')
    try {
      const script = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$process = Get-Process -Id ${pid} -ErrorAction Stop
$executable = $process.Path
if ($executable) {
  [pscustomobject]@{ path = $executable; description = (Get-Item -LiteralPath $executable).VersionInfo.FileDescription } | ConvertTo-Json -Compress
}
`
      const { stdout } = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15000, windowsHide: true })
      const metadata = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) as { path?: string; description?: string }
      info.executablePath = metadata.path
      info.displayName = metadata.description || undefined
      if (metadata.path) {
        const icon = await app.getFileIcon(metadata.path, { size: 'small' })
        if (!icon.isEmpty()) {
          const png = icon.toPNG()
          info.icon = png.toString('base64')
          fs.writeFileSync(iconCachePath, png)
        }
      }
    } catch {
      // icon extraction is best-effort
    } finally {
      info.iconLoading = false
      this.onClientsChanged()
    }
  }

  /** Known client processes for the Apps sidebar. */
  async details(processName: string): Promise<{ processName: string; pid?: number; displayName?: string; executablePath?: string } | null> {
    const entry = [...this.processCache.entries()].find(([pid, info]) => info.processName.toLowerCase() === processName.toLowerCase() || processName === `pid:${pid}`)
    if (!entry) return null
    const [pid, info] = entry
    const result = { processName: info.processName, pid, displayName: info.displayName, executablePath: info.executablePath }
    if (result.executablePath) return result
    try {
      const { stdout } = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).Path`], { timeout: 5000, windowsHide: true })
      result.executablePath = stdout.trim() || undefined
    } catch { /* exited or protected process */ }
    return result
  }

  knownClients(): { pid: number; processName: string; displayName?: string; icon?: string }[] {
    return [...this.processCache.entries()].map(([pid, v]) => ({
      pid,
      processName: v.processName,
      displayName: v.displayName,
      icon: v.icon
    }))
  }
}
