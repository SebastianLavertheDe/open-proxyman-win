// Bounded, serial worker queue for CPU-heavy file conversion and jq evaluation.
import { Worker } from 'node:worker_threads'
import * as path from 'node:path'
import * as fs from 'node:fs'
import type { JqFilterResult } from './jq-filter'
import type { Transaction } from '@shared/protocol'

export interface BackgroundTasks {
  jq: { input: { expression: string; data: unknown }; output: JqFilterResult }
  readJson: { input: { filePath: string }; output: unknown }
  readSession: { input: { filePath: string }; output: unknown }
  readChlz: { input: { filePath: string }; output: Transaction[] }
  writeJson: { input: { filePath: string; value: unknown; pretty?: boolean }; output: void }
  writeSession: { input: { filePath: string; value: unknown; pretty?: boolean }; output: void }
}
interface Job {
  op: keyof BackgroundTasks
  input: unknown
  resolve(value: unknown): void
  reject(error: Error): void
}
let worker: Worker | null = null
let active: Job | null = null
let timer: NodeJS.Timeout | undefined
const queue: Job[] = []
let stopped = false
let terminating = false

function retire(current: Worker): void {
  terminating = true
  const resume = (): void => { terminating = false; pump() }
  void current.terminate().then(resume, resume)
}

function pump(): void {
  if (stopped || terminating || active || !queue.length) return
  if (!worker) {
    const sibling = path.join(__dirname, 'background-worker.js')
    let current: Worker
    try {
      current = new Worker(fs.existsSync(sibling) ? sibling : path.join(__dirname, '../background-worker.js'), {
        resourceLimits: { maxOldGenerationSizeMb: 512 }
      })
    } catch (error) {
      queue.shift()!.reject(error as Error)
      pump()
      return
    }
    worker = current
    current.unref()
    const fail = (error: Error): void => {
      if (worker !== current) return
      worker = null
      clearTimeout(timer)
      const job = active
      active = null
      job?.reject(error)
      retire(current)
    }
    current.on('error', fail)
    current.on('exit', (code) => fail(new Error(`Background worker exited (${code})`)))
    current.on('message', (result: { ok: boolean; value?: unknown; error?: string }) => {
      if (worker !== current || !active) return
      clearTimeout(timer)
      const job = active
      active = null
      current.unref()
      if (result.ok) job.resolve(result.value)
      else job.reject(new Error(result.error ?? 'Background task failed'))
      pump()
    })
  }
  active = queue.shift()!
  const current = worker
  current.ref()
  timer = setTimeout(() => {
    if (worker !== current) return
    worker = null
    const job = active
    active = null
    job?.reject(new Error('Background task exceeded 10 seconds'))
    retire(current)
  }, 10_000)
  try {
    current.postMessage({ op: active.op, input: active.input })
  } catch (err) {
    clearTimeout(timer)
    const job = active
    active = null
    job.reject(err as Error)
    current.unref()
    pump()
  }
}

export function runBackgroundTask<K extends keyof BackgroundTasks>(op: K, input: BackgroundTasks[K]['input']): Promise<BackgroundTasks[K]['output']> {
  if (stopped) return Promise.reject(new Error('Application is closing'))
  if (queue.length >= 16) return Promise.reject(new Error('Background task queue is full; please try again'))
  return new Promise((resolve, reject) => {
    queue.push({ op, input, resolve: resolve as (value: unknown) => void, reject })
    pump()
  })
}

export function stopBackgroundTasks(): void {
  stopped = true
  clearTimeout(timer)
  const error = new Error('Application is closing')
  active?.reject(error)
  active = null
  for (const job of queue.splice(0)) job.reject(error)
  const current = worker
  worker = null
  void current?.terminate()
}
