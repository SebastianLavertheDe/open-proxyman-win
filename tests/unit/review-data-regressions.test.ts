import { afterEach, beforeAll, afterAll, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { X509Certificate } from 'node:crypto'
import forge from 'node-forge'
import { CertificateAuthority } from '../../src/engine/certs'
import { CustomCertStore } from '../../src/main/custom-certs'
import { CaptureStore } from '../../src/engine/capture'
import { CliServer } from '../../src/main/cli-server'
import { TrafficStore } from '../../src/renderer/src/store/traffic'
import { redactMcpValue } from '../../src/main/mcp-tools'
let dir: string, ca: CertificateAuthority, material: ReturnType<CertificateAuthority['initialize']>
const clean: Array<() => any> = []
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-comprehensive-'))
  ca = new CertificateAuthority()
  material = ca.initialize(dir)
})
afterEach(async () => {
  while (clean.length) await clean.pop()!()
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
const capture = () => {
  const batches: any[] = []
  const store = new CaptureStore({ rowsBatch: (rows) => batches.push(rows), removed() {}, reset() {}, breakpoint() {} })
  clean.push(() => {
    store.clear(false)
    store.disposeStorage()
  })
  return { store, batches }
}
const tx = (store: CaptureStore) =>
  store.createTransaction({
    scheme: 'http',
    request: {
      scheme: 'http',
      method: 'GET',
      host: 'fixture.test',
      port: 80,
      path: '/',
      httpVersion: '1.1',
      headers: [],
      bodySize: 0
    }
  })
const response = (store: CaptureStore, id: string) =>
  store.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
it('valid password-protected P12 custom root import succeeds', () => {
  const f = forge as any
  const cert = f.pki.certificateFromPem(material.caCertPem),
    key = f.pki.privateKeyFromPem(material.caKeyPem)
  const p12 = f.pkcs12.toPkcs12Asn1(key, cert, 'fixture-pass')
  const bytes = Buffer.from(f.asn1.toDer(p12).getBytes(), 'binary')
  expect(() =>
    new CustomCertStore(dir).importRoot({ mode: 'p12', certBase64: bytes.toString('base64'), password: 'fixture-pass' })
  ).not.toThrow()
})
it('valid DER certificate custom root import succeeds', () => {
  const bytes = new X509Certificate(material.caCertPem).raw
  expect(() =>
    new CustomCertStore(dir).importRoot({
      mode: 'pemder',
      certBase64: bytes.toString('base64'),
      keyBase64: Buffer.from(material.caKeyPem).toString('base64')
    })
  ).not.toThrow()
})
it('rejects mismatched certificate and private key before persisting', async () => {
  const other = await ca.getHostCertificate('other.test')
  expect(() =>
    new CustomCertStore(dir).importRoot({
      mode: 'pemder',
      certBase64: Buffer.from(material.caCertPem).toString('base64'),
      keyBase64: Buffer.from(other.keyPem).toString('base64')
    })
  ).toThrow(/match/)
})
it('recording off stops capture, disk writes and row events', async () => {
  const { store, batches } = capture()
  store.configureStorage({ directory: path.join(dir, 'recording') })
  store.setRecording(false)
  const t = tx(store)
  response(store, t.id)
  store.beginRawBody(t.id)
  store.appendRawBody(t.id, 'response', Buffer.from('private while paused'))
  store.finishRawBody(t.id, 'response')
  store.setState(t.id, 'complete')
  await new Promise((r) => setTimeout(r, 60))
  expect(batches.flat()).toHaveLength(0)
  expect(store.list()).toHaveLength(0)
})
it('storage toggle during a live response retains its full export', async () => {
  const { store } = capture()
  const directory = path.join(dir, 'toggle')
  store.configureStorage({ directory })
  const t = tx(store)
  response(store, t.id)
  store.beginRawBody(t.id)
  store.appendRawBody(t.id, 'response', Buffer.from('prefix-'))
  store.configureStorage({ directory, enabled: false })
  store.appendRawBody(t.id, 'response', Buffer.from('tail'))
  store.finishRawBody(t.id, 'response')
  const result = await store.getDetailForExport(t.id)
  expect(Buffer.from(result!.response!.body!, 'base64').toString()).toBe('prefix-tail')
})
it('body search finds data that remains in the full captured body', async () => {
  const { store } = capture()
  store.configureStorage({ directory: path.join(dir, 'search'), previewBytes: 256 * 1024 })
  const t = tx(store)
  response(store, t.id)
  store.setResponseBody(t.id, Buffer.from('a'.repeat(300 * 1024) + 'TAIL_TOKEN'))
  const full = await store.getDetailForExport(t.id)
  expect(Buffer.from(full!.response!.body!, 'base64').toString()).toContain('TAIL_TOKEN')
  expect((await store.filterSearch([{ field: 'body', op: 'contains', value: 'TAIL_TOKEN' }]))[0].ids).toContain(t.id)
})
it('does not report a full-body search miss when captured content is incomplete', async () => {
  const { store } = capture()
  const t = tx(store)
  response(store, t.id)
  store.setResponseBody(t.id, Buffer.from('captured prefix'))
  store.markBodyIncomplete(t.id, 'response', 'fixture capture gap')
  await expect(store.filterSearch([{ field: 'responsebody', op: '!contains', value: 'missing tail' }])).rejects.toThrow('fixture capture gap')
})
it('CLI accepts JSON null as a controlled client error', async () => {
  const server = new CliServer({ userDataDir: dir, pid: process.pid, handlers: async () => ({}) })
  Object.assign(server, { token: 'fixture' })
  const req = Object.assign((await import('node:stream')).Readable.from([Buffer.from('null')]), {
    method: 'POST',
    url: '/cli',
    headers: { authorization: 'Bearer fixture' }
  })
  let code = 0
  const res = {
    writeHead(status: number) {
      code = status
    },
    end() {}
  }
  await expect((server as any).handle(req, res)).resolves.toBeUndefined()
  expect(code).toBe(400)
})
it('reimporting duplicate session IDs keeps row map consistent', () => {
  const store = new TrafficStore()
  const t = tx(capture().store)
  store.loadTransactions([t, { ...t, comment: 'new' }])
  expect(store.state.rows).toHaveLength(1)
  expect(store.state.rows[0]).toBe(store.state.byId.get(t.id))
})
it('redacts sensitive form fields and structured websocket messages', () => {
  const body = Buffer.from('password=fixture-secret&token=fixture-token').toString('base64')
  const data = Buffer.from('{"password":"fixture-secret"}').toString('base64')
  const result = redactMcpValue({
    request: { headers: [{ name: 'content-type', value: 'application/x-www-form-urlencoded' }], body },
    wsFrames: [{ data }]
  }) as any
  expect(Buffer.from(result.request.body, 'base64').toString()).not.toContain('fixture-secret')
  expect(Buffer.from(result.request.body, 'base64').toString()).not.toContain('fixture-token')
  expect(Buffer.from(result.wsFrames[0].data, 'base64').toString()).not.toContain('fixture-secret')
})
