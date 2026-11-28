import type * as http from 'node:http'
import type * as http2 from 'node:http2'
import type { RulesEngine } from './rules'

interface SessionEntry {
  session: http2.ClientHttp2Session
  active: number
  retired: boolean
  idle?: NodeJS.Timeout
}
const owners = new WeakMap<RulesEngine, ConnectionPool>()
const live = new Set<ConnectionPool>()

function retireAgent(agent: http.Agent): void {
  // Keep in-flight requests alive; free sockets cannot be reused after a rule change.
  Object.assign(agent, { keepAlive: false })
  for (const sockets of Object.values(agent.freeSockets)) for (const socket of sockets ?? []) socket.destroy()
  agent.on('free', (socket) => socket.destroy())
}

export class ConnectionPool {
  closed = false
  private leases = 0
  private agents = new Map<string, http.Agent>()
  private sessions = new Map<string, SessionEntry>()
  constructor(readonly configuration: unknown) { live.add(this) }

  hold(): () => void {
    this.leases++
    let released = false
    return () => {
      if (released) return
      released = true
      this.leases--
      if (this.closed && !this.leases) this.destroy()
    }
  }

  agent(key: string, create: () => http.Agent): http.Agent {
    const existing = this.agents.get(key)
    if (existing) return existing
    if (this.agents.size >= 32) {
      const [oldKey, old] = this.agents.entries().next().value!
      this.agents.delete(oldKey)
      retireAgent(old)
    }
    const agent = create()
    this.agents.set(key, agent)
    return agent
  }

  session(key: string, create: () => http2.ClientHttp2Session): { session: http2.ClientHttp2Session; release(failed?: boolean): void } {
    let entry = this.sessions.get(key)
    if (!entry || entry.retired || entry.session.destroyed || entry.session.closed) {
      if (this.sessions.size >= 32) {
        const [oldKey, old] = this.sessions.entries().next().value!
        this.sessions.delete(oldKey)
        old.retired = true
        if (!old.active) old.session.close()
      }
      const session = create()
      session.setMaxListeners(0)
      entry = { session, active: 0, retired: false }
      this.sessions.set(key, entry)
      const current = entry
      const retire = (): void => {
        current.retired = true
        clearTimeout(current.idle)
        if (this.sessions.get(key) === current) this.sessions.delete(key)
        if (!current.active && !session.destroyed) session.close()
      }
      session.on('goaway', retire)
      session.on('error', retire)
      session.once('close', retire)
    }
    clearTimeout(entry.idle)
    entry.active++
    const releasePool = this.hold()
    const current = entry
    let released = false
    return { session: current.session, release: (failed = false): void => {
      if (released) return
      released = true
      current.active--
      if (failed) current.retired = true
      if (!current.active) {
        if (current.retired) {
          if (current.session.connecting) current.session.destroy()
          else current.session.close()
        }
        else {
          current.idle = setTimeout(() => {
            current.retired = true
            current.session.close()
          }, 10_000)
          current.idle.unref()
        }
      }
      releasePool()
    } }
  }

  retire(): void {
    this.closed = true
    for (const agent of this.agents.values()) retireAgent(agent)
    for (const entry of this.sessions.values()) {
      entry.retired = true
      clearTimeout(entry.idle)
      if (!entry.active) entry.session.close()
    }
    // Retired pools still own live requests and remain visible to stop().
    // The last HTTP request / h2 stream releases the pool without polling.
    if (!this.leases) this.destroy()
  }

  destroy(): void {
    this.closed = true
    for (const agent of this.agents.values()) agent.destroy()
    for (const entry of this.sessions.values()) { clearTimeout(entry.idle); entry.session.destroy() }
    this.agents.clear()
    this.sessions.clear()
    live.delete(this)
  }
}

export function connectionsFor(rules: RulesEngine): ConnectionPool {
  let pool = owners.get(rules)
  const configuration = rules.getRules()
  if (!pool || pool.closed || pool.configuration !== configuration) {
    pool?.retire()
    pool = new ConnectionPool(configuration)
    owners.set(rules, pool)
  }
  return pool
}

export function closeUpstreamConnections(): void {
  for (const pool of live) pool.destroy()
}
