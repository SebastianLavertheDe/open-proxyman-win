// Root CA + per-host leaf certificate generation (node-forge, original implementation).
// Leaf RSA keys are generated asynchronously on the libuv thread pool
// (node:crypto generateKeyPair) so a new domain never blocks the event loop.
import * as forge from 'node-forge'
import { generateKeyPair as generateKeyPairCallback } from 'node:crypto'
import { promisify } from 'node:util'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { matchHost } from './rules'

export interface CaMaterial {
  caCertPem: string
  caKeyPem: string
  certP12?: Buffer
}

const CA_SUBJECT = {
  commonName: 'OpenProxyman CA (DO NOT TRUST in production)',
  organizationName: 'OpenProxyman',
  countryName: 'US'
}

const CA_VALIDITY_YEARS = 10
const LEAF_VALIDITY_YEARS = 3

function pki(): typeof forge.pki {
  return (forge as unknown as { pki: typeof forge.pki }).pki ?? (require('node-forge').pki)
}

/** Promise-based RSA keygen (libuv thread pool; the main bundle is CJS, so the
 * promise API is reached via promisify rather than the node:crypto/promises
 * subpath, which cannot be require()d). */
const generateKeyPair = promisify(generateKeyPairCallback) as (
  type: 'rsa',
  options: { modulusLength: number; publicKeyEncoding: { type: 'spki' | 'pkcs1'; format: 'pem' }; privateKeyEncoding: { type: 'pkcs8' | 'pkcs1'; format: 'pem' } }
) => Promise<{ publicKey: string; privateKey: string }>

/**
 * Tiny LRU cache (Map insertion order + delete/re-set on access): the oldest
 * entry is evicted one-by-one when full, so a burst of new hosts never
 * discards the whole working set (the previous clear()-on-full behavior made
 * every cached leaf re-sign at once).
 */
export class LruCache<V> {
  private map = new Map<string, V>()

  constructor(private limit: number) {}

  get(key: string): V | undefined {
    const value = this.map.get(key)
    if (value !== undefined) {
      this.map.delete(key)
      this.map.set(key, value) // refresh recency
    }
    return value
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) this.map.delete(key)
    else if (this.map.size >= this.limit) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    this.map.set(key, value)
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    return this.map.size
  }
}

export class CertificateAuthority {
  private caCert: forge.pki.Certificate | null = null
  private caKey: forge.pki.PrivateKey | null = null
  /** leaf cache: true LRU, evicts the oldest entry one-by-one when full */
  private leafCache = new LruCache<{ certPem: string; keyPem: string }>(2048)
  /** per-host leaf issuance jobs, so concurrent SNI hits share one keygen */
  private leafInFlight = new Map<string, Promise<{ certPem: string; keyPem: string }>>()
  private generation = 0
  private leafValidityDays = LEAF_VALIDITY_YEARS * 365

  setLeafValidityDays(days = LEAF_VALIDITY_YEARS * 365): void {
    const next = Math.min(3650, Math.max(1, Math.round(days)))
    if (!Number.isFinite(next) || next === this.leafValidityDays) return
    this.leafValidityDays = next
    this.generation++
    this.leafCache.clear()
    this.leafInFlight.clear()
  }
  /** imported custom CA used to sign leaves (Proxyman "Custom Root Certificate") */
  private customRoot: { cert: forge.pki.Certificate; key: forge.pki.PrivateKey } | null = null
  /** per-host certificates presented during MITM (Proxyman "Custom Certificates") */
  private customHostCerts: { host: string; port: number; certPem: string; keyPem: string }[] = []

  /** True once initialize() has loaded or created the CA. */
  get isInitialized(): boolean {
    return this.caCert !== null && this.caKey !== null
  }

  /** Load persisted CA material or create a new one. */
  initialize(dataDir: string): CaMaterial {
    const caDir = path.join(dataDir, 'ca')
    fs.mkdirSync(caDir, { recursive: true })
    const certPath = path.join(caDir, 'root.pem')
    const keyPath = path.join(caDir, 'root.key')

    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      const certPem = fs.readFileSync(certPath, 'utf8')
      const keyPem = fs.readFileSync(keyPath, 'utf8')
      try {
        this.caCert = pki().certificateFromPem(certPem)
        this.caKey = pki().privateKeyFromPem(keyPem)
        // Ensure leaf cache dir exists; stale leaves are regenerable
        return { caCertPem: certPem, caKeyPem: keyPem }
      } catch {
        // corrupt material: never silently discard — back it up, then regenerate
        this.backupCaMaterial(certPath, keyPath, 'unparseable CA material')
      }
    } else if (fs.existsSync(certPath) || fs.existsSync(keyPath)) {
      // half a keypair: back the leftover up before it gets overwritten
      this.backupCaMaterial(certPath, keyPath, 'incomplete CA keypair')
    }

