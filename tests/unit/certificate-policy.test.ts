import { EventEmitter } from 'node:events'
import type { DetailedPeerCertificate, TLSSocket } from 'node:tls'
import * as forge from 'node-forge'
import { describe, expect, it } from 'vitest'
import {
  COMPROMISED_CERTIFICATE_AUTHORITIES, DISTRUSTED_CERTIFICATE_AUTHORITY_ERROR_CODE,
  assertServerCertificate, checkServer, findCompromisedCertificate,
  isDistrustedCertificateAuthorityError, rejectDistrustedServer
} from '../../src/engine/certificate-policy'

const keys = forge.pki.rsa.generateKeyPair(512)
function certificate(aki?: string, commonName = 'fixture.test'): Buffer {
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date('2026-01-01')
  cert.validity.notAfter = new Date('2030-01-01')
  cert.setSubject([{ name: 'commonName', value: commonName }])
  cert.setIssuer([{ name: 'commonName', value: 'fixture issuer' }])
  if (aki) cert.setExtensions([{ id: '2.5.29.35', value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, forge.util.hexToBytes(aki))])).getBytes() }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary')
}
const peer = (raw: Buffer) => ({ raw } as DetailedPeerCertificate)
const source = (cert: DetailedPeerCertificate) => ({ getPeerCertificate: () => cert }) as unknown as TLSSocket

describe('compromised CA certificate policy', () => {
  it('retains all eight exact SPKI and SKI identifiers recovered from the Windows package', () => {
    expect(COMPROMISED_CERTIFICATE_AUTHORITIES).toHaveLength(8)
    expect(COMPROMISED_CERTIFICATE_AUTHORITIES[0]).toEqual({ name: 'EM DV TLS CA - G3B', spkiSHA256: 'EBED6475C2C2D80FCB199F3FE8DD6E6B3CE60B77EB15D4E42C3DEC0C6F5B5105', subjectKeyIdentifier: 'E21E2FE71C19390E554B62C120245735248A2514' })
    expect(COMPROMISED_CERTIFICATE_AUTHORITIES[7].spkiSHA256).toBe('92C063D67E8F14DB71D288E11266FFDAF69CBF115F7BAB14F3BC2F68D25E0E30')
  })

  it('denies each compromised issuer AKI even when no issuer certificate was sent', () => {
    for (const authority of COMPROMISED_CERTIFICATE_AUTHORITIES) {
      const raw = certificate(authority.subjectKeyIdentifier)
      expect(findCompromisedCertificate(raw)?.name).toBe(authority.name)
      const error = checkServer(source(peer(raw)), 'fixture.test', 443)
      expect(error?.code).toBe(DISTRUSTED_CERTIFICATE_AUTHORITY_ERROR_CODE)
      expect(error?.message).toContain(authority.name)
      expect(isDistrustedCertificateAuthorityError(error)).toBe(true)
    }
  })

  it('inspects an issuer chain and formats IPv6 targets correctly', () => {
    const leaf = peer(certificate()), issuer = peer(certificate(COMPROMISED_CERTIFICATE_AUTHORITIES[3].subjectKeyIdentifier))
    leaf.issuerCertificate = issuer
    expect(() => assertServerCertificate(source(leaf), '::1', 8443)).toThrow('Blocked [::1]:8443')
  })

  it('does not block by certificate subject name or turn malformed data into a compromised-key verdict', () => {
    expect(findCompromisedCertificate(certificate(undefined, 'EM DV TLS CA - G3B'))).toBeUndefined()
    expect(findCompromisedCertificate(Buffer.from('invalid'))).toBeUndefined()
    expect(checkServer(source({} as DetailedPeerCertificate), 'fixture.test', 443)).toBeUndefined()
  })

  it('terminates self-referencing issuer chains and repeated certificate bytes', () => {
    const leaf = peer(certificate())
    leaf.issuerCertificate = leaf
    expect(checkServer(source(leaf), 'fixture.test', 443)).toBeUndefined()
    const duplicate = peer(Buffer.from(leaf.raw))
    leaf.issuerCertificate = duplicate
    duplicate.issuerCertificate = leaf
    expect(checkServer(source(leaf), 'fixture.test', 443)).toBeUndefined()
  })

  it('destroys a newly secured connection before existing secureConnect consumers run', () => {
    const events = new EventEmitter()
    let secured = false, destroyed = false, error: unknown
    const sock = Object.assign(events, { encrypted: true, getPeerCertificate: () => secured ? peer(certificate(COMPROMISED_CERTIFICATE_AUTHORITIES[0].subjectKeyIdentifier)) : {}, destroy: (reason: unknown) => { destroyed = true; error = reason } }) as unknown as TLSSocket
    let seenDestroyed = false
    events.on('secureConnect', () => { seenDestroyed = destroyed })
    rejectDistrustedServer(sock, 'fixture.test', 443)
    secured = true; events.emit('secureConnect')
    expect(seenDestroyed).toBe(true)
    expect(isDistrustedCertificateAuthorityError(error)).toBe(true)
  })
})
