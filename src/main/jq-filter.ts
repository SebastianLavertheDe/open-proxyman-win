// JSON filter evaluation core, hosted by background-worker.ts in production.
import { compileJq, runJq, type JqProgram } from '@shared/jq'

export interface JqFilterResult {
  ok: boolean
  values?: unknown[]
  error?: string
}

const patternCache = new Map<string, JqProgram>()

export function processJqFilter(jqExpression: string, jsonData: unknown): JqFilterResult {
  try {
    let program = patternCache.get(jqExpression)
    if (!program) {
      program = compileJq(jqExpression)
      if (patternCache.size >= 100) patternCache.clear()
      patternCache.set(jqExpression, program)
    }
    const values = runJq(program, jsonData as never)
    return values.length ? { ok: true, values } : { ok: false, error: 'JQ processing failed or returned no results' }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}
