import { beforeEach, describe, expect, it, vi } from 'vitest'

const command = vi.hoisted(() => ({
  calls: [] as Array<{ args: string[]; options: Record<string, unknown> }>,
  stdout: '',
  error: null as (Error & { stderr?: string; stdout?: string }) | null
}))
vi.mock('node:child_process', () => ({
  execFile: (_file: string, args: string[], options: Record<string, unknown>, callback: (error: unknown, result?: unknown) => void) => {
    command.calls.push({ args, options })
    callback(command.error, { stdout: command.stdout, stderr: '' })
  }
}))
import { certificateOps } from '../../src/main/certificate'

beforeEach(() => { command.calls.length = 0; command.stdout = ''; command.error = null })

describe('certificate command output', () => {
  it('requests UTF-16 output and shows a readable installation message', async () => {
    command.stdout = '\uFEFF证书已添加到存储。\r\nCertUtil: -addstore 命令成功完成。'
    expect(await certificateOps.install('C:\\fixture with spaces\\ca.pem')).toEqual({
      ok: true, message: 'Certificate installed in the CurrentUser Root store.'
    })
    expect(command.calls[0].args).toEqual(['-Unicode', '-user', '-f', '-addstore', 'Root', 'C:\\fixture with spaces\\ca.pem'])
    expect(command.calls[0].options).toMatchObject({ encoding: 'utf16le', windowsHide: true })
  })

  it.each(['install', 'remove'] as const)('preserves localized %s errors without the BOM', async (operation) => {
    command.error = Object.assign(new Error('command failed'), { stderr: '\uFEFF拒绝访问。\r\n' })
    expect(await certificateOps[operation]('fixture')).toEqual({ ok: false, message: '拒绝访问。' })
  })

  it('uses stdout when certutil reports failure there and stderr is empty', async () => {
    command.error = Object.assign(new Error('command failed'), { stderr: '', stdout: '\uFEFF找不到指定的文件。\r\n' })
    expect(await certificateOps.install('missing.pem')).toEqual({ ok: false, message: '找不到指定的文件。' })
  })

  it('recognizes the certificate thumbprint in decoded Unicode output', async () => {
    command.stdout = '\uFEFF证书哈希(sha1): AABBCC\r\n'
    expect(await certificateOps.isInstalled('AA:BB:CC')).toBe(true)
    expect(command.calls[0].options.encoding).toBe('utf16le')
    command.stdout = '证书哈希(sha1): DDEEFF'
    expect(await certificateOps.isInstalled('AA:BB:CC')).toBe(false)
  })
})
