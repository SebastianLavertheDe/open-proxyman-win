import { it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'

it('decodes malicious nested protobuf in a bounded child process', () => {
  const directory = mkdtempSync(join(tmpdir(), 'opx-protobuf-complexity-'))
  try {
    const modulePath = join(directory, 'decoder.cjs')
    const source = readFileSync(new URL('../../src/renderer/src/utils/protobuf.ts', import.meta.url), 'utf8')
    writeFileSync(
      modulePath,
      transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } })
        .outputText
    )
    // A separate process makes an exponential regression fail safely rather
    // than blocking Vitest's event loop. This is a generous execution limit,
    // not a machine-dependent performance threshold.
    const script = `
      const assert = require('node:assert/strict')
      const { decodeProtobuf } = require(${JSON.stringify(modulePath)})
      function varint(value) {
        const bytes = []
        while (value >= 128) { bytes.push((value & 127) | 128); value >>>= 7 }
        return [...bytes, value]
      }
      function nested(depth, padding = false) {
        let bytes = [8, 1]
        for (let i = 0; i < depth; i++) {
          bytes = [10, ...varint(bytes.length), ...bytes, ...(padding ? [8, 0] : [])]
        }
        return Buffer.from(bytes).toString('base64')
      }
      const result = decodeProtobuf(nested(26))
      let field = result.fields[0], depth = 0
      while (field.children) { field = field.children[0]; depth++ }
      assert.equal(depth, 26)
      assert.equal(field.summary, 'varint 1')
      // The explicit depth guard must also handle much deeper input without
      // recursing all the way through an attacker-controlled tree.
      const deep = decodeProtobuf(nested(1000, true))
      assert.ok(deep.fields.length)
      let level = deep.fields, expanded = 0
      while (level[0].children) { level = level[0].children; expanded++ }
      assert.ok(expanded <= 64)
      console.log('nested protobuf decoded')
    `
    const output = execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    })
    expect(output.trim()).toBe('nested protobuf decoded')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 10_000)
