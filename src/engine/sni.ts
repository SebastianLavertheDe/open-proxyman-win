// TLS ClientHello SNI sniffer (original implementation).
export interface ClientHelloInfo {
  serverName?: string
  alpnProtocols: string[]
}

/**
 * Parse a TLS ClientHello from the first bytes of a stream to extract SNI + ALPN.
 * Returns null if the data does not look like a TLS handshake.
 */
export function parseClientHello(buf: Buffer): ClientHelloInfo | null {
  if (buf.length < 43) return null
  if (buf[0] !== 0x16) return null // not handshake
  const versionMajor = buf[1]
  if (versionMajor !== 3) return null
  const handshakeType = buf[5]
  if (handshakeType !== 0x01) return null
  // The handshake length at buf[6..8] is deliberately not validated here: the
  // parser bounds-checks every field as it walks the message, and callers
  // buffer until they have a parseable ClientHello anyway.
  let p = 9
  // client version
  p += 2
  // random (32)
  p += 32
  if (p + 1 > buf.length) return null
  const sessionIdLen = buf[p]
  p += 1 + sessionIdLen
  if (p + 2 > buf.length) return null
  const cipherLen = (buf[p] << 8) | buf[p + 1]
  p += 2 + cipherLen
  if (p + 1 > buf.length) return null
  const compLen = buf[p]
  p += 1 + compLen
  if (p + 2 > buf.length) return null
  const extLen = (buf[p] << 8) | buf[p + 1]
  p += 2
  const extEnd = Math.min(p + extLen, buf.length)
  let serverName: string | undefined
  const alpnProtocols: string[] = []
  while (p + 4 <= extEnd) {
    const extType = (buf[p] << 8) | buf[p + 1]
    const extDataLen = (buf[p + 2] << 8) | buf[p + 3]
    const dataStart = p + 4
    if (dataStart + extDataLen > buf.length) break
    if (extType === 0x00 && serverName === undefined) {
      // server_name list
      let q = dataStart
      const listEnd = dataStart + extDataLen
      if (q + 2 <= listEnd) {
        q += 2 // list length
        while (q + 3 <= listEnd) {
          const nameType = buf[q]
          const nameLen = (buf[q + 1] << 8) | buf[q + 2]
          if (nameType === 0 && q + 3 + nameLen <= listEnd) {
            serverName = buf.toString('ascii', q + 3, q + 3 + nameLen)
            break
          }
          q += 3 + nameLen
        }
      }
    } else if (extType === 0x10) {
      // ALPN protocol list
      let q = dataStart
      const listEnd = dataStart + extDataLen
      if (q + 2 <= listEnd) {
        q += 2
        while (q + 1 <= listEnd) {
          const alen = buf[q]
          if (q + 1 + alen <= listEnd) {
            alpnProtocols.push(buf.toString('ascii', q + 1, q + 1 + alen))
          }
          q += 1 + alen
        }
      }
    }
    p = dataStart + extDataLen
  }
  return { serverName, alpnProtocols }
}