    const { cert, key } = this.generateCa()
    fs.writeFileSync(certPath, cert, 'utf8')
    fs.writeFileSync(keyPath, key, 'utf8')
    return { caCertPem: cert, caKeyPem: key }
  }

  /** Rename existing CA files aside (timestamp suffix) and log the rebuild. */
  regenerate(dataDir: string): string {
    this.generation++
    const caDir = path.join(dataDir, 'ca')
    fs.mkdirSync(caDir, { recursive: true })
    const material = this.generateCa()
    // Preserve the previous material for recovery before replacing it.
    const suffix = `.backup-${Date.now()}`
    for (const name of ['root.pem', 'root.key']) {
      const file = path.join(caDir, name)
      if (fs.existsSync(file)) fs.copyFileSync(file, file + suffix)
    }
    fs.writeFileSync(path.join(caDir, 'root.pem'), material.cert)
    fs.writeFileSync(path.join(caDir, 'root.key'), material.key)
    this.leafCache.clear()
    this.leafInFlight.clear()
    return material.cert
  }

  private backupCaMaterial(certPath: string, keyPath: string, reason: string): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backedUp: string[] = []
    for (const file of [certPath, keyPath]) {
      if (!fs.existsSync(file)) continue
      const backupPath = `${file}.${stamp}.bak`
      try {
        fs.renameSync(file, backupPath)
        backedUp.push(backupPath)
      } catch {
        /* best-effort: regeneration proceeds, original stays in place on failure */
      }
    }
    console.warn(`[certs] ${reason}; CA regenerated${backedUp.length > 0 ? `, previous files backed up to: ${backedUp.join(', ')}` : ''}`)
  }

  private generateCa(): { cert: string; key: string } {
    const keys = pki().rsa.generateKeyPair(2048)
    const cert = pki().createCertificate()
    cert.publicKey = keys.publicKey
    cert.serialNumber = '01' + cryptoRandomSerial()
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000)
    cert.validity.notAfter = new Date(Date.now() + CA_VALIDITY_YEARS * 365 * 24 * 3600 * 1000)
    const attrs = [
      { name: 'commonName', value: CA_SUBJECT.commonName },
      { name: 'organizationName', value: CA_SUBJECT.organizationName },
      { shortName: 'C', value: CA_SUBJECT.countryName }
    ]
    cert.setSubject(attrs)
    cert.setIssuer(attrs)
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
      { name: 'subjectKeyIdentifier' }
    ])
    cert.sign(keys.privateKey, forge.md.sha256.create())
    const certPem = pki().certificateToPem(cert)
    const keyPem = pki().privateKeyToPem(keys.privateKey)
    this.caCert = cert
    this.caKey = keys.privateKey
    return { cert: certPem, key: keyPem }
  }

  get caCertificatePem(): string {
    return this.caCert ? pki().certificateToPem(this.caCert) : ''
  }

  get caFingerprintSha256(): string {
    if (!this.caCert) return ''
    const der = forge.asn1.toDer(pki().certificateToAsn1(this.caCert)).getBytes()
    const md = forge.md.sha256.create()
    md.update(der)
    return md
      .digest()
      .toHex()
      .replace(/(.{2})/g, '$1:')
      .replace(/:$/, '')
  }

  /**
   * Sign (or look up) the leaf certificate for host (SANs include host +
   * wildcard). RSA-2048 keygen runs on the libuv thread pool via
   * node:crypto's async generateKeyPair — callers must await this.
   */
  async getHostCertificate(host: string, port = 0): Promise<{ certPem: string; keyPem: string }> {
    const key = port ? `${host.toLowerCase()}:${port}` : host.toLowerCase()
    const cached = this.leafCache.get(key)
    if (cached) return cached
    // Proxyman Custom Certificates: present the imported cert/key for a
    // specialized domain (wildcard * and ?, port 0 = all ports)
    const custom = this.matchCustomHostCert(host, port)
    if (custom) return { certPem: custom.certPem, keyPem: custom.keyPem }
    if (!this.caCert || !this.caKey) throw new Error('CA not initialized')
    const inflight = this.leafInFlight.get(key)
    if (inflight) return inflight

    const generation = this.generation
    const job = this.signLeaf(host).then(
      (entry) => {
        if (this.generation === generation) {
          this.leafCache.set(key, entry)
        }
        return entry
      },
      (err: unknown) => {
        throw err
      }
    )
    void job.finally(() => { if (this.leafInFlight.get(key) === job) this.leafInFlight.delete(key) }).catch(() => undefined)
    this.leafInFlight.set(key, job)
    return job
  }

  /** Build the leaf material itself (the only blocking-free keygen step). */
  private async signLeaf(host: string): Promise<{ certPem: string; keyPem: string }> {
    if (!this.caCert || !this.caKey) throw new Error('CA not initialized')
    const signer = this.customRoot ?? { cert: this.caCert, key: this.caKey }
    // Async thread-pool keygen: exports SPKI (public) / PKCS#8 (private) PEM
    // that node-forge parses back into its key objects for signing.
    const { publicKey, privateKey } = await generateKeyPair('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const keys = {
      publicKey: pki().publicKeyFromPem(publicKey),
      privateKey: pki().privateKeyFromPem(privateKey)
    }
    const cert = pki().createCertificate()
    cert.publicKey = keys.publicKey
    cert.serialNumber = '02' + cryptoRandomSerial()
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000)
    cert.validity.notAfter = new Date(Date.now() + this.leafValidityDays * 24 * 3600 * 1000)
    cert.setSubject([{ name: 'commonName', value: host }])
    cert.setIssuer(signer.cert.subject.attributes as forge.pki.CertificateField[])
    const altNames: Array<{ type: number; value: string }> = [{ type: 2, value: host }]
    const base = host.replace(/^\*\./, '')
    if (base !== host) altNames.push({ type: 2, value: base })
    else if (base.split('.').length >= 2 && !isIpLike(base)) {
      altNames.push({ type: 2, value: '*.' + base })
    }
    if (isIpLike(host)) altNames.push({ type: 7, value: host })
    cert.setExtensions([
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames }
    ])
    cert.sign(signer.key, forge.md.sha256.create())

    const certPem = pki().certificateToPem(cert)
    const keyPem = pki().privateKeyToPem(keys.privateKey)
    return { certPem, keyPem }
  }

  /** Use an imported CA (PEM cert + PEM key) to sign leaf certificates. */
  setCustomRoot(certPem: string, keyPem: string): boolean {
    try {
      const cert = pki().certificateFromPem(certPem)
      const key = pki().privateKeyFromPem(keyPem)
      this.customRoot = { cert, key }
      this.leafCache.clear()
      return true
    } catch {
      return false
    }
  }

  clearCustomRoot(): void {
    this.customRoot = null
    this.leafCache.clear()
  }

  getCustomRootInfo(): CertificateInfoPem | null {
    return this.customRoot ? pemCertInfo(this.customRoot.cert) : null
  }

  /** Replace the per-host custom certificate table (Custom Certificates tab). */
  setCustomHostCerts(list: { host: string; port: number; certPem: string; keyPem: string }[]): void {
    this.customHostCerts = Array.isArray(list) ? list : []
    this.leafCache.clear()
  }

  /** Wildcard match (`*`/`?` via matchHost) with port 0 = accept all ports. */
  private matchCustomHostCert(host: string, port: number): { certPem: string; keyPem: string } | undefined {
    const found = this.customHostCerts.find((c) => (c.port === 0 || c.port === port) && matchHost(c.host, host))
    return found ? { certPem: found.certPem, keyPem: found.keyPem } : undefined
  }
}

