import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createPrivateKey, randomUUID, X509Certificate } from 'node:crypto'
import * as forge from 'node-forge'
import type { ClientTLSIdentity } from '../shared/protocol'
export interface IdentityImport { id?: string; host: string; port: number; mode: 'p12' | 'pemder'; certPath: string; keyPath?: string; passphrase?: string }
export async function importClientIdentity(directory: string, input: IdentityImport): Promise<ClientTLSIdentity> {
  if (!input.host.trim() || /[\s/?#]/.test(input.host) || !Number.isInteger(input.port) || input.port < 0 || input.port > 65535) throw new Error('Invalid Host or Port')
  let certPem: string, keyPem: string
  const certificate = await fs.readFile(input.certPath)
  if (input.mode === 'p12') {
    const f = forge as any
    const p12 = f.pkcs12.pkcs12FromAsn1(f.asn1.fromDer(certificate.toString('binary')), input.passphrase ?? '')
    const certs = p12.getBags({ bagType: f.pki.oids.certBag })[f.pki.oids.certBag] ?? []
    const keys = p12.getBags({ bagType: f.pki.oids.pkcs8ShroudedKeyBag })[f.pki.oids.pkcs8ShroudedKeyBag] ?? []
    const plain = p12.getBags({ bagType: f.pki.oids.keyBag })[f.pki.oids.keyBag] ?? []
    const key = keys[0]?.key ?? plain[0]?.key
    if (!key || !certs[0]?.cert) throw new Error('Invalid P12 file or passphrase')
    const leaf = certs.find((bag: any) => bag.cert?.publicKey?.n?.equals(key.n)) ?? certs[0]
    certPem = [leaf, ...certs.filter((bag: any) => bag !== leaf)].map((bag: any) => f.pki.certificateToPem(bag.cert)).join('\n')
    keyPem = f.pki.privateKeyToPem(key)
  } else {
    certPem = certificate.toString().includes('-----BEGIN') ? certificate.toString() : new X509Certificate(certificate).toString()
    const keyData = await fs.readFile(input.keyPath ?? '')
    let key
    if (keyData.toString().includes('-----BEGIN')) key = createPrivateKey({ key: keyData, passphrase: input.passphrase })
    else {
      for (const type of ['pkcs8', 'pkcs1', 'sec1'] as const) { try { key = createPrivateKey({ key: keyData, format: 'der', type, passphrase: input.passphrase }); break } catch { /* try another DER key encoding */ } }
      if (!key) throw new Error('Invalid private key')
    }
    keyPem = key.export({ format: 'pem', type: 'pkcs8' }).toString()
  }
  if (!new X509Certificate(certPem).checkPrivateKey(createPrivateKey(keyPem))) throw new Error('Certificate and private key do not match')
  const id = input.id && /^[\w-]{1,100}$/.test(input.id) ? input.id : randomUUID()
  const folder = path.join(directory, 'client-identities', id)
  await fs.mkdir(folder, { recursive: true })
  const certPath = path.join(folder, 'certificate.pem'), keyPath = path.join(folder, 'private-key.pem')
  await fs.writeFile(certPath, certPem); await fs.writeFile(keyPath, keyPem, { mode: 0o600 })
  return { id, enabled: true, host: input.host.trim(), port: input.port, certPath, keyPath }
}
