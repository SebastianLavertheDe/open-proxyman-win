import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const native = vi.hoisted(() => ({ getFileIcon: vi.fn(), calls: [] as Array<{ file: string; args: string[] }>, protectedProcess: false }))
vi.mock('electron', () => ({ app: { getFileIcon: native.getFileIcon } }))
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], _options: unknown, callback: (error: unknown, output?: unknown) => void) => {
    native.calls.push({ file, args })
    if (file === 'tasklist') {
      const pid = /PID eq (\d+)/.exec(args[1])?.[1] ?? '42'
      callback(null, { stdout: `"chrome.exe","${pid}","Console","1","50,000 K"\r\n`, stderr: '' })
    } else if (native.protectedProcess) callback(new Error('Access denied'))
    else {
      const pid = /Get-Process -Id (\d+)/.exec(args.at(-1)!)?.[1]
      callback(null, { stdout: JSON.stringify({ path: `D:\\apps\\chrome-${pid}.exe`, description: 'Google Chrome 中文' }), stderr: '' })
    }
  }
}))
import { ClientScanner } from '../../src/main/client-scanner'

let directory: string
const image = { isEmpty: () => false, toPNG: () => Buffer.from('native-png') }
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-client-scanner-'))
  native.calls.length = 0
  native.protectedProcess = false
  native.getFileIcon.mockReset().mockResolvedValue(image)
})
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

describe('live application metadata', () => {
  it('resolves pid fallback rows once and publishes the native app icon asynchronously', async () => {
    const changed = vi.fn()
    const scanner = new ClientScanner(directory, changed)
    scanner.observeClients(Array.from({ length: 100 }, () => ({ processName: 'pid:42' })))
    await vi.waitFor(() => expect(scanner.knownClients()[0]?.icon).toBe(Buffer.from('native-png').toString('base64')))
    expect(scanner.knownClients()[0]).toMatchObject({ pid: 42, processName: 'chrome.exe', displayName: 'Google Chrome 中文' })
    expect(native.calls.filter(call => call.file === 'tasklist')).toHaveLength(1)
    expect(native.getFileIcon).toHaveBeenCalledExactlyOnceWith('D:\\apps\\chrome-42.exe', { size: 'small' })
    expect(changed.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(await scanner.details('pid:42')).toMatchObject({ executablePath: 'D:\\apps\\chrome-42.exe' })
  })

  it('discovers clients whose captured rows contain only a process name', async () => {
    const scanner = new ClientScanner(directory)
    scanner.observeClients([{ processName: 'CHROME.EXE' }])
    await vi.waitFor(() => expect(scanner.knownClients()[0]?.icon).toBeTruthy())
    expect(native.calls[0].args).toContain('IMAGENAME eq chrome.exe')
    expect(scanner.knownClients()[0]?.pid).toBe(42)
  })

  it('bounds simultaneous icon discovery during a burst of new processes', async () => {
    const releases: Array<() => void> = []
    native.getFileIcon.mockImplementation(() => new Promise(resolve => releases.push(() => resolve(image))))
    const scanner = new ClientScanner(directory)
    scanner.observeClients(Array.from({ length: 6 }, (_, i) => ({ pid: i + 100, processName: 'chrome.exe' })))
    await vi.waitFor(() => expect(releases).toHaveLength(3))
    expect(native.getFileIcon).toHaveBeenCalledTimes(3)
    releases.splice(0).forEach(release => release())
    await vi.waitFor(() => expect(releases).toHaveLength(3))
    releases.splice(0).forEach(release => release())
    await vi.waitFor(() => expect(scanner.knownClients().filter(client => client.icon)).toHaveLength(6))
  })

  it('keeps the process available when Windows denies access to its executable', async () => {
    native.protectedProcess = true
    const scanner = new ClientScanner(directory)
    scanner.observeClients([{ pid: 42, processName: 'chrome.exe' }])
    await vi.waitFor(() => expect(native.calls.some(call => call.file === 'powershell')).toBe(true))
    expect(scanner.knownClients()[0]).toMatchObject({ pid: 42, processName: 'chrome.exe' })
    expect(scanner.knownClients()[0].icon).toBeUndefined()
    expect(native.getFileIcon).not.toHaveBeenCalled()
  })
})
