// parseClientHello: TLS ClientHello SNI + ALPN extraction (behavior-documenting).
import { describe, it, expect } from 'vitest'
import { parseClientHello } from '../../src/engine/sni'

const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n, 0)
  return b
}
const u24 = (n: number): Buffer => {
  const b = Buffer.alloc(3)
  b[0] = (n >> 16) & 0xff
  b[1] = (n >> 8) & 0xff
  b[2] = n & 0xff
  return b
}

function serverNameExt(name: string): Buffer {
  const nameBuf = Buffer.from(name, 'ascii')
  const entry = Buffer.concat([Buffer.from([0x00]), u16(nameBuf.length), nameBuf]) // NameType=host_name
  const list = Buffer.concat([u16(entry.length), entry])
  return Buffer.concat([u16(0x0000), u16(list.length), list])
}

function alpnExt(protocols: string[]): Buffer {
  const entries = protocols.map((p) => {
    const b = Buffer.from(p, 'ascii')
    return Buffer.concat([Buffer.from([b.length]), b])
  })
  const listLen = entries.reduce((n, b) => n + b.length, 0)
  const list = Buffer.concat([u16(listLen), ...entries])
  return Buffer.concat([u16(0x0010), u16(list.length), list])
}

/** Build a full TLS record carrying one ClientHello. */
function clientHello(
  opts: {
    sni?: string
    alpn?: string[]
    extraExts?: Buffer[]
    declaredExtLen?: number // lie about the extension region size (field value only)
    trailing?: Buffer // garbage appended after the record
    recordType?: number
    versionMajor?: number
    handshakeType?: number
  } = {}
): Buffer {
  const exts: Buffer[] = []
  exts.push(...(opts.extraExts ?? []))
  if (opts.sni !== undefined) exts.push(serverNameExt(opts.sni))
  if (opts.alpn !== undefined && opts.alpn.length > 0) exts.push(alpnExt(opts.alpn))
  const extBody = Buffer.concat(exts)
  const extLenField = opts.declaredExtLen ?? extBody.length
  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]), // client version TLS 1.2
    Buffer.alloc(32, 0xab), // random
    Buffer.from([0x00]), // session id: empty
    u16(2),
    Buffer.from([0x13, 0x01]), // one cipher suite
    Buffer.from([0x01, 0x00]), // one compression method (null)
    u16(extLenField),
    extBody
  ])
  const hs = Buffer.concat([Buffer.from([opts.handshakeType ?? 0x01]), u24(body.length), body])
  return Buffer.concat([
    Buffer.from([opts.recordType ?? 0x16, opts.versionMajor ?? 0x03, 0x01]),
    u16(hs.length),
    hs,
    ...(opts.trailing ? [opts.trailing] : [])
  ])
}

