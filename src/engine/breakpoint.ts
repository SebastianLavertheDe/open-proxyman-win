// Breakpoint manager: pauses matched requests/responses, emits PendingBreakpoint
// to the host and resolves the paused pipeline when the user acts.
import type { BreakpointRule, HeaderEntry, PendingBreakpoint } from '@shared/protocol'
import { urlPatternToRegExp } from './rules'
import { matchesRequestRule } from './rule-match'

/** Patch applied to a paused transaction when the user chooses "execute". */
export interface BreakpointPatch {
  headers?: HeaderEntry[]
  /** replacement body, raw bytes (decoded) */
  body?: Buffer
  status?: number
  statusMessage?: string
  /** replacement request URL (scheme://host[:port]/path); request direction only */
  url?: string
  /** replacement request method; request direction only */
  method?: string
  /** refuse: skip the upstream and answer with `statusCode` immediately */
  refuse?: boolean
  statusCode?: number
}

/** Default max time a breakpoint may sit pending before it auto-passes through (5 min). */
export const BREAKPOINT_TIMEOUT_MS = 300_000

export class BreakpointManager {
  private rules: BreakpointRule[] = []
  private pending = new Map<string, PendingBreakpoint>()
  private waiters = new Map<string, (patch: BreakpointPatch | null) => void>()
  /** resolve() that arrived before waitFor() (defensive; hooks wait synchronously) */
  private earlyResults = new Map<string, BreakpointPatch | null>()
  private seq = 0
  /** master switch (CLI `breakpoint off`); absent = enabled */
  enabled: boolean | undefined = undefined
  /** ms a pending breakpoint may wait for the user before passing through unmodified */
  timeoutMs: number = BREAKPOINT_TIMEOUT_MS

  constructor(private emit: (p: PendingBreakpoint) => void) {}

  setRules(rules: BreakpointRule[]): void {
    this.rules = Array.isArray(rules) ? rules : []
  }

  hasResponseRules(): boolean { return this.enabled !== false && this.rules.some(rule => rule.enabled && (rule.scope === 'both' || rule.scope === 'response')) }

  /** Rule matching a request-direction pause for this URL/method, if any. */
  matchRequest(url: string, method: string, body?: Buffer): BreakpointRule | undefined {
    return this.match(url, method, 'request', body)
  }

  /** Rule matching a response-direction pause for this URL/method, if any. */
  matchResponse(url: string, method: string, body?: Buffer): BreakpointRule | undefined {
    return this.match(url, method, 'response', body)
  }

  private match(url: string, method: string, direction: 'request' | 'response', body?: Buffer): BreakpointRule | undefined {
    if (this.enabled === false) return undefined
    return this.rules.find((rule) => {
      if (!rule.enabled) return false
      if (rule.scope !== 'both' && rule.scope !== direction) return false
      return matchesRequestRule(rule, url, method, body, body === undefined)
    })
  }

  createPending(
    transactionId: string,
    direction: 'request' | 'response',
    url: string,
    method: string,
    headers: HeaderEntry[],
    body?: string, // base64
    status?: number,
    statusMessage?: string
  ): PendingBreakpoint {
    const id = 'bp-' + ++this.seq
    const pending: PendingBreakpoint = {
      id,
      transactionId,
      direction,
      url,
      method,
      headers,
      body: body ?? undefined,
      status: status ?? undefined,
      statusMessage: statusMessage ?? undefined,
      createdAt: Date.now()
    }
    this.pending.set(id, pending)
    this.emit(pending)
    return pending
  }

  /** Resolves the waiter for `pendingId`. drop -> null, refuse -> refuse patch, execute -> patch. */
  resolve(pendingId: string, action: 'drop' | 'execute' | 'refuse', patch: BreakpointPatch = {}): boolean {
    if (!this.pending.has(pendingId)) return false
    this.pending.delete(pendingId)
    const result: BreakpointPatch | null =
      action === 'execute' ? { ...patch } : action === 'refuse' ? { refuse: true, statusCode: patch.statusCode ?? 503, statusMessage: patch.statusMessage ?? 'Refused' } : null
    const waiter = this.waiters.get(pendingId)
    if (waiter) {
      this.waiters.delete(pendingId)
      waiter(result)
      return true
    }
    // waitFor() not reached yet: park the result.
    this.earlyResults.set(pendingId, result)
    return true
  }

  /**
   * Awaits user resolution of a pending breakpoint (null when dropped).
   * A breakpoint abandoned past `timeoutMs` (this.timeoutMs unless overridden
   * per call) no longer holds the transaction/socket hostage: it resolves with
   * an EMPTY patch — "execute without modifications", i.e. the original
   * request/response passes through untouched — and the pending/waiter/
   * earlyResults entries for the id are cleaned up. A late user resolve for a
   * timed-out id is rejected like any unknown id (returns false).
   */
  waitFor(pendingId: string, timeoutMs: number = this.timeoutMs): Promise<BreakpointPatch | null> {
    const early = this.earlyResults.get(pendingId)
    if (early !== undefined) {
      this.earlyResults.delete(pendingId)
      return Promise.resolve(early)
    }
    return new Promise<BreakpointPatch | null>((resolve) => {
      const effectiveTimeout = timeoutMs > 0 ? timeoutMs : this.timeoutMs
      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              // timeout = pass the original traffic through unmodified ({} patch)
              this.pending.delete(pendingId)
              this.earlyResults.delete(pendingId)
              this.waiters.delete(pendingId)
              resolve({})
            }, effectiveTimeout)
          : null
      this.waiters.set(pendingId, (patch) => {
        if (timer) clearTimeout(timer)
        this.waiters.delete(pendingId)
        resolve(patch)
      })
    })
  }

  getPending(pendingId: string): PendingBreakpoint | undefined {
    return this.pending.get(pendingId)
  }

  listPending(): PendingBreakpoint[] {
    return [...this.pending.values()]
  }
}
