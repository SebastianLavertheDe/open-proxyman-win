import { beforeEach, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>)
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], options: unknown, callback?: (error: Error | null, output: unknown) => void) => {
    calls.push({ file, args })
    const cb = typeof options === 'function' ? options : callback!
    cb(null, { stdout: file === 'reg' && args[0] === 'query' ? [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    <local>',
      '    AutoConfigURL    REG_SZ    https://proxy.invalid/proxy.pac'
    ].join('\n') : '', stderr: '' })
  }
}))
import { SystemProxyManager } from '../../src/main/system-proxy'

beforeEach(() => { calls.length = 0 })
it.each([true, false])('honors restorePreviousProxy=%s without touching the real registry', async (restorePrevious) => {
  const manager = new SystemProxyManager()
  await manager.override('127.0.0.1', 9090)
  calls.length = 0
  await manager.restore(restorePrevious)
  const changes = calls.filter((call) => call.file === 'reg')
  const enable = changes.find((call) => call.args.includes('ProxyEnable'))!
  expect(enable.args[enable.args.indexOf('/d') + 1]).toBe(restorePrevious ? '0x1' : '0x0')
  expect(changes.some((call) => call.args.includes('AutoConfigURL'))).toBe(restorePrevious)
  expect(manager.isOverridden).toBe(false)
})