describe('parseClientHello', () => {
  it('extracts SNI and ALPN from a valid ClientHello', () => {
    const info = parseClientHello(clientHello({ sni: 'example.com', alpn: ['h2', 'http/1.1'] }))
    expect(info).not.toBeNull()
    expect(info!.serverName).toBe('example.com')
    expect(info!.alpnProtocols).toEqual(['h2', 'http/1.1'])
  })

  it('returns undefined serverName when no SNI extension is present (still not null)', () => {
    const info = parseClientHello(clientHello({ alpn: ['h2'] }))
    expect(info).not.toBeNull()
    expect(info!.serverName).toBeUndefined()
    expect(info!.alpnProtocols).toEqual(['h2'])
  })

  it('skips unknown extension types and still finds SNI/ALPN after them', () => {
    const maxFragLen = Buffer.concat([u16(0x0005), u16(1), Buffer.from([0x28])]) // max_fragment_length
    const info = parseClientHello(
      clientHello({ sni: 'late.example.com', alpn: ['http/1.1'], extraExts: [maxFragLen] })
    )
    expect(info!.serverName).toBe('late.example.com')
    expect(info!.alpnProtocols).toEqual(['http/1.1'])
  })

  it('takes the first host_name entry of type 0 and skips other name types', () => {
    const skipped = Buffer.from('blocked.example.com', 'ascii')
    const real = Buffer.from('real.example.com', 'ascii')
    // entry 1: name type 1 (must be skipped), entry 2: name type 0
    const entries = Buffer.concat([
      Buffer.from([0x01]),
      u16(skipped.length),
      skipped,
      Buffer.from([0x00]),
      u16(real.length),
      real
    ])
    const list = Buffer.concat([u16(entries.length), entries])
    const sniExt = Buffer.concat([u16(0x0000), u16(list.length), list])
    const info = parseClientHello(clientHello({ extraExts: [sniExt] }))
    expect(info!.serverName).toBe('real.example.com')
    expect(info!.alpnProtocols).toEqual([])
  })

  it('returns null for buffers shorter than the 43-byte minimum', () => {
    expect(parseClientHello(Buffer.alloc(0))).toBeNull()
    expect(parseClientHello(Buffer.alloc(42))).toBeNull()
  })

  it('returns null for a 43-byte buffer with valid magic but no room for session-id length', () => {
    // current behavior: after the fixed 34-byte prefix p=43, the bounds check
    // `p + 1 > buf.length` rejects the exactly-minimum-size buffer
    const cut = clientHello({ sni: 'example.com' }).subarray(0, 43)
    expect(cut.length).toBe(43)
    expect(parseClientHello(cut)).toBeNull()
  })

  it('returns null when the record type is not 0x16 (handshake)', () => {
    expect(parseClientHello(clientHello({ recordType: 0x17 }))).toBeNull()
  })

  it('returns null when the record version major is not 3', () => {
    expect(parseClientHello(clientHello({ versionMajor: 0x32 }))).toBeNull()
  })

  it('returns null when the handshake type is not 0x01 (ClientHello)', () => {
    expect(parseClientHello(clientHello({ handshakeType: 0x02 }))).toBeNull()
  })

  it('returns null for plain HTTP bytes', () => {
    const http = Buffer.from('GET /index.html HTTP/1.1\r\nHost: example.com\r\nUser-Agent: test\r\n\r\n', 'ascii')
    expect(http.length).toBeGreaterThan(43)
    expect(parseClientHello(http)).toBeNull()
  })

  it('clamps extEnd to buf.length when the declared extensions length overruns the buffer', () => {
    // declared region is 500 bytes too big: parse must still succeed on the
    // extensions that are physically present
    const info = parseClientHello(clientHello({ sni: 'clamped.example.com', declaredExtLen: 520 }))
    expect(info!.serverName).toBe('clamped.example.com')
  })

  it('breaks out (losing later extensions) when one extension declares a data length beyond the buffer', () => {
    const bogus = Buffer.concat([u16(0x0005), u16(9999), Buffer.alloc(4)])
    const sni = serverNameExt('x.example.com')
    // SNI physically before the bogus ext is still parsed
    const info = parseClientHello(clientHello({ extraExts: [sni, bogus] }))
    expect(info!.serverName).toBe('x.example.com')
    // anything after the bogus ext is lost (SNI and ALPN never reached)
    const info2 = parseClientHello(clientHello({ extraExts: [bogus], sni: 'y.example.com', alpn: ['h2'] }))
    expect(info2).not.toBeNull()
    expect(info2!.serverName).toBeUndefined()
    expect(info2!.alpnProtocols).toEqual([])
  })

  it('ignores trailing garbage after the record and still parses SNI', () => {
    const info = parseClientHello(
      clientHello({ sni: 'trash.example.com', trailing: Buffer.from('GARBAGE-GARBAGE') })
    )
    expect(info!.serverName).toBe('trash.example.com')
  })

  it('returns an empty result object (not null) for a TLS-looking hello with zero extensions', () => {
    const info = parseClientHello(clientHello({}))
    expect(info).toEqual({ serverName: undefined, alpnProtocols: [] })
  })

  it('parses ALPN entries one byte per length prefix, preserving order', () => {
    const info = parseClientHello(clientHello({ alpn: ['spdy/3', 'h2', 'http/1.1'] }))
    expect(info!.alpnProtocols).toEqual(['spdy/3', 'h2', 'http/1.1'])
  })
})
