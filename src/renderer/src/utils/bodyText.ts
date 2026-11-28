export function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0))
}
export function bytesToBase64(value: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < value.length; offset += 32768) binary += String.fromCharCode(...value.subarray(offset, offset + 32768))
  return btoa(binary)
}
export function base64ToText(value: string): string { return new TextDecoder().decode(base64ToBytes(value)) }
export function utf8ToBase64(value: string): string { return bytesToBase64(new TextEncoder().encode(value)) }
export function utf8Length(value: string): number { return new TextEncoder().encode(value).length }
export function b64ToUtf8(value: string): string { try { return base64ToText(value) } catch { return '' } }

