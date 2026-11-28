import * as http from 'node:http'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

export interface McpTool { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean } }
export interface McpDispatcher { tools: McpTool[]; call(name: string, args: Record<string, unknown>): Promise<unknown> }
export interface McpServerOptions { directory: string; dispatcher: McpDispatcher; headless: () => boolean; onSessionsChanged?: (count: number) => void }
export class McpServer {
  private server: http.Server | null = null
  private token = ''
  private listeningPort = 0
  private sessions = new Map<string, number>()
  private cleanupTimer: NodeJS.Timeout | undefined
  constructor(private options: McpServerOptions) {}
  get port(): number { return this.listeningPort }
  get sessionCount(): number { return this.sessions.size }
  get handshakePath(): string { return path.join(this.options.directory, 'mcp-handshake.json') }
  async start(): Promise<void> {
    if (this.server) return
    this.token = crypto.randomBytes(32).toString('base64url')
    const server = http.createServer((req, res) => { void this.handle(req, res).catch(error => { if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }); if (!res.writableEnded) res.end(JSON.stringify({ error: String(error) })) }) })
    this.server = server
    server.requestTimeout = 60000; server.headersTimeout = 15000
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) }).catch(error => { this.server = null; throw error })
    this.listeningPort = (server.address() as { port: number }).port
    await fs.mkdir(this.options.directory, { recursive: true })
    const temp = this.handshakePath + '.tmp-' + process.pid
    await fs.writeFile(temp, JSON.stringify({ port: this.port, token: this.token, pid: process.pid, headless: this.options.headless(), protocol: 'openproxyman-mcp-v1' }), { mode: 0o600 })
    await fs.rename(temp, this.handshakePath)
    this.cleanupTimer = setInterval(() => { for (const [id, pid] of this.sessions) { try { process.kill(pid, 0) } catch { this.sessions.delete(id) } } this.options.onSessionsChanged?.(this.sessions.size) }, 5000)
    this.cleanupTimer.unref()
  }
  async stop(): Promise<void> {
    const server = this.server; this.server = null; this.listeningPort = 0
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
    this.sessions.clear()
    try { const value = JSON.parse(await fs.readFile(this.handshakePath, 'utf8')); if (value.pid === process.pid) await fs.rm(this.handshakePath, { force: true }) } catch { /* missing/stale handshake */ }
    if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const respond = (status: number, result?: unknown): void => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(result === undefined ? '' : JSON.stringify(result)) }
    if (req.method !== 'POST') return respond(405, { error: 'POST required' })
    if (req.url !== '/mcp') return respond(404, { error: 'Not found' })
    if (req.headers.origin) return respond(403, { error: 'Browser origins are not allowed' })
    const authorization = Buffer.from(String(req.headers.authorization ?? '')), expected = Buffer.from(`Bearer ${this.token}`)
    if (authorization.length !== expected.length || !crypto.timingSafeEqual(authorization, expected)) return respond(401, { error: 'Unauthorized' })
    const chunks: Buffer[] = []; let bytes = 0
    for await (const chunk of req) { bytes += chunk.length; if (bytes > 4 * 1024 * 1024) return respond(413, { error: 'Request exceeds 4 MiB' }); chunks.push(chunk) }
    let message: Record<string, unknown>
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!message || Array.isArray(message) || typeof message !== 'object') throw Error() } catch { return respond(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }) }
    const id = message.id
    const error = (code: number, text: string): unknown => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: text } })
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') return respond(400, error(-32600, 'Invalid JSON-RPC request'))
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params as Record<string, unknown> : {}
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return respond(202)
    if (id === undefined) return respond(202)
    let result: unknown
    switch (message.method) {
      case 'initialize': result = { protocolVersion: ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-03-26', serverInfo: { name: 'OpenProxyman', version: '1.0.0' }, capabilities: { tools: { listChanged: false } }, instructions: 'Local debugging proxy. Sensitive traffic is redacted by default. Mutating tools change the running proxy; use explicit tool arguments.' }; break
      case 'ping': result = {}; break
      case 'opx/session/open': {
        const session = String(params.session_id ?? ''), pid = Number(params.pid)
        if (!/^[a-zA-Z0-9_-]{12,100}$/.test(session) || !Number.isSafeInteger(pid) || pid < 1) return respond(400, error(-32602, 'Invalid session'))
        this.sessions.set(session, pid); this.options.onSessionsChanged?.(this.sessions.size); result = {}; break
      }
      case 'opx/session/close': this.sessions.delete(String(params.session_id)); this.options.onSessionsChanged?.(this.sessions.size); result = {}; break
      case 'tools/list': result = { tools: this.options.dispatcher.tools }; break
      case 'tools/call': {
        const name = String(params.name ?? ''), tool = this.options.dispatcher.tools.find(tool => tool.name === name)
        if (!tool) return respond(200, error(-32602, `Unknown tool: ${name}`))
        const args = params.arguments ?? {}
        if (!args || typeof args !== 'object' || Array.isArray(args)) return respond(200, error(-32602, 'Tool arguments must be an object'))
        try { const value = await this.options.dispatcher.call(name, args as Record<string, unknown>); result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value && typeof value === 'object' && !Array.isArray(value) ? value : { result: value } } }
        catch (failure) { result = { isError: true, content: [{ type: 'text', text: (failure as Error).message }] } }
        break
      }
      default: return respond(200, error(-32601, `Method not found: ${message.method}`))
    }
    respond(200, { jsonrpc: '2.0', id, result })
  }
}
