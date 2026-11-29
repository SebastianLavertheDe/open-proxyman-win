import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { isIP } from 'node:net'
import { SocksServer, type SocksTargetHandler } from '../../src/engine/socks-server'

function handshake() {
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() })
  const handler = vi.fn<SocksTargetHandler>()
  // Feed exact TCP chunk boundaries to the production parser deterministically.
  ;(new SocksServer() as unknown as { handshake(socket: Socket, handler: SocksTargetHandler): void }).handshake(socket as unknown as Socket, handler)
  return { socket, handler }
}

describe('inbound SOCKS request framing', () => {
  const domain = Buffer.from('example.com')
  const request = Buffer.concat([Buffer.from([5, 1, 0, 3, domain.length]), domain, Buffer.from([1, 187])])

  it.each(Array.from({ length: request.length - 1 }, (_, i) => i + 1))('waits for a complete domain request split at byte %i', (split) => {
    const { socket, handler } = handshake()
    socket.emit('data', Buffer.from([5, 1, 0]))
    socket.emit('data', request.subarray(0, split))
    expect(handler).not.toHaveBeenCalled()
    const payload = Buffer.from('first tunneled bytes')
    socket.emit('data', Buffer.concat([request.subarray(split), payload]))
    expect(handler).toHaveBeenCalledExactlyOnceWith(socket, 'example.com', 443, payload)
    expect(socket.destroy).not.toHaveBeenCalled()
  })

  it('accepts a coalesced greeting, IPv6 request and payload', () => {
    const { socket, handler } = handshake()
    const address = Buffer.from('20010db800000001000000000000abcd', 'hex')
    socket.emit('data', Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 4]), address, Buffer.from([0x20, 0xfb]), Buffer.from('hello')]))
    const [, host, port, leftover] = handler.mock.calls[0]
    expect(isIP(host)).toBe(6)
    expect(host).toBe('2001:db8:0:1:0:0:0:abcd')
    expect(port).toBe(8443)
    expect(leftover.toString()).toBe('hello')
  })

  it('rejects an empty domain without attempting a connection', () => {
    const { socket, handler } = handshake()
    socket.emit('data', Buffer.from([5, 1, 0, 5, 1, 0, 3, 0, 0, 80]))
    expect(handler).not.toHaveBeenCalled()
    expect(socket.end).toHaveBeenCalledWith(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]))
  })
})
