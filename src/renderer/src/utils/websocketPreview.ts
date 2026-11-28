import { base64ToBytes } from './bodyText'
import { decodeMessagePack } from './messagepack'
import { decodeProtobuf, renderProtoTree } from './protobuf'

export function inspectWebSocketPayload(base64: string): { text: string; json?: unknown; messagepack?: unknown; protobuf?: string } {
  const bytes = base64ToBytes(base64)
  let text = '', json: unknown, messagepack: unknown, protobuf: string | undefined
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); json = JSON.parse(text) } catch { /* binary or non-JSON */ }
  if (!text) text = new TextDecoder('utf-8').decode(bytes)
  if (json === undefined) {
    try { messagepack = decodeMessagePack(bytes) } catch { /* not MessagePack */ }
    const decoded = decodeProtobuf(base64)
    if (decoded && decoded.fields.length && !decoded.truncated) protobuf = renderProtoTree(decoded.fields)
  }
  return { text, json, messagepack, protobuf }
}
