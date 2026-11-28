import { createHash, X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import type { DetailedPeerCertificate, TLSSocket } from 'node:tls'
import * as forge from 'node-forge'

/** Policy identifiers recovered from the installed Proxyman Windows 26.3.0
 * app.asar / dist/main/main.js, UTF-16 character offsets 5787250..5788810.
 * These identify compromised keys, independent of ordinary TLS trust settings. */
export const COMPROMISED_CERTIFICATE_AUTHORITIES = Object.freeze([
  { name: 'EM DV TLS CA - G3B', spkiSHA256: 'EBED6475C2C2D80FCB199F3FE8DD6E6B3CE60B77EB15D4E42C3DEC0C6F5B5105', subjectKeyIdentifier: 'E21E2FE71C19390E554B62C120245735248A2514' },
  { name: 'EM OV TLS CA - G3B', spkiSHA256: '43BFFA19D6EF651451F6841E019931E96F6F2EAEFF28AB4B6F1CE4576DE2717B', subjectKeyIdentifier: '9BD86551AFE7E72C37AD08EE6919D9BF3784AE0A' },
  { name: 'EM EV TLS CA - G3B', spkiSHA256: 'E0254C7FCDC265E2F0F8A428DABB75AB4AE039B4872D62F5EE57F0877D5A8A41', subjectKeyIdentifier: '3EDC20D9894698877B873FD88147B25C15D84706' },
  { name: 'EM DV TLS CA - G3C', spkiSHA256: '49DD353DC2B919A3770645117D0E60C16115E7D1BC259EEFE734B00EA434FE5F', subjectKeyIdentifier: 'AE7E105C3C2996C1A847270559F1E03DD4E50AF3' },
  { name: 'EM OV TLS CA - G3C', spkiSHA256: '63ECEFEE431D49523BC1136C4E72D0206A477086CAF606CD5CF025686C109CF8', subjectKeyIdentifier: '34EAEA0CEBC90ADAF9D0C5E2ED9B78C9879E1B6C' },
  { name: 'EM EV TLS CA - G3C', spkiSHA256: '5C0660A2B164910D8FF589C18E14552E9E0EC237DCEFE2CB736D41A4811F81A0', subjectKeyIdentifier: 'A6255E80A94DB7F3967C1BC791DF92BCEE4BEB5F' },
  { name: 'EM OV CS CA - G3B', spkiSHA256: 'EC4FFA1AD0AC88081314B7AAFFEF6A91F97CD57291BB5BA686C5415F5EB4F6B6', subjectKeyIdentifier: '79FAE8ECCFDB0D758DA458D69FB6EDDC7C49DEE6' },
  { name: 'EM OV CS CA - G3C', spkiSHA256: '92C063D67E8F14DB71D288E11266FFDAF69CBF115F7BAB14F3BC2F68D25E0E30', subjectKeyIdentifier: 'EE6F73298D6FBFA7B31BC39534F61556447866B7' }
].map(entry => Object.freeze(entry)))

export type CompromisedCertificateAuthority = typeof COMPROMISED_CERTIFICATE_AUTHORITIES[number]
export const DISTRUSTED_CERTIFICATE_AUTHORITY_ERROR_CODE = 'ERR_DISTRUSTED_CERTIFICATE_AUTHORITY'
export const DISTRUSTED_CERTIFICATE_AUTHORITY_VERIFICATION = 'rejected: compromised CA'

export class DistrustedCertificateAuthorityError extends Error {
  readonly code = DISTRUSTED_CERTIFICATE_AUTHORITY_ERROR_CODE
  constructor(host: string, port: number, readonly authority: CompromisedCertificateAuthority) {
    super(`Blocked ${isIP(host) === 6 ? `[${host}]` : host}:${port} because its certificate chain uses a compromised eMudhra CA key (${authority.name})`)
    this.name = 'DistrustedCertificateAuthorityError'
  }
}

interface Asn1Node { tagClass: number; type: number; value: string | Asn1Node[] }
const asn1 = (forge as unknown as { asn1: { fromDer(bytes: string, options?: { decodeBitStrings?: boolean }): Asn1Node; derToOid(bytes: string): string } }).asn1
function children(node: Asn1Node | undefined): Asn1Node[] { return Array.isArray(node?.value) ? node.value : [] }

/** AKI survives when a server omits the compromised issuer from its chain. */
function authorityKeyIdentifier(raw: Buffer): string | undefined {
  const certificate = asn1.fromDer(raw.toString('binary'), { decodeBitStrings: false })
  const tbs = children(children(certificate)[0])
  const extensions = tbs.find(node => node.tagClass === 128 && node.type === 3)
  for (const extension of children(children(extensions)[0])) {
    const fields = children(extension)
    if (typeof fields[0]?.value !== 'string' || asn1.derToOid(fields[0].value) !== '2.5.29.35') continue
    const payload = fields[fields.length - 1]?.value
    if (typeof payload !== 'string') continue
    const key = children(asn1.fromDer(payload)).find(node => node.tagClass === 128 && node.type === 0)
    if (typeof key?.value === 'string') return Buffer.from(key.value, 'binary').toString('hex').toUpperCase()
  }
  return undefined
}

export function findCompromisedCertificate(raw: Buffer): CompromisedCertificateAuthority | undefined {
  try {
    const cert = new X509Certificate(raw)
    const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
    const digest = createHash('sha256').update(spki).digest('hex').toUpperCase()
    const aki = authorityKeyIdentifier(raw)
    return COMPROMISED_CERTIFICATE_AUTHORITIES.find(entry => entry.spkiSHA256 === digest || entry.subjectKeyIdentifier === aki)
  } catch {
    // A malformed/unavailable peer certificate is handled by the TLS stack.
    // This explicit key deny policy does not change generic trust validation.
    return undefined
  }
}

type PeerCertificateSource = Pick<TLSSocket, 'getPeerCertificate'>
export function checkServer(socket: PeerCertificateSource, host: string, port: number): DistrustedCertificateAuthorityError | undefined {
  let certificate: DetailedPeerCertificate | undefined
  try { certificate = socket.getPeerCertificate(true) } catch { return undefined }
  const objects = new Set<object>(), digests = new Set<string>()
  // Self-issued roots and Node's issuerCertificate cycles must terminate.
  for (let depth = 0; certificate?.raw && depth < 128 && !objects.has(certificate); depth++) {
    objects.add(certificate)
    const digest = createHash('sha256').update(certificate.raw).digest('hex')
    if (digests.has(digest)) break
    digests.add(digest)
    const match = findCompromisedCertificate(certificate.raw)
    if (match) return new DistrustedCertificateAuthorityError(host, port, match)
    certificate = certificate.issuerCertificate
  }
  return undefined
}

export function assertServerCertificate(socket: PeerCertificateSource, host: string, port: number): void {
  const error = checkServer(socket, host, port)
  if (error) throw error
}

/** Register immediately after tls.connect(), before delivering application
 * bytes. prependOnceListener ensures existing secureConnect callbacks observe
 * a destroyed socket if the peer key was denied. Call assertServerCertificate
 * before resolving a custom connection promise as an additional guard. */
export function rejectDistrustedServer<T extends TLSSocket>(socket: T, host: string, port: number): T {
  if (!socket.encrypted) return socket
  const reject = (): void => { const error = checkServer(socket, host, port); if (error) socket.destroy(error) }
  if (socket.getPeerCertificate()?.raw) reject()
  else socket.prependOnceListener('secureConnect', reject)
  return socket
}

export function isDistrustedCertificateAuthorityError(error: unknown): error is DistrustedCertificateAuthorityError {
  return !!error && typeof error === 'object' && (error as { code?: unknown }).code === DISTRUSTED_CERTIFICATE_AUTHORITY_ERROR_CODE
}
