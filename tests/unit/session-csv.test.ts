import { afterEach, expect, it, vi } from 'vitest'
import type { Transaction } from '../../src/shared/protocol'

const mock = vi.hoisted(() => ({ writeFile: vi.fn(async () => true), getDetails: vi.fn(async () => { throw new Error('Body unavailable') }) }))
vi.mock('../../src/renderer/src/api', () => ({ api: { showSaveDialog: async () => 'traffic.csv', writeFile: mock.writeFile } }))
vi.mock('../../src/renderer/src/utils/trafficDetail', () => ({ getDetailsForIds: mock.getDetails }))
vi.mock('../../src/renderer/src/components/Toast', () => ({ toast: { show: vi.fn() } }))
vi.mock('../../src/renderer/src/components/P2Dialogs', () => ({ withProgress: vi.fn() }))
import { trafficStore } from '../../src/renderer/src/store/traffic'
import { createSessionCommands } from '../../src/renderer/src/utils/sessionCommands'

afterEach(() => { trafficStore.reset(true); vi.clearAllMocks() })
it('writes raw CSV with escaped row metadata when full body details are unavailable', async () => {
  trafficStore.loadTransactions([{
    id: 'csv-id', seq: 1, state: 'complete', startedAt: 0,
    request: { method: 'GET', scheme: 'http', host: 'fixture.test', port: 80, path: '/a?quote="hello",next', httpVersion: '1.1', headers: [], bodySize: 0 }
  } as Transaction], false)
  await createSessionCommands({ current: false }).exportNode('domain:fixture.test', 'csv')
  expect(mock.getDetails).not.toHaveBeenCalled()
  expect(mock.writeFile).toHaveBeenCalledOnce()
  const [file, csv] = mock.writeFile.mock.calls[0] as unknown as [string, string]
  expect(file).toBe('traffic.csv')
  expect(csv.startsWith('id,time,method,host,path,status,duration\n')).toBe(true)
  expect(csv).toContain('"/a?quote=""hello"",next"')
  expect(csv).toContain('"csv-id","1970-01-01T00:00:00.000Z"')
})
