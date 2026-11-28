/** MessagePack 2.0 decoder for captured payloads. Unknown extension values retain
 * their type and bytes; 64-bit integers outside JS's safe range remain decimal
 * strings. Limits protect the inspector from deeply nested/untrusted data. */
export function decodeMessagePack(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0, items = 0
  const need = (size: number): number => {
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.length) throw new Error(`Truncated MessagePack value at byte ${offset}`)
    const start = offset; offset += size; return start
  }
  const unsigned = (size: 1 | 2 | 4): number => { const start = need(size); return size === 1 ? view.getUint8(start) : size === 2 ? view.getUint16(start) : view.getUint32(start) }
  const string = (size: number): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(need(size), offset))
  const binary = (size: number): { $binary: string; byteLength: number } => {
    const start = need(size); let text = ''
    for (let i = start; i < offset; i += 32768) text += String.fromCharCode(...bytes.subarray(i, Math.min(i + 32768, offset)))
    return { $binary: btoa(text), byteLength: size }
  }
  const integer64 = (signed: boolean): number | string => {
    const at = need(8), value = signed ? view.getBigInt64(at) : view.getBigUint64(at)
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString()
  }
  const extension = (size: number): unknown => {
    const type = view.getInt8(need(1)), start = offset
    if (type === -1 && [4, 8, 12].includes(size)) {
      need(size)
      let seconds: bigint, nanos = 0
      if (size === 4) seconds = BigInt(view.getUint32(start))
      else if (size === 8) { const value = view.getBigUint64(start); seconds = value & 0x3ffffffffn; nanos = Number(value >> 34n) }
      else { nanos = view.getUint32(start); seconds = view.getBigInt64(start + 4) }
      if (nanos >= 1e9) throw new Error('Invalid MessagePack timestamp nanoseconds')
      const millis = Number(seconds) * 1000 + Math.floor(nanos / 1e6), date = new Date(millis)
      return { $timestamp: Number.isFinite(date.getTime()) ? date.toISOString() : null, seconds: seconds.toString(), nanoseconds: nanos }
    }
    return { $extension: type, ...binary(size) }
  }
  const read = (depth: number): unknown => {
    if (++items > 100000 || depth > 64) throw new Error('MessagePack inspection limit exceeded')
    const code = unsigned(1)
    if (code <= 0x7f) return code
    if (code >= 0xe0) return code - 256
    const array = (size: number): unknown[] => {
      if (size > bytes.length - offset || size > 100000 - items) throw new Error('Invalid MessagePack array length')
      return Array.from({ length: size }, () => read(depth + 1))
    }
    const map = (size: number): unknown => {
      if (size > (bytes.length - offset) / 2 || size > (100000 - items) / 2) throw new Error('Invalid MessagePack map length')
      const pairs: [unknown, unknown][] = [], result: Record<string, unknown> = Object.create(null)
      let object = true
      for (let i = 0; i < size; i++) {
        const key = read(depth + 1), value = read(depth + 1); pairs.push([key, value])
        if (typeof key !== 'string' || Object.prototype.hasOwnProperty.call(result, key)) object = false
        else Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true })
      }
      return object ? result : { $map: pairs }
    }
    if ((code & 0xe0) === 0xa0) return string(code & 0x1f)
    if ((code & 0xf0) === 0x90) return array(code & 0x0f)
    if ((code & 0xf0) === 0x80) return map(code & 0x0f)
    switch (code) {
      case 0xc0: return null
      case 0xc2: return false
      case 0xc3: return true
      case 0xc4: return binary(unsigned(1))
      case 0xc5: return binary(unsigned(2))
      case 0xc6: return binary(unsigned(4))
      case 0xc7: return extension(unsigned(1))
      case 0xc8: return extension(unsigned(2))
      case 0xc9: return extension(unsigned(4))
      case 0xca: return view.getFloat32(need(4))
      case 0xcb: return view.getFloat64(need(8))
      case 0xcc: return unsigned(1)
      case 0xcd: return unsigned(2)
      case 0xce: return unsigned(4)
      case 0xcf: return integer64(false)
      case 0xd0: return view.getInt8(need(1))
      case 0xd1: return view.getInt16(need(2))
      case 0xd2: return view.getInt32(need(4))
      case 0xd3: return integer64(true)
      case 0xd4: return extension(1)
      case 0xd5: return extension(2)
      case 0xd6: return extension(4)
      case 0xd7: return extension(8)
      case 0xd8: return extension(16)
      case 0xd9: return string(unsigned(1))
      case 0xda: return string(unsigned(2))
      case 0xdb: return string(unsigned(4))
      case 0xdc: return array(unsigned(2))
      case 0xdd: return array(unsigned(4))
      case 0xde: return map(unsigned(2))
      case 0xdf: return map(unsigned(4))
      default: throw new Error(`Reserved MessagePack tag 0x${code.toString(16)}`)
    }
  }
  const value = read(0)
  if (offset !== bytes.length) throw new Error(`Trailing MessagePack data at byte ${offset}`)
  return value
}
