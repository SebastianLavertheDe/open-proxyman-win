import { parentPort } from 'node:worker_threads'
import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { processJqFilter } from './jq-filter'
import { chlzToTransactions } from './chlz'
import { proxymanLogToTransactions, encodeProxymanLogV2, encodeProxymanSessionV2 } from './proxymanlogv2'
import type { Transaction } from '@shared/protocol'

parentPort!.on('message', async ({ op, input }) => {
  try {
    let value: unknown
    switch (op) {
      case 'jq': value = processJqFilter(input.expression, input.data); break
      case 'readJson': value = JSON.parse(await fs.readFile(input.filePath, 'utf8')); break
      case 'readSession': { const bytes = await fs.readFile(input.filePath); value = bytes[0] === 0x50 && bytes[1] === 0x4b ? { version: 2, transactions: proxymanLogToTransactions(bytes) } : JSON.parse(bytes.toString('utf8')); break }
      case 'readChlz': value = chlzToTransactions(await fs.readFile(input.filePath)); break
      case 'writeSession':
      case 'writeJson': {
        const temporary = input.filePath + '.opx-tmp-' + randomUUID()
        try {
          const extension=input.filePath.toLowerCase()
          if(op==='writeSession' && (extension.endsWith('.proxymanlogv2')||extension.endsWith('.proxymansessionv2'))) {
            const transactions=(input.value?.transactions??input.value) as Transaction[]
            if(!Array.isArray(transactions))throw new Error('Native session export requires transactions')
            await fs.writeFile(temporary,extension.endsWith('.proxymansessionv2')?encodeProxymanSessionV2(transactions):encodeProxymanLogV2(transactions))
          } else await fs.writeFile(temporary, JSON.stringify(input.value, null, input.pretty ? 2 : undefined), 'utf8')
          await fs.rename(temporary, input.filePath)
        } finally {
          await fs.rm(temporary, { force: true }).catch(() => undefined)
        }
        break
      }
      default: throw new Error('Unknown background operation')
    }
    parentPort!.postMessage({ ok: true, value })
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: (error as Error).message })
  }
})
