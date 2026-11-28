// Minimal ambient types for node-forge (the package ships no bundled types and
// adding @types/node-forge would be a new npm dependency). Only the API surface
// used by src/engine/certs.ts is declared.
declare module 'node-forge' {
  export interface Binary {
    toHex(): string
    getBytes(): string
  }

  export interface MessageDigest {
    update(data: string): MessageDigest
    digest(): Binary
  }

  export namespace pki {
    interface CertificateField {
      name?: string
      shortName?: string
      value?: string
      type?: string
    }

    interface CertificateSubject {
      attributes: CertificateField[]
    }

    interface Certificate {
      publicKey: unknown
      serialNumber: string
      validity: { notBefore: Date; notAfter: Date }
      subject: CertificateSubject
      setSubject(attrs: CertificateField[]): void
      setIssuer(attrs: CertificateField[]): void
      setExtensions(exts: unknown[]): void
      sign(key: unknown, md?: unknown): void
    }

    type PrivateKey = unknown

    interface KeyPair {
      publicKey: unknown
      privateKey: unknown
    }

    interface Rsa {
      generateKeyPair(bits: number): KeyPair
    }
    const rsa: Rsa

    function createCertificate(): Certificate
    function certificateFromPem(pem: string): Certificate
    function certificateToPem(cert: Certificate): string
    function publicKeyFromPem(pem: string): unknown
    function privateKeyFromPem(pem: string): PrivateKey
    function privateKeyToPem(key: PrivateKey): string
    function certificateToAsn1(cert: Certificate): unknown
  }

  export namespace md {
    const sha256: { create(): MessageDigest }
  }

  export namespace asn1 {
    function toDer(obj: unknown): { getBytes(): string }
  }

  export namespace random {
    function getBytesSync(count: number): string
  }
}
