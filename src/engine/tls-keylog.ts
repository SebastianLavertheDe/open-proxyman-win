// TLS key log capture: writes NSS key log format lines (used by Wireshark
// to decrypt TLS sessions). Best-effort only: failures never break traffic.
import * as fs from 'node:fs'
import * as path from 'node:path'

export class TLSKeyLog {
  private stream: fs.WriteStream | null = null
  private filePath: string | null = null

  /** Open (append) or close the key log stream. */
  configure(enabled: boolean, filePath?: string): void {
    if (!enabled) {
      this.close()
      return
    }
    if (!filePath) return
    if (this.stream && this.filePath === filePath) return // already open for this file
    this.close()
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
    } catch {
      // mkdir failures surface on the write stream below
    }
    try {
      this.stream = fs.createWriteStream(filePath, { flags: 'a' })
      this.stream.on('error', () => {
        // swallow: losing keylog lines must never break proxied traffic
      })
      this.filePath = filePath
    } catch {
      this.stream = null
      this.filePath = null
    }
  }

  /** Append one NSS key log line (newline added when missing). Safe when disabled. */
  writeLine(line: string): void {
    const stream = this.stream
    if (!stream) return
    try {
      stream.write(line.endsWith('\n') ? line : line + '\n')
    } catch {
      // best-effort only
    }
  }

  close(): void {
    if (this.stream) {
      try {
        this.stream.end()
      } catch {
        // ignore
      }
    }
    this.stream = null
    this.filePath = null
  }
}
