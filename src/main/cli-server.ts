// Local CLI IPC server (Proxyman parity): the app listens on 127.0.0.1 with a
// random port in 49152-65535, writes a handshake file
// `<userData>/proxyman-cli-handshake.json` = {port, token, pid} (mode 0600,
// deleted on quit), and accepts POST /cli with `Authorization: Bearer <token>`
// and a JSON body {command, params} ≤ 1 MiB. Error semantics mirror
// Proxyman: 405 non-POST, 404 wrong path, 401 bad token, 400 bad JSON,
// 413 oversized body, 500 internal.
import * as http from 'node:http'
import * as net from 'node:net'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const HANDSHAKE_FILE = 'proxyman-cli-handshake.json'
const MAX_BODY_SIZE = 1_048_576
const MIN_PORT = 49152
const MAX_PORT = 65535

export type CliCommandHandler = (command: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>

export interface CliServerOptions {
  userDataDir: string
  pid: number
  handlers: CliCommandHandler
  /** fixed port for tests (otherwise random in 49152-65535) */
  port?: number
}

export class CliServer {
  private server: http.Server | null = null
  private token = ''
  private listeningPort = 0

  constructor(private opts: CliServerOptions) {}

  get port(): number {
    return this.listeningPort
  }

  get handshakePath(): string {
    return path.join(this.opts.userDataDir, HANDSHAKE_FILE)
  }

  /** Find a free port in the Proxyman CLI range. */
  private findFreePort(preferred?: number): Promise<number> {
    const tryListen = (port: number): Promise<boolean> =>
      new Promise((resolve) => {
        const probe = net.createServer()
        probe.once('error', () => resolve(false))
        probe.once('listening', () => probe.close(() => resolve(true)))
        probe.listen(port, '127.0.0.1')
      })
    const attempt = async (): Promise<number> => {
      if (preferred) {
        if (await tryListen(preferred)) return preferred
        throw new Error(`port ${preferred} is busy`)
      }
      for (let i = 0; i < 50; i++) {
        const port = MIN_PORT + Math.floor(Math.random() * (MAX_PORT - MIN_PORT + 1))
        if (await tryListen(port)) return port
      }
      throw new Error('no free port available in 49152-65535')
    }
    return attempt()
  }

  async start(): Promise<void> {
    const port = await this.findFreePort(this.opts.port)
    this.token = crypto.randomBytes(32).toString('base64')
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (res.destroyed) return
        if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Invalid or interrupted request' }))
      })
    })
    this.server.timeout = 60_000
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', (err) => reject(err))
      this.server!.listen(port, '127.0.0.1', () => resolve())
    })
    this.listeningPort = port
    // handshake file, readable by the owner only (POSIX; best-effort on Windows)
    const handshake = { port, token: this.token, pid: this.opts.pid }
    fs.writeFileSync(this.handshakePath, JSON.stringify(handshake, null, 2), { mode: 0o600 })
    try {
      fs.chmodSync(this.handshakePath, 0o600)
    } catch {
      /* Windows ignores posix modes */
    }
  }

  /** Delete the handshake file, close every connection, and resolve once the
   * server handle is fully closed (the 'close' event), so callers awaiting
   * this can let the process exit naturally without racing libuv teardown. */
  stop(): Promise<void> {
    try {
      if (fs.existsSync(this.handshakePath)) fs.unlinkSync(this.handshakePath)
    } catch {
      /* ignore */
    }
    const server = this.server
    this.server = null
    this.listeningPort = 0
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      try {
        server.close(() => resolve())
        server.closeAllConnections()
      } catch {
        resolve()
      }
    })
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const respond = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST') {
      respond(405, { ok: false, error: 'Only POST method is allowed' })
      return
    }
    const url = req.url ?? ''
    if (url.split('?')[0] !== '/cli') {
      respond(404, { ok: false, error: 'Not found' })
      return
    }
    const auth = req.headers.authorization ?? ''
    if (auth !== `Bearer ${this.token}`) {
      respond(401, { ok: false, error: 'Unauthorized' })
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let tooBig = false
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_SIZE) {
        tooBig = true
        break
      }
      chunks.push(chunk as Buffer)
    }
    if (tooBig) {
      respond(413, { ok: false, error: 'Request body too large' })
      return
    }
    let parsed: { command?: unknown; params?: unknown }
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected an object')
    } catch {
      respond(400, { ok: false, error: 'Invalid JSON' })
      return
    }
    const command = typeof parsed.command === 'string' ? parsed.command : ''
    const params = (parsed.params && typeof parsed.params === 'object' ? parsed.params : {}) as Record<string, unknown>
    if (!command) {
      respond(400, { ok: false, error: 'Missing command' })
      return
    }
    try {
      const result = await this.opts.handlers(command, params)
      respond(200, { ok: true, ...(result ?? {}) })
    } catch (err) {
      respond(500, { ok: false, error: `Internal error: ${(err as Error).message}` })
    }
  }
}
