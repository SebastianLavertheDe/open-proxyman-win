// Inbound SOCKS5 listener (Proxyman parity): separate port (default 8889),
// CONNECT only, no authentication. Handshake is a per-connection state
// machine over an accumulating buffer (>64 KiB aborts). Successful requests
// answer `05 00` and hand the socket to the host callback together with the
// parsed target and any bytes read past the request header.
import * as net from 'node:net'

export interface SocksTargetHandler {
  (clientSocket: net.Socket, host: string, port: number, leftover: Buffer): void
}

const MAX_BUFFER = 65536

function failReply(code: number): Buffer {
  // ver=5, rep=code, rsv=0, atyp=1 (IPv4), 0.0.0.0:0
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])
}

export class SocksServer {
  private server: net.Server | null = null
  private connections = new Set<net.Socket>()

  get listening(): boolean {
    return this.server !== null
  }

  async start(port: number, handler: SocksTargetHandler, authorize?: (socket: net.Socket) => void): Promise<void> {
    if (this.server) await this.stop()
    this.server = net.createServer((socket) => {
      this.connections.add(socket)
      socket.on('close', () => this.connections.delete(socket))
      socket.on('error', () => socket.destroy())
      if (authorize) {
        // the gate may pause (prompt mode) or destroy the socket; a paused
        // socket emits no data so the handshake waits for the decision
        authorize(socket)
        if (socket.destroyed) return
      }
      this.handshake(socket, handler)
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', (err) => { this.server = null; reject(err) })
      this.server!.listen(port, () => resolve())
    })
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    for (const s of this.connections) s.destroy()
    this.connections.clear()
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  private handshake(socket: net.Socket, handler: SocksTargetHandler): void {
    let buffer = Buffer.alloc(0)
    let phase: 'greeting' | 'request' = 'greeting'
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_BUFFER) {
        socket.destroy()
        return
      }
      if (phase === 'greeting') {
        if (buffer.length < 2) return
        if (buffer[0] !== 5) {
          socket.destroy()
          return
        }
        const nmethods = buffer[1]
        if (buffer.length < 2 + nmethods) return
        const methods = buffer.slice(2, 2 + nmethods)
        if (!methods.includes(0x00)) {
          // no no-auth offer: not supported
          socket.write(Buffer.from([5, 0xff]))
          socket.destroy()
          return
        }
        socket.write(Buffer.from([5, 0x00]))
        buffer = buffer.slice(2 + nmethods)
        phase = 'request'
      }
      if (phase === 'request') {
        if (buffer.length < 4) return
        if (buffer[0] !== 5) {
          socket.destroy()
          return
        }
        const cmd = buffer[1]
        if (cmd !== 1) {
          socket.write(failReply(0x07)) // command not supported
          socket.destroy()
          return
        }
        const atyp = buffer[3]
        let host = ''
        let port = 0
        let headerLen = 0
        if (atyp === 1) {
          if (buffer.length < 10) return
          host = [...buffer.slice(4, 8)].join('.')
          port = buffer.readUInt16BE(8)
          headerLen = 10
        } else if (atyp === 3) {
          if (buffer.length < 5) return
          const dlen = buffer[4]
          if (dlen === 0) {
            socket.end(failReply(0x08))
            return
          }
          if (buffer.length < 5 + dlen + 2) return
          host = buffer.slice(5, 5 + dlen).toString('latin1')
          port = buffer.readUInt16BE(5 + dlen)
          headerLen = 5 + dlen + 2
        } else if (atyp === 4) {
          if (buffer.length < 22) return
          host = Array.from({ length: 8 }, (_, i) => buffer.readUInt16BE(4 + i * 2).toString(16)).join(':')
          port = buffer.readUInt16BE(20)
          headerLen = 22
        } else {
          socket.write(failReply(0x08)) // address type not supported
          socket.destroy()
          return
        }
        const leftover = buffer.slice(headerLen)
        buffer = Buffer.alloc(0)
        socket.write(Buffer.from([5, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]))
        socket.removeListener('data', onData)
        handler(socket, host, port, leftover)
      }
    }
    socket.on('data', onData)
  }
}
