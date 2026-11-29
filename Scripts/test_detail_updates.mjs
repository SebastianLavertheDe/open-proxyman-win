// Engine protocol regression: unchanged details must not retransmit bodies.
import * as http from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { createEngineHarness, listenOnRandomPort } from './test-helpers.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { sendToEngine, waitForMessage } = createEngineHarness()
await import(pathToFileURL(path.join(root, 'out/main/engine.js')))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-detail-updates-'))
sendToEngine({ type: 'init', port: 0, host: '127.0.0.1', dataDir })
await waitForMessage((m) => m.type === 'ready')
const origin = http.createServer((_req, res) => res.end('x'.repeat(1024 * 1024)))
const port = await listenOnRandomPort(origin)
let requestId = 0, passed = 0
const check = (label, value) => { assert.ok(value, label); passed++; console.log('PASS ', label) }
const request = async (message) => {
  const id = ++requestId
  sendToEngine({ ...message, requestId: id })
  return waitForMessage((m) => m.requestId === id)
}
try {
  const response = await request({ type: 'compose', method: 'GET', url: `http://127.0.0.1:${port}/`, headers: [] })
  const id = response.transaction.id
  const first = (await request({ type: 'getDetailUpdate', id })).update
  check('initial detail contains a bounded preview', Buffer.from(first.transaction.response.body, 'base64').length === 256 * 1024)
  const full = await request({ type: 'getDetail', id, fullBodies: true })
  check('full detail retains the complete captured body', Buffer.from(full.transaction.response.body, 'base64').length === 1024 * 1024)
  const unchanged = (await request({ type: 'getDetailUpdate', id, version: first.version })).update
  check('unchanged revision has no transaction payload', !('transaction' in unchanged))
  check('unchanged revision stays stable', unchanged.version === first.version)
  sendToEngine({ type: 'addComment', id, comment: 'changed' })
  const updated = (await request({ type: 'getDetailUpdate', id, version: first.version })).update
  check('mutations return a newer revision and fresh detail', updated.version > first.version && updated.transaction.comment === 'changed')
  sendToEngine({ type: 'delete', id })
  const deleted = (await request({ type: 'getDetailUpdate', id, version: updated.version })).update
  check('deleted details return null instead of a stale body', deleted.transaction === null)
  console.log(`\n汇总: ${passed} 通过, 0 失败`)
} finally {
  // stop owns the pooled upstream sockets even without a started listener.
  await request({ type: 'stop' })
  origin.closeAllConnections()
  await new Promise((resolve) => origin.close(resolve))
}
