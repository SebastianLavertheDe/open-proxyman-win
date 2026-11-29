import * as net from 'node:net'
import * as tls from 'node:tls'
import { createHash, randomBytes } from 'node:crypto'
import { encodeFrame, tryParseFrame, unmask } from '../engine/websocket'
import { connectViaExternalProxy } from '../engine/upstream'
import { externalProxyFor } from '../engine/upstream'
import { configurePacResolver } from '../engine/pac-resolver'
import type { ExternalProxyConfig, HeaderEntry } from '../shared/protocol'

export interface ComposeWsEvent { id: string; type: 'open' | 'sent' | 'received' | 'closed' | 'error'; at: number; opcode?: number; data?: string; message?: string }
export class ComposeWebSocket {
  private socket: net.Socket | null = null
  private bytes = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private closed = false
  constructor(private id: string, private emit: (event: ComposeWsEvent) => void) {}
  private event(type: ComposeWsEvent['type'], extra: Partial<ComposeWsEvent> = {}): void { this.emit({ id: this.id, type, at: Date.now(), ...extra }) }
  async open(url: string, headers: HeaderEntry[] = [], proxy?: ExternalProxyConfig, pac?: (pacUrl: string, url: string) => Promise<string>): Promise<void> {
    const target = new URL(url)
    if (!['ws:', 'wss:'].includes(target.protocol)) throw new Error('Invalid WebSocket URL')
    const host = target.hostname.replace(/^\[|\]$/g, ''), port = Number(target.port || (target.protocol === 'wss:' ? 443 : 80))
    if (headers.some(h => /[\r\n]/.test(h.name + h.value) || !/^[!#$%&'*+.^_`|~\w-]+$/.test(h.name))) throw new Error('Invalid WebSocket header')
    if (pac) configurePacResolver(pac)
    const ep = externalProxyFor({ externalProxy: proxy } as Parameters<typeof externalProxyFor>[0], host, port)
    const proxyUrl = `${target.protocol === 'wss:' ? 'https:' : 'http:'}//${target.host}${target.pathname}${target.search}`
    const raw = ep ? await connectViaExternalProxy(ep, host, port, proxyUrl) : await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect({ host, port }); socket.once('error', reject); socket.setTimeout(15000, () => socket.destroy(new Error('Connection timeout'))); socket.once('connect', () => { socket.setTimeout(0); resolve(socket) })
    })
    if (this.closed) { raw.destroy(); return }
    const socket = target.protocol === 'wss:' ? await new Promise<tls.TLSSocket>((resolve, reject) => {
      const secured = tls.connect({ socket: raw, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false }, () => { secured.setTimeout(0); resolve(secured) })
      secured.once('error', reject); secured.setTimeout(15000, () => secured.destroy(new Error('TLS timeout')))
    }) : raw
    if (this.closed) { socket.destroy(); return }
    this.socket = socket
    const key = randomBytes(16).toString('base64'), accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    const head = [`GET ${target.pathname + target.search} HTTP/1.1`, `Host: ${target.host}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', ...headers.filter(h => !['host', 'upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions'].includes(h.name.toLowerCase())).map(h => `${h.name}: ${h.value}`)]
    await new Promise<void>((resolve, reject) => {
      let buffer = Buffer.alloc(0), done = false
      const fail = (error: Error): void => { if (!done) { done = true; clearTimeout(timer); socket.off('data', data); socket.destroy(); reject(error) } }
      const timer = setTimeout(() => fail(new Error('WebSocket upgrade timeout')), 15000)
      const data = (chunk: Buffer): void => {
        buffer = Buffer.concat([buffer, chunk]); const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) { if (buffer.length > 65536) fail(new Error('Invalid upgrade response')); return }
        const lines = buffer.subarray(0, end).toString('latin1').split('\r\n'), responseHeaders = new Map(lines.slice(1).map(line => { const i = line.indexOf(':'); return [line.slice(0, i).toLowerCase(), line.slice(i + 1).trim()] }))
        if (!/^HTTP\/1\.[01] 101(?:\s|$)/.test(lines[0]) || responseHeaders.get('sec-websocket-accept') !== accept || responseHeaders.get('upgrade')?.toLowerCase() !== 'websocket' || !/(?:^|,)\s*upgrade\s*(?:,|$)/i.test(responseHeaders.get('connection') ?? '')) { fail(new Error(`WebSocket upgrade rejected: ${lines[0]}`)); return }
        done = true; clearTimeout(timer); socket.off('data', data); socket.off('error', fail); socket.off('close', close)
        socket.on('data', chunk => this.receive(chunk)); socket.on('error', error => this.event('error', { message: error.message })); socket.once('close', () => { this.closed = true; this.event('closed') })
        this.event('open'); if (buffer.length > end + 4) this.receive(buffer.subarray(end + 4)); resolve()
      }
      const close = (): void => fail(new Error('Connection closed during WebSocket upgrade'))
      socket.on('data', data); socket.once('error', fail); socket.once('close', close); socket.write(head.join('\r\n') + '\r\n\r\n')
      socket.resume()
    })
  }
  send(data: string, opcode = 1): void {
    if (!this.socket || this.closed) throw new Error('WebSocket is not connected')
    if (![1, 2, 9].includes(opcode)) throw new Error('Unsupported WebSocket message type')
    const body = Buffer.from(data, 'base64')
    if (body.length > 16 * 1024 * 1024 || opcode === 9 && body.length > 125) throw new Error('WebSocket message is too large')
    this.socket.write(encodeFrame(opcode, body, true)); this.event('sent', { opcode, data })
  }
  private receive(chunk: Buffer): void {
    this.bytes = Buffer.concat([this.bytes, chunk])
    if (this.bytes.length > 32 * 1024 * 1024) { this.event('error', { message: 'WebSocket frame exceeds 32 MiB' }); this.close(); return }
    for (;;) {
      const frame = tryParseFrame(this.bytes); if (!frame) break
      this.bytes = this.bytes.subarray(frame.totalLength); const payload = unmask(frame.payload, frame.mask)
      if (frame.mask || frame.opcode >= 8 && (!frame.fin || payload.length > 125) || frame.opcode === 0 && !this.fragmentOpcode || [1,2].includes(frame.opcode) && this.fragmentOpcode) { this.event('error', { message: 'Invalid WebSocket frame sequence' }); this.close(); return }
      if (frame.rsv1) { this.event('error', { message: 'Unexpected compressed WebSocket frame' }); this.close(); return }
      if (frame.opcode === 8) { this.event('received', { opcode: 8, data: payload.toString('base64') }); this.socket?.end(encodeFrame(8, payload, true)); return }
      if (frame.opcode === 9) this.socket?.write(encodeFrame(10, payload, true))
      if (frame.opcode === 0) {
        this.fragments.push(payload)
        if (this.fragments.reduce((n, part) => n + part.length, 0) > 16 * 1024 * 1024) { this.close(); return }
        if (frame.fin) { this.event('received', { opcode: this.fragmentOpcode, data: Buffer.concat(this.fragments).toString('base64') }); this.fragments = []; this.fragmentOpcode = 0 }
      } else if (!frame.fin && [1, 2].includes(frame.opcode)) { this.fragments = [payload]; this.fragmentOpcode = frame.opcode }
      else this.event('received', { opcode: frame.opcode, data: payload.toString('base64') })
    }
  }
  close(): void { if (this.closed) return; this.closed = true; if (this.socket) { this.socket.end(encodeFrame(8, Buffer.from([3, 232]), true)); const timer = setTimeout(() => this.socket?.destroy(), 500); timer.unref() } }
}
