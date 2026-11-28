// Access Control (Proxyman parity): decide whether a remote device may talk
// to the proxy. Loopback connections are always allowed; remote devices are
// governed by the mode (allow all / disallow all / IP allow list / prompt).
import type { AccessControlConfig } from '@shared/protocol'

export type IpVerdict = 'allow' | 'deny' | 'prompt'

/** Lowercase, strip zone/brackets and the IPv4-mapped ::ffff: prefix. */
export function normalizeIp(ip: string): string {
  let v = String(ip ?? '').trim().toLowerCase()
  if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1)
  const zone = v.indexOf('%')
  if (zone >= 0) v = v.slice(0, zone)
  if (v.startsWith('::ffff:')) v = v.slice(7)
  return v
}

/** Loopback (127.0.0.0/8, ::1, localhost) — the local user is always let in. */
export function isLoopbackAddress(remote: string): boolean {
  const v = normalizeIp(remote)
  if (v === 'localhost' || v === '::1') return true
  if (v.startsWith('127.')) return true
  return false
}

/** Compare two IP literals after normalization (exact match). */
export function sameIp(a: string, b: string): boolean {
  return normalizeIp(a) === normalizeIp(b)
}

/** The decision for one socket, following the Proxyman Access Control modes. */
export function accessControlVerdict(conf: AccessControlConfig | undefined, remote: string): IpVerdict {
  const mode = conf?.mode ?? 'allowAll'
  if (mode === 'allowAll') return 'allow'
  if (isLoopbackAddress(remote)) return 'allow'
  if (mode === 'disallowAll') return 'deny'
  if (mode === 'allowList') {
    const entries = Array.isArray(conf?.entries) ? conf!.entries : []
    return entries.some((e) => e.enabled && sameIp(e.ip, remote)) ? 'allow' : 'deny'
  }
  return 'prompt'
}
