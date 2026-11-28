import type { Transaction } from '../shared/protocol'
import type { CaptureStore } from './capture'
import type { ScriptFlowContext } from './scripting'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

/** Body-file tools share the same explicit buffer bound as body editing. */
export async function readScriptBody(file: string): Promise<Buffer> {
  if (file.startsWith('~/') || file.startsWith('~\\')) file = path.join(os.homedir(), file.slice(2))
  const handle = await fs.open(file, 'r')
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length
      if (size > 32 * 1024 * 1024) throw Error('Script body file exceeds 32 MiB tool buffer')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } finally { await handle.close() }
}

export function scriptFlow(t: Transaction): ScriptFlowContext {
  return {
    id: t.id, clientName: t.client?.displayName ?? t.client?.processName,
    clientPath: t.client?.executablePath, clientIpAddress: t.clientAddress,
    clientPort: t.clientPort, serverIpAddress: t.remoteAddress,
    serverPort: t.request.port, remoteDeviceName: t.remoteDeviceName,
    remoteDeviceIP: t.clientAddress && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(t.clientAddress) ? t.clientAddress : undefined,
    mapRemoteOriginalURL: t.mapRemoteOriginalURL
  }
}

const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink', 'brown', 'gray']
export function applyScriptStyle(capture: CaptureStore, id: string, style?: {color?: string; comment?: string}): void {
  if (!style) return
  const patch: Partial<Transaction> = {}
  if (typeof style.comment === 'string') patch.comment = style.comment
  if (style.color) { const index = COLORS.indexOf(style.color.toLowerCase()); if (index >= 0) patch.highlight = index }
  if (Object.keys(patch).length) capture.update(id, patch)
}

export async function scriptRequest(capture: CaptureStore, t: Transaction): Promise<{requestBody: Buffer; requestHeaders: Transaction['request']['headers']}> {
  const detail = await capture.getDetailForExport(t.id, 'request') ?? t
  return {requestBody: Buffer.from(detail.request.body ?? '', 'base64'), requestHeaders: detail.request.headers}
}
