import { beforeEach, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>)
const registry = vi.hoisted(() => ({ server: '127.0.0.1:7890', bypass: '<local>' }))
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], options: unknown, callback?: (error: Error | null, output: unknown) => void) => {
    calls.push({ file, args })
    const cb = typeof options === 'function' ? options : callback!
    cb(null, { stdout: file === 'reg' && args[0] === 'query' ? [
      '    ProxyEnable    REG_DWORD    0x1',
      `    ProxyServer    REG_SZ    ${registry.server}`,
      `    ProxyOverride    REG_SZ    ${registry.bypass}`,
      '    AutoConfigURL    REG_SZ    https://proxy.invalid/proxy.pac'
    ].join('\n') : '', stderr: '' })
  }
}))
import { SystemProxyManager } from '../../src/main/system-proxy'

beforeEach(() => { calls.length = 0; registry.server = '127.0.0.1:7890'; registry.bypass = '<local>' })
it.each([true, false])('honors restorePreviousProxy=%s without touching the real registry', async (restorePrevious) => {
  const manager = new SystemProxyManager()
  await manager.override('127.0.0.1', 9090)
  calls.length = 0
  await manager.restore(restorePrevious)
  const changes = calls.filter((call) => call.file === 'reg')
  const enable = changes.filter((call) => call.args.includes('ProxyEnable')).at(-1)!
  expect(enable.args[enable.args.indexOf('/d') + 1]).toBe(restorePrevious ? '0x1' : '0x0')
  expect(changes.some((call) => call.args.includes('AutoConfigURL'))).toBe(restorePrevious)
  expect(manager.isOverridden).toBe(false)
})

it.each(['', '*.corp.test'])('restores the original bypass list %j after live edits', async (bypass) => {
  registry.bypass = bypass
  registry.server = ''
  const manager = new SystemProxyManager()
  await manager.override('127.0.0.1', 9090, ['*.internal'])
  await manager.updateBypassList(['*.changed'])
  calls.length = 0
  await manager.restore()
  for (const [name, value] of [['ProxyServer', ''], ['ProxyOverride', bypass]]) {
    const call = calls.find(call => call.file === 'reg' && call.args.includes(name))!
    expect(call).toBeDefined()
    expect(call.args[call.args.indexOf('/d') + 1]).toBe(value)
  }
})
