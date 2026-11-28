// Custom certificates (Certificate window parity): import a custom root CA
// (used for signing leaves) and per-host certificates presented during MITM.
// P12 (passphrase) or PEM/DER cert+key are accepted; everything persists in
// <userData>/custom-certificates/ and is pushed to the engine live.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as forge from 'node-forge'
import type { CustomHostCertificate, CustomCertificatesState } from '@shared/protocol'

/* node-forge typings are unreliable in this project shape (see cli-handlers.ts) */
const f = forge as unknown as {
  util: { decode64(s: string): string; encode64(s: string): string }
  asn1: { fromDer(der: string): unknown; toDer(o: unknown): { getBytes(): string } }
  pkcs12: { fromAsn1(asn: unknown, password: string): { getBags(o: { bagType: string }): Record<string, Array<{ cert?: unknown; key?: unknown }>> } }
  pki: {
    oids: Record<string, string>
    certificateFromPem(p: string): forge.pki.Certificate
    certificateFromDer(d: string): forge.pki.Certificate
    certificateToPem(c: unknown): string
    privateKeyFromPem(p: string): forge.pki.PrivateKey
    privateKeyFromDer(d: string): forge.pki.PrivateKey
    privateKeyToPem(k: unknown): string
  }
}

interface StoredEntry {
  id: string
  host: string
  port: number
  certPem: string
  keyPem: string
}

export interface ImportSource {
  mode: 'p12' | 'pemder'
  /** base64 file content */
  certBase64: string
  /** base64 PEM private key (pemder mode) */
  keyBase64?: string
  password?: string
}

export interface ImportedCertInfo {
  subject: string
  issuer: string
  notBefore: number
  notAfter: number
  fingerprintSha256: string
}

function certInfo(cert: forge.pki.Certificate): ImportedCertInfo {
  const der = f.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()
  const md = forge.md.sha256.create()
  md.update(der)
  const attr = (attrs: unknown): string =>
    (attrs as Array<{ shortName?: string; name?: string; value: string }>)
      .map((a) => `${a.shortName ?? a.name}=${a.value}`)
      .join(', ')
  const anyCert = cert as unknown as {
    subject: { attributes: unknown }
    issuer: { attributes: unknown }
    validity: { notBefore: Date; notAfter: Date }
  }
  return {
    subject: attr(anyCert.subject.attributes),
    issuer: attr(anyCert.issuer.attributes),
    notBefore: anyCert.validity.notBefore.getTime(),
    notAfter: anyCert.validity.notAfter.getTime(),
    fingerprintSha256: md
      .digest()
      .toHex()
      .replace(/(.{2})/g, '$1:')
      .replace(/:$/, '')
  }
}

function decodeCert(source: ImportSource): { cert: forge.pki.Certificate; keyPem: string } {
  const certBuf = Buffer.from(source.certBase64, 'base64')
  const looksPem = certBuf.toString('utf8').includes('-----BEGIN')
  let cert: forge.pki.Certificate
  if (source.mode === 'p12') {
    const password = source.password ?? ''
    try {
      const der = f.util.decode64(certBuf.toString('base64'))
      const p12 = f.pkcs12.fromAsn1(f.asn1.fromDer(der), password)
      const certBag = p12.getBags({ bagType: f.pki.oids.certBag })[f.pki.oids.certBag]?.[0]
      const keyBag = p12.getBags({ bagType: f.pki.oids.pkcs8ShroudedKeyBag })[f.pki.oids.pkcs8ShroudedKeyBag]?.[0]
      if (!certBag?.cert || !keyBag?.key) throw new Error('missing bags')
      cert = certBag.cert as forge.pki.Certificate
      return { cert, keyPem: f.pki.privateKeyToPem(keyBag.key) }
    } catch {
      throw new Error('Invalid P12 file or incorrect password')
    }
  }
  if (looksPem) cert = f.pki.certificateFromPem(certBuf.toString('utf8'))
  else cert = f.pki.certificateFromDer(f.asn1.fromDer(f.util.decode64(certBuf.toString('base64'))) as unknown as string)
  const keyPem = source.keyBase64 ? Buffer.from(source.keyBase64, 'base64').toString('utf8') : ''
  if (!keyPem.trim()) throw new Error('A private key file is required')
  try {
    f.pki.privateKeyFromPem(keyPem)
  } catch {
    throw new Error('Invalid private key (PEM)')
  }
  return { cert, keyPem }
}

export class CustomCertStore {
  private file: string
  private rootCertPem = ''
  private rootKeyPem = ''