export interface CertificateInfoPem {
  subject: string
  issuer: string
  notBefore: number
  notAfter: number
  fingerprintSha256: string
}

/** Summarize a forge certificate for UI display. */
export function pemCertInfo(cert: forge.pki.Certificate): CertificateInfoPem {
  const der = forge.asn1.toDer(pki().certificateToAsn1(cert)).getBytes()
  const md = forge.md.sha256.create()
  md.update(der)
  const fingerprint = md
    .digest()
    .toHex()
    .replace(/(.{2})/g, '$1:')
    .replace(/:$/, '')
  const anyCert = cert as unknown as {
    subject: { attributes: Array<{ shortName?: string; name?: string; value: string }> }
    issuer: { attributes: Array<{ shortName?: string; name?: string; value: string }> }
    validity: { notBefore: Date; notAfter: Date }
  }
  const attr = (attrs: Array<{ shortName?: string; name?: string; value: string }>): string => attrs.map((a) => `${a.shortName ?? a.name}=${a.value}`).join(', ')
  return {
    subject: attr(anyCert.subject.attributes),
    issuer: attr(anyCert.issuer.attributes),
    notBefore: anyCert.validity.notBefore.getTime(),
    notAfter: anyCert.validity.notAfter.getTime(),
    fingerprintSha256: fingerprint
  }
}

function isIpLike(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^[0-9a-f:]+:[0-9a-f:]+$/i.test(host)
}

function cryptoRandomSerial(): string {
  const bytes = forge.random.getBytesSync(8) as string
  return Array.from(bytes, (c: string) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')
}
