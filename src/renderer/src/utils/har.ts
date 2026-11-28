// Shared pure codec keeps GUI and CLI exports identical.
import { api } from '../api'
import { toHar, parseHarTransactions } from '../../../shared/har'
import type { Transaction } from '@shared/protocol'
export * from '../../../shared/har'

export async function exportHar(transactions: Transaction[]): Promise<void> {
  const file = await api.showSaveDialog({title:'Export HAR',defaultPath:'session.har',filters:[{name:'HAR',extensions:['har']}]})
  if (file) await api.saveSession(file, toHar(transactions))
}

export async function importHar(file: string): Promise<Transaction[]> {
  const value = await api.openSession(file)
  return value && typeof value === 'object' ? parseHarTransactions(value) : []
}
