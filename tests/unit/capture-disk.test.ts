import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { CaptureStore } from '../../src/engine/capture'

const directories: string[] = []
function directory(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-capture-disk-test-')); directories.push(dir); return dir }
afterEach(() => { for (const dir of directories.splice(0)) { const resolved = path.resolve(dir); if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw Error('Unexpected test cleanup directory'); fs.rmSync(resolved, { recursive: true, force: true }) } })
function store(options: { maxDiskBytes?: number; previewBytes?: number; maxTransactions?: number } = {}) {
  const removed: string[] = []
  return { capture: new CaptureStore({ rowsBatch() {}, removed(ids) { removed.push(...ids) }, reset() {}, breakpoint() {} }, { directory: directory(), previewBytes: 128, ...options }), removed }
}
function tx(capture: CaptureStore): string {
  return capture.createTransaction({ scheme: 'http', request: { method: 'POST', scheme: 'http', host: 'example.test', port: 80, path: '/body', httpVersion: '1.1', headers: [], bodySize: 0 } }).id
}

describe('disk-backed capture storage', () => {
  it('refuses export after capture decompression fails even if all written bytes fit on disk', async () => {
    const { capture } = store()
    const id = tx(capture)
    capture.update(id,{response:{status:200,statusMessage:'OK',httpVersion:'1.1',headers:[],bodySize:0}})
    capture.appendRawBody(id,'response',Buffer.from('prefix'))
    capture.markBodyIncomplete(id,'response','Capture decompression failed')
    capture.finishRawBody(id,'response')
    expect(capture.getDetail(id)?.response?.bodyStorage?.complete).toBe(false)
    await expect(capture.getDetailForExport(id)).rejects.toThrow('decompression failed')
    capture.setRequestBody(id,Buffer.from('complete request').toString('base64'),16)
    expect(Buffer.from((await capture.getDetailForExport(id,'request'))!.request.body!,'base64').toString()).toBe('complete request')
    capture.disposeStorage()
  })
  it('preserves complete disk bodies when relays update preview-bearing metadata', async () => {
    const { capture } = store({ previewBytes: 2 })
    const id = tx(capture)
    capture.setRequestBody(id, Buffer.from('full request').toString('base64'), 12)
    capture.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
    capture.setResponseBody(id, Buffer.from('full response'))
    const current = capture.get(id)!
    capture.update(id, { request: { ...current.request, headers: [{ name: 'X-Test', value: 'edited' }] }, response: { ...current.response!, status: 201 } })
    const full = (await capture.getDetailForExport(id))!
    expect(Buffer.from(full.request.body!, 'base64').toString()).toBe('full request')
    expect(Buffer.from(full.response!.body!, 'base64').toString()).toBe('full response')
    capture.setRequestBody(id, undefined, 0)
    expect((await capture.getDetailForExport(id))!.request.body).toBeUndefined()
    capture.disposeStorage()
  })
  it('keeps previews bounded while a body above the previous 24 MiB limit exports byte-exactly', async () => {
    const { capture } = store({ previewBytes: 127 })
    const id = tx(capture)
    const chunk = Buffer.alloc(1024 * 1024, 0x57)
    capture.beginRawBody(id)
    for (let i = 0; i < 27; i++) capture.appendRawBody(id, 'request', chunk)
    capture.finishRawBody(id, 'request')
    const preview = capture.getDetail(id)!
    expect(Buffer.from(preview.request.body!, 'base64').length).toBe(127)
    expect(preview.request.bodySize).toBe(27 * chunk.length)
    expect(preview.request.bodyStorage).toMatchObject({ complete: true, previewTruncated: true, diskBacked: true })
    const exported = (await capture.getDetailForExport(id))!
    const body = Buffer.from(exported.request.body!, 'base64')
    expect(body.length).toBe(27 * chunk.length)
    expect(body.every(byte => byte === 0x57)).toBe(true)
    expect(exported.request.bodyStorage?.previewTruncated).toBe(false)
    capture.disposeStorage()
  })

  it('reports quota exhaustion and refuses to export a misleading partial body', async () => {
    const { capture } = store({ maxDiskBytes: 5 })
    const id = tx(capture)
    capture.appendRawBody(id, 'request', Buffer.from('abc'))
    capture.appendRawBody(id, 'request', Buffer.from('def'))
    capture.finishRawBody(id, 'request')
    expect(capture.getDetail(id)?.request.bodyStorage).toMatchObject({ complete: false, bytes: 6, capturedBytes: 3 })
    expect(capture.get(id)?.notes?.join('\n')).toContain('disk budget exceeded')
    await expect(capture.getDetailForExport(id)).rejects.toThrow('disk budget exceeded')
    capture.disposeStorage()
  })

  it('replaces edited bodies without concatenating old disk content, in both directions', async () => {
    const { capture } = store({ previewBytes: 2 })
    const id = tx(capture)
    capture.setRequestBody(id, Buffer.from('old').toString('base64'), 3)
    capture.setRequestBody(id, Buffer.from('new-request').toString('base64'), 11)
    capture.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
    capture.setResponseBody(id, Buffer.from('first-response'))
    capture.setResponseBody(id, Buffer.from('new-response'))
    const full = (await capture.getDetailForExport(id))!
    expect(Buffer.from(full.request.body!, 'base64').toString()).toBe('new-request')
    expect(Buffer.from(full.response!.body!, 'base64').toString()).toBe('new-response')
    capture.disposeStorage()
  })

  it('reclaims deleted disk bytes and preserves user-marked rows at the configured transaction limit', async () => {
    const { capture, removed } = store({ maxTransactions: 2, maxDiskBytes: 10 })
    const first = tx(capture)
    capture.update(first, { pinned: true })
    capture.setRequestBody(first, Buffer.from('abc').toString('base64'), 3)
    const second = tx(capture)
    capture.setRequestBody(second, Buffer.from('12345').toString('base64'), 5)
    const third = tx(capture)
    expect(removed).toContain(second)
    expect(capture.get(first)).toBeDefined()
    capture.setRequestBody(third, Buffer.from('abcde').toString('base64'), 5)
    expect(Buffer.from((await capture.getDetailForExport(first))!.request.body!, 'base64').toString()).toBe('abc')
    expect(Buffer.from((await capture.getDetailForExport(third))!.request.body!, 'base64').toString()).toBe('abcde')
    capture.disposeStorage()
  })

  it('keeps saved disk bodies across clear and deletes ordinary bodies', async () => {
    const { capture } = store()
    const keep = tx(capture), drop = tx(capture)
    capture.update(keep, { saved: true })
    capture.setRequestBody(keep, Buffer.from('keep').toString('base64'), 4)
    capture.setRequestBody(drop, Buffer.from('drop').toString('base64'), 4)
    capture.clear(false)
    expect(capture.get(drop)).toBeUndefined()
    expect(Buffer.from((await capture.getDetailForExport(keep))!.request.body!, 'base64').toString()).toBe('keep')
    capture.disposeStorage()
  })

  it('leaves the in-memory preview available and reports filesystem write failure', async () => {
    const dir = directory()
    const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} }, { directory: dir, previewBytes: 10 })
    const session = fs.readdirSync(dir).find(name => name.startsWith('session-'))!
    const sessionPath = path.join(dir, session)
    fs.unlinkSync(path.join(sessionPath, 'owner.json'))
    fs.rmdirSync(sessionPath)
    const id = tx(capture)
    capture.appendRawBody(id, 'request', Buffer.from('recoverable'))
    capture.finishRawBody(id, 'request')
    expect(Buffer.from(capture.getDetail(id)!.request.body!, 'base64').toString()).toBe('recoverabl')
    expect(capture.getDetail(id)!.request.bodyStorage?.complete).toBe(false)
    await expect(capture.getDetailForExport(id)).rejects.toThrow('could not be written')
    capture.disposeStorage()
  })
})
