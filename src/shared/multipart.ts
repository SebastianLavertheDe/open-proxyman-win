export interface MultipartPart { id: string; name: string; value: string; filename?: string; contentType?: string; base64?: string }
/** Binary-safe multipart encoder. Browser and Node use the same implementation. */
export function encodeMultipart(parts: MultipartPart[], boundary: string): Uint8Array {
  const encoder = new TextEncoder(), chunks: Uint8Array[] = []
  const quoted = (value: string): string => value.replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  for (const part of parts) {
    const disposition = `Content-Disposition: form-data; name="${quoted(part.name)}"${part.filename !== undefined ? `; filename="${quoted(part.filename)}"` : ''}`
    chunks.push(encoder.encode(`--${boundary}\r\n${disposition}\r\n${part.contentType ? `Content-Type: ${part.contentType.replace(/[\r\n]/g, '')}\r\n` : ''}\r\n`))
    chunks.push(part.base64 !== undefined ? Uint8Array.from(atob(part.base64), c => c.charCodeAt(0)) : encoder.encode(part.value))
    chunks.push(encoder.encode('\r\n'))
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`))
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0)); let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
  return result
}
