import { androidDevices, androidAction } from './android-adb'
import { availablePort } from '../shared/available-port'
import { execFile } from 'node:child_process'
import { app, ipcMain } from 'electron'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ComposeWebSocket } from './ws-compose'
import { resolvePac } from './pac-resolver'
import { outboundRequest } from './outbound-request'
import type { AppSettings } from '../shared/protocol'
import type { Rules } from '../shared/protocol'

export function registerP2Ipc(settings: () => AppSettings | null, rules: () => Rules | null, certificate: () => string, resetScripts: () => Promise<unknown>): () => void {
  ipcMain.handle('proxy:availablePort', (_event, port: number, host?: string) => availablePort(port, host))
  ipcMain.handle('scripting:resetState', async () => { const result = await resetScripts() as {ok:boolean;error?:string}; if(!result?.ok) throw Error(result?.error ?? 'Script state reset failed'); return { ok: true } })
  const adb = (args: string[]): Promise<string> => new Promise((resolve, reject) => execFile(settings()?.adbPath || 'adb', args, { windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => error ? reject(new Error((stderr || error.message).trim())) : resolve(stdout.trim())))
  ipcMain.handle('android:devices', () => androidDevices(adb))
  ipcMain.handle('android:action', (_event, id: string, action: string, host?: string, port?: number) => androidAction(adb, certificate, id, action, host, port, { stateDirectory: path.join(app.getPath('userData'), 'storage', 'android') }))
  ipcMain.handle('privacy:report', async (_event, kind: string, message?: string) => {
    const config = settings()
    if (!config?.telemetryEndpoint || (kind === 'analytics' ? config.analyticsEnabled !== true : kind === 'crash' ? config.crashReportsEnabled !== true : true)) return { sent: false }
    const payload = { kind, version: app.getVersion(), platform: process.platform, ...(kind === 'crash' ? { message: String(message ?? 'Error').replace(/[^a-zA-Z]/g, '').slice(0, 64) } : { event: 'application_start' }) }
    const result = await outboundRequest(config.telemetryEndpoint, config.outboundProxy, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    if (result.status < 200 || result.status >= 300) throw new Error(`Reporting failed: HTTP ${result.status}`)
    return { sent: true }
  })
  const sockets = new Map<string, ComposeWebSocket>()
  const owners = new Set<number>()
  ipcMain.handle('compose:wsOpen', async (event, input: { id: string; url: string; headers: { name: string; value: string }[] }) => {
    const webContents = event.sender
    const key = `${event.sender.id}:${input.id}`; sockets.get(key)?.close()
    const client = new ComposeWebSocket(input.id, message => { if (sockets.get(key) !== client) return; if (!webContents.isDestroyed()) webContents.send('compose:ws', message); if (message.type === 'closed') sockets.delete(key) })
    sockets.set(key, client)
    if (!owners.has(webContents.id)) { const owner = webContents.id; owners.add(owner); webContents.once('destroyed', () => { owners.delete(owner); for(const [id,socket] of sockets) if(id.startsWith(owner + ':')) { socket.close(); sockets.delete(id) } }) }
    try { await client.open(input.url, input.headers, rules()?.externalProxy, resolvePac); return { ok: true } }
    catch (error) { client.close(); sockets.delete(key); throw error }
  })
  ipcMain.handle('compose:wsSend', (event, id: string, data: string, opcode: number) => { const client = sockets.get(`${event.sender.id}:${id}`); if (!client) throw new Error('WebSocket is not connected'); client.send(data, opcode) })
  ipcMain.handle('compose:wsClose', (event, id: string) => { const key = `${event.sender.id}:${id}`; sockets.get(key)?.close(); sockets.delete(key) })
  ipcMain.handle('updates:check', async () => {
    const url = settings()?.updateManifestUrl?.trim()
    if (!url) return { status: 'unconfigured', message: 'No update server configured. Set an update manifest URL in Settings > Advanced.' }
    const response = await outboundRequest(url, settings()?.outboundProxy)
    if (response.status < 200 || response.status >= 300) throw new Error(`Update check failed: HTTP ${response.status}`)
    const manifest = JSON.parse(response.body) as { version?: string; url?: string; notes?: string }
    if (!manifest.version || !/^\d+\.\d+\.\d+/.test(manifest.version)) throw new Error('Invalid update manifest')
    const a = manifest.version.split(/[.-]/).slice(0, 3).map(Number), b = app.getVersion().split(/[.-]/).slice(0, 3).map(Number)
    const available = a.some((n, i) => n > (b[i] ?? 0) && a.slice(0, i).every((v, j) => v === (b[j] ?? 0)))
    return { status: available ? 'available' : 'current', ...manifest }
  })
  ipcMain.handle('logs:read', async () => {
    const files = await fs.readdir(app.getPath('logs')).catch(() => [] as string[])
    const logs = await Promise.all(files.filter(file => /\.(log|txt)$/.test(file)).slice(-5).map(async file => `${file}\n${(await fs.readFile(path.join(app.getPath('logs'), file), 'utf8')).slice(-200000)}`))
    return logs.join('\n\n') || 'No application log files are available.'
  })
  return () => { for (const socket of sockets.values()) socket.close(); sockets.clear() }
}
