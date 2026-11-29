import { beforeEach, it, expect, vi } from 'vitest'
const state = vi.hoisted(() => ({
  registry: { ProxyEnable: '0x0', ProxyServer: 'previous.test:8888', ProxyOverride: '<local>' } as Record<
    string,
    string
  >,
  fail: '',
  persistentFailure: false,
  notifications: [] as Array<() => void>,
  hold: false
}))
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], options: any, callback?: any) => {
    const cb = typeof options === 'function' ? options : callback
    if (file === 'reg' && args[0] === 'query')
      return cb(null, {
        stdout: Object.entries(state.registry)
          .map(([k, v]) => `    ${k}    REG_${k === 'ProxyEnable' ? 'DWORD' : 'SZ'}    ${v}`)
          .join('\n'),
        stderr: ''
      })
    if (file === 'reg' && args[0] === 'add') {
      const key = args[args.indexOf('/v') + 1]
      if (key === state.fail) {
        if (!state.persistentFailure) state.fail = ''
        return cb(new Error('simulated registry write failure'))
      }
      state.registry[key] = args[args.indexOf('/d') + 1]
    }
    if (file === 'powershell' && state.hold) {
      state.notifications.push(() => cb(null, { stdout: '', stderr: '' }))
      return
    }
    cb(null, { stdout: '', stderr: '' })
  }
}))
import { SystemProxyManager } from '../../src/main/system-proxy'
beforeEach(() => {
  state.registry = { ProxyEnable: '0x0', ProxyServer: 'previous.test:8888', ProxyOverride: '<local>' }
  state.fail = ''
  state.persistentFailure = false
  state.notifications = []
  state.hold = false
})
it('rolls back a partially failed system-proxy takeover', async () => {
  state.fail = 'ProxyOverride'
  const manager = new SystemProxyManager()
  await expect(manager.override('127.0.0.1', 9090)).rejects.toThrow()
  expect(manager.isOverridden).toBe(false)
  expect(state.registry.ProxyEnable).toBe('0x0')
  expect(state.registry.ProxyServer).toBe('previous.test:8888')
})
it('keeps ownership when rollback fails so restoration can be retried', async () => {
  state.fail = 'ProxyOverride'
  state.persistentFailure = true
  const manager = new SystemProxyManager()
  await expect(manager.override('127.0.0.1', 9090)).rejects.toThrow(/restoration must be retried/)
  expect(manager.isOverridden).toBe(true)
  state.fail = ''
  await manager.restore()
  expect(manager.isOverridden).toBe(false)
  expect(state.registry.ProxyEnable).toBe('0x0')
  expect(state.registry.ProxyServer).toBe('previous.test:8888')
})
it('serializes overlapping overrides to keep the original backup', async () => {
  state.hold = true
  const manager = new SystemProxyManager()
  const first = manager.override('127.0.0.1', 9090)
  while (state.notifications.length < 1) await new Promise((r) => setImmediate(r))
  const second = manager.override('127.0.0.1', 9090)
  await new Promise((r) => setImmediate(r))
  expect(state.notifications.length).toBe(1)
  state.hold = false
  state.notifications[0]()
  await Promise.all([first, second])
  state.hold = false
  await manager.restore()
  expect(state.registry.ProxyServer).toBe('previous.test:8888')
  expect(state.registry.ProxyEnable).toBe('0x0')
})
