import { describe, expect, it, vi } from 'vitest'
const calls = vi.hoisted(() => [] as string[])
vi.mock('node:child_process', () => ({
  execFile: (file: string, _args: string[], _options: unknown, callback: (error: unknown, output: unknown) => void) => {
    calls.push(file)
    callback(null, { stdout: file === 'netstat'
      ? '  TCP    127.0.0.1:9090    127.0.0.1:54321    ESTABLISHED    111\r\n  TCP    127.0.0.1:54321    127.0.0.1:9090    ESTABLISHED    222\r\n'
      : '"chrome.exe","222","Console","1","50,000 K"\r\n', stderr: '' })
  }
}))
import { ClientAttribution, localClientPort } from '../../src/engine/attribution'

describe('local request process ownership', () => {
  it('uses the client endpoint instead of the proxy listener and keeps the resolved name warm', async () => {
    const attribution = new ClientAttribution()
    const port = localClientPort({ remoteAddress: '::ffff:127.0.0.1', remotePort: 54321 })
    expect(port).toBe(54321)
    expect(attribution.lookup(port)).toBeNull()
    expect(await attribution.lookupAsync(port)).toEqual({ pid: 222, processName: 'chrome.exe' })
    expect(attribution.lookup(port)).toEqual({ pid: 222, processName: 'chrome.exe' })
    expect(calls.filter(file => file === 'tasklist')).toHaveLength(1)
  })
  it('keeps remote-device connections unassigned to local processes', async () => {
    expect(localClientPort({ remoteAddress: '192.168.1.2', remotePort: 54321 })).toBe(0)
    expect(localClientPort({ remoteAddress: '::1', remotePort: 54321 })).toBe(54321)
    expect(await new ClientAttribution().lookupAsync(0)).toBeNull()
  })
})