  constructor(userDataDir: string) {
    const dir = path.join(userDataDir, 'custom-certificates')
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, 'server.json')
    const rootPemPath = path.join(dir, 'custom-root.pem')
    const rootKeyPath = path.join(dir, 'custom-root.key')
    try {
      if (fs.existsSync(rootPemPath) && fs.existsSync(rootKeyPath)) {
        this.rootCertPem = fs.readFileSync(rootPemPath, 'utf8')
        this.rootKeyPem = fs.readFileSync(rootKeyPath, 'utf8')
        f.pki.certificateFromPem(this.rootCertPem)
        f.pki.privateKeyFromPem(this.rootKeyPem)
      }
    } catch {
      this.rootCertPem = ''
      this.rootKeyPem = ''
    }
  }

  private read(): StoredEntry[] {
    try {
      const list = JSON.parse(fs.readFileSync(this.file, 'utf8')) as StoredEntry[]
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  private write(list: StoredEntry[]): void {
    fs.writeFileSync(this.file, JSON.stringify(list, null, 1), 'utf8')
  }

  /** Import one per-host certificate; replaces an existing host+port match. */
  importHostCert(host: string, port: number, source: ImportSource, id?: string): { entry: CustomHostCertificate; info: ImportedCertInfo } {
    const { cert, keyPem } = decodeCert(source)
    const certPem = f.pki.certificateToPem(cert)
    const info = certInfo(cert)
    const list = this.read().filter((e) => !(e.host === host && e.port === port))
    const entry: StoredEntry = { id: id ?? `cc-${Date.now().toString(36)}`, host, port, certPem, keyPem }
    list.push(entry)
    this.write(list)
    return {
      entry: { id: entry.id, host, port, certPem, keyPem, subject: info.subject, notBefore: info.notBefore, notAfter: info.notAfter },
      info
    }
  }

  removeHostCert(id: string): number {
    const list = this.read()
    const kept = list.filter((e) => e.id !== id)
    this.write(kept)
    return list.length - kept.length
  }

  /** Import a custom root CA used to sign leaf certificates. */
  importRoot(source: ImportSource): { info: ImportedCertInfo } {
    const { cert, keyPem } = decodeCert(source)
    const dir = path.dirname(this.file)
    this.rootCertPem = f.pki.certificateToPem(cert)
    this.rootKeyPem = keyPem
    fs.writeFileSync(path.join(dir, 'custom-root.pem'), this.rootCertPem, 'utf8')
    fs.writeFileSync(path.join(dir, 'custom-root.key'), this.rootKeyPem, 'utf8')
    return { info: certInfo(cert) }
  }

  removeRoot(): void {
    const dir = path.dirname(this.file)
    this.rootCertPem = ''
    this.rootKeyPem = ''
    for (const name of ['custom-root.pem', 'custom-root.key']) {
      try {
        fs.unlinkSync(path.join(dir, name))
      } catch {
        /* ignore */
      }
    }
  }

  /** Everything the engine needs, applied via the customCerts message. */
  enginePayload(): { root: { certPem: string; keyPem: string } | null; hostCerts: { host: string; port: number; certPem: string; keyPem: string }[] } {
    const rootValid =
      this.rootCertPem.trim() !== '' &&
      this.rootKeyPem.trim() !== '' &&
      (() => {
        try {
          f.pki.certificateFromPem(this.rootCertPem)
          f.pki.privateKeyFromPem(this.rootKeyPem)
          return true
        } catch {
          return false
        }
      })()
    return {
      root: rootValid ? { certPem: this.rootCertPem, keyPem: this.rootKeyPem } : null,
      hostCerts: this.read().map((e) => ({ host: e.host, port: e.port, certPem: e.certPem, keyPem: e.keyPem }))
    }
  }

  /** Full UI state (Certificate window). */
  state(): CustomCertificatesState {
    const root = this.rootCertPem
      ? (() => {
          try {
            return certInfo(f.pki.certificateFromPem(this.rootCertPem))
          } catch {
            return null
          }
        })()
      : null
    return {
      root: root ? { subject: root.subject, notBefore: root.notBefore, notAfter: root.notAfter, fingerprintSha256: root.fingerprintSha256 } : null,
      hostCerts: this.read().map((e) => {
        let subject = ''
        let notBefore: number | undefined
        let notAfter: number | undefined
        try {
          const info = certInfo(f.pki.certificateFromPem(e.certPem))
          subject = info.subject
          notBefore = info.notBefore
          notAfter = info.notAfter
        } catch {
          /* ignore */
        }
        return { id: e.id, host: e.host, port: e.port, certPem: e.certPem, keyPem: e.keyPem, subject, notBefore, notAfter }
      })
    }
  }
}
