// CA certificate install/trust/export via certutil (current user store).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'

const exec = promisify(execFile)

// certutil normally emits the Windows console code page (e.g. CP936), not UTF-8.
// Its Unicode switch makes stdout and stderr deterministic on every locale.
const certutilOptions = { timeout: 30000, windowsHide: true, encoding: 'utf16le' as const }

function certificateError(error: unknown): string {
  const err = error as { stderr?: string; stdout?: string; message?: string }
  return (err.stderr?.trim() || err.stdout?.trim() || err.message || 'Certificate operation failed').replace(/\uFEFF/g, '').trim()
}

export interface CertificateOps {
  /** Write CA PEM to disk and return its path + thumbprint */
  persistCa(caPem: string, dataDir: string): { pemPath: string; thumbprintSha1: string }
  install(pemPath: string): Promise<{ ok: boolean; message: string }>
  remove(thumbprintSha1: string): Promise<{ ok: boolean; message: string }>
  isInstalled(thumbprintSha1: string): Promise<boolean>
}

function derThumbprintSha1(pem: string): string {
  const base64 = pem
    .replace(/-----BEGIN CERTIFICATE-----/, '')
    .replace(/-----END CERTIFICATE-----/, '')
    .replace(/\s+/g, '')
  const der = Buffer.from(base64, 'base64')
  return crypto.createHash('sha1').update(der).digest('hex').toUpperCase()
}

export const certificateOps: CertificateOps = {
  persistCa(caPem: string, dataDir: string) {
    const dir = path.join(dataDir, 'ca')
    fs.mkdirSync(dir, { recursive: true })
    const pemPath = path.join(dir, 'openproxyman-ca.pem')
    fs.writeFileSync(pemPath, caPem, 'utf8')
    return { pemPath, thumbprintSha1: derThumbprintSha1(caPem) }
  },

  async install(pemPath: string) {
    try {
      // -user: current user store (no UAC), Root: trusted root CAs
      await exec('certutil', ['-Unicode', '-user', '-f', '-addstore', 'Root', pemPath], certutilOptions)
      return { ok: true, message: 'Certificate installed in the CurrentUser Root store.' }
    } catch (err) {
      return { ok: false, message: certificateError(err) }
    }
  },

  async remove(thumbprintSha1: string) {
    try {
      await exec('certutil', ['-Unicode', '-user', '-delstore', 'Root', thumbprintSha1.replace(/:/g, '')], certutilOptions)
      return { ok: true, message: 'Certificate removed from CurrentUser Root store' }
    } catch (err) {
      return { ok: false, message: certificateError(err) }
    }
  },

  async isInstalled(thumbprintSha1: string) {
    try {
      const { stdout } = await exec('certutil', ['-Unicode', '-user', '-store', 'Root'], certutilOptions)
      const flat = stdout.replace(/\s+/g, ' ')
      return flat.includes(thumbprintSha1.replace(/:/g, ''))
    } catch {
      return false
    }
  }
}
