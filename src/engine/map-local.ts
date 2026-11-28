import { validateHeaderName, validateHeaderValue } from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HeaderEntry, MapLocalRule } from '../shared/protocol'
type ReadResult = { ok: true; data: Buffer; resolvedPath: string } | { ok: false; status: number; message: string; resolvedPath?: string }
type Response = { ok: true; status: number; statusMessage?: string; headers: HeaderEntry[]; data: Buffer; resolvedPath: string } | { ok: false; status: number; message: string; resolvedPath?: string }
const fileBytes = (file: string): Buffer => fs.readFileSync(file.startsWith('~/') || file.startsWith('~\\') ? path.join(os.homedir(), file.slice(2)) : file)

export function parseHttpResponse(message: string): { status: number; statusMessage: string; headers: HeaderEntry[]; data: Buffer } {
  const split = /\r?\n\r?\n/.exec(message)
  if (!split) throw new Error('HTTP message requires a blank line between headers and body.')
  const head = message.slice(0, split.index).split(/\r?\n/)
  const status = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(head.shift() ?? '')
  if (!status || Number(status[1]) < 100 || Number(status[1]) > 599) throw new Error('Invalid HTTP response status line.')
  const headers = head.map((line) => {
    const index = line.indexOf(':')
    if (index <= 0 || /[\r\n]/.test(line)) throw new Error('Invalid HTTP header.')
    const name = line.slice(0, index).trim(), value = line.slice(index + 1).trim()
    validateHeaderName(name); validateHeaderValue(name, value)
    return { name, value }
  }).filter((h) => !['content-length', 'transfer-encoding', 'connection'].includes(h.name.toLowerCase()))
  const body = message.slice(split.index + split[0].length)
  const directive = /^\s*<FILE_URL="([^"]+)">\s*$/.exec(body)
  const data = directive ? fileBytes(directive[1]) : Buffer.from(body, 'utf8')
  headers.push({ name: 'Content-Length', value: String(data.length) })
  return { status: Number(status[1]), statusMessage: status[2] ?? '', headers, data }
}

export function mapLocalResponse(rule: MapLocalRule, requestPath: string, read: (pattern: string, requestPath: string, filePath: string, directory: boolean) => ReadResult): Response {
  try {
    if (rule.responseMessage) return { ok: true, resolvedPath: '<HTTP Message>', ...parseHttpResponse(rule.responseMessage) }
    const source = read(rule.url, requestPath, rule.filePath, !!rule.isDirectory)
    if (!source.ok) return source
    if (/^HTTP\/1\.[01]\s+\d{3}/.test(source.data.subarray(0, 32).toString())) return { ok: true, resolvedPath: source.resolvedPath, ...parseHttpResponse(source.data.toString('utf8')) }
    return { ...source, status: rule.statusCode ?? 200, headers: [{ name: 'Content-Type', value: rule.contentType ?? contentType(source.resolvedPath) }, { name: 'Content-Length', value: String(source.data.length) }] }
  } catch (error) { return { ok: false, status: 502, message: `File is Missing or Invalid! ${(error as Error).message}` } }
}
function contentType(file: string): string {
  return ({ '.htm': 'text/html', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.webp': 'image/webp', '.json': 'application/json', '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.txt': 'text/plain', '.xml': 'application/xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' } as Record<string, string>)[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
}
