import { describe, expect, it, vi } from 'vitest'
import { gzipSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { GrpcFrameParser } from '../../src/engine/http2'

const LIMIT = 16 * 1024 * 1024

function header(length: number, compressed = false): Buffer {
  const bytes = Buffer.alloc(5)
  bytes[0] = compressed ? 1 : 0
  bytes.writeUInt32BE(length, 1)
  return bytes
}

function frame(payload: Buffer, compressed = false): Buffer {
  return Buffer.concat([header(payload.length, compressed), payload])
}

describe('gRPC incremental message inspection', () => {
  it.each([1, 2, 3, 4, 5])('waits for a complete header and payload when split after byte %i', split => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    const payload = Buffer.from([0, 255, 128, 10, 13, 42])
    const wire = frame(payload)
    parser.push(wire.subarray(0, split))
    expect(onMessage).not.toHaveBeenCalled()
    parser.push(wire.subarray(split, wire.length - 1))
    expect(onMessage).not.toHaveBeenCalled()
    parser.push(wire.subarray(-1))
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(payload, false)
  })

  it('accepts bytewise fragments, coalesced messages and empty messages in wire order', () => {
    const received: Array<[Buffer, boolean]> = []
    const parser = new GrpcFrameParser((body, compressed) => received.push([body, compressed]))
    const first = frame(Buffer.from('第一条'))
    for (const byte of first) parser.push(Buffer.from([byte]))
    parser.push(Buffer.concat([frame(Buffer.alloc(0)), frame(Buffer.from('last')), header(2)]))
    expect(received.map(([body, compressed]) => [body.toString(), compressed])).toEqual([
      ['第一条', false], ['', false], ['last', false]
    ])
    parser.push(Buffer.from('ok'))
    expect(received.at(-1)).toEqual([Buffer.from('ok'), false])
  })

  it('retains independent payload bytes after the input chunk is reused', () => {
    const received: Buffer[] = []
    const parser = new GrpcFrameParser(body => received.push(body))
    const wire = frame(Buffer.from('original'))
    parser.push(wire)
    wire.fill(0)
    expect(received[0]).toEqual(Buffer.from('original'))
    parser.push(frame(Buffer.from('next')))
    expect(received[0]).toEqual(Buffer.from('original'))
  })

  it('decodes gzip while preserving the wire compression flag', () => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    const body = Buffer.from([0, 255, 128, 1, 2, 3])
    parser.push(frame(gzipSync(body), true))
    parser.push(frame(gzipSync(Buffer.alloc(0)), true))
    expect(onMessage.mock.calls).toEqual([[body, true], [Buffer.alloc(0), true]])
  })

  it('preserves malformed gzip as raw bytes and continues with the next message', () => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    const invalid = Buffer.from('not gzip')
    parser.push(Buffer.concat([frame(invalid, true), frame(Buffer.from('next'))]))
    expect(onMessage.mock.calls).toEqual([[invalid, true], [Buffer.from('next'), false]])
  })

  it('accepts a 16 MiB payload even when its last byte arrives separately', () => {
    let received: Buffer | undefined
    const parser = new GrpcFrameParser(body => { received = body })
    const body = Buffer.alloc(LIMIT, 65)
    parser.push(header(body.length))
    parser.push(body.subarray(0, -1))
    expect(received).toBeUndefined()
    parser.push(body.subarray(-1))
    expect(received?.length).toBe(LIMIT)
    expect(received?.equals(body)).toBe(true)
  })

  it('skips an oversized complete message and parses the following frame in the same chunk', () => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    parser.push(Buffer.concat([frame(Buffer.alloc(LIMIT + 1, 65)), frame(Buffer.from('next'))]))
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onMessage.mock.calls[0][0].toString()).toBe('next')
    expect(onMessage.mock.calls[0][1]).toBe(false)
  })

  it('discards exactly an oversized fragmented body without parsing frame-like bytes inside it', () => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    parser.push(header(LIMIT + 1))
    parser.push(Buffer.alloc(LIMIT - 5, 65))
    // These six bytes belong to the discarded body, including an apparent empty frame.
    parser.push(Buffer.concat([frame(Buffer.alloc(0)), Buffer.from([0]), frame(Buffer.from('next'))]))
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onMessage.mock.calls[0][0].toString()).toBe('next')
    expect(onMessage.mock.calls[0][1]).toBe(false)
  })

  it('keeps discarding a declared uint32 maximum body across later chunks', () => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    parser.push(header(0xffffffff))
    for (let i = 0; i < 4; i++) parser.push(frame(Buffer.from('still part of the oversized body')))
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('bounds decompression and still inspects the next message', () => {
    const onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage)
    const compressed = gzipSync(Buffer.alloc(LIMIT + 1, 65))
    expect(compressed.length).toBeLessThan(32 * 1024)
    parser.push(Buffer.concat([frame(compressed, true), frame(Buffer.from('next'))]))
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onMessage.mock.calls[0][0].toString()).toBe('next')
    expect(onMessage.mock.calls[0][1]).toBe(false)
  })

  it('accepts gzip output exactly at the inspection limit', () => {
    let received: Buffer | undefined
    const parser = new GrpcFrameParser(body => { received = body })
    parser.push(frame(gzipSync(Buffer.alloc(LIMIT, 66)), true))
    expect(received?.length).toBe(LIMIT)
    expect(received?.every(byte => byte === 66)).toBe(true)
  })

  it('reports each limit category once and does not report malformed gzip as a size violation', () => {
    const skipped = vi.fn(), onMessage = vi.fn()
    const parser = new GrpcFrameParser(onMessage, skipped)
    parser.push(header(LIMIT + 1))
    parser.push(Buffer.alloc(LIMIT, 65))
    parser.push(Buffer.from([65]))
    parser.push(frame(gzipSync(Buffer.alloc(LIMIT + 1, 65)), true))
    parser.push(frame(gzipSync(Buffer.alloc(LIMIT + 1, 65)), true))
    parser.push(frame(Buffer.from('corrupt gzip'), true))
    expect(skipped.mock.calls).toEqual([
      ['gRPC message exceeds 16 MiB inspection limit'],
      ['gRPC decoded message exceeds 16 MiB inspection limit']
    ])
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(Buffer.from('corrupt gzip'), true)
  })

  it('bounds highly fragmented input and gzip expansion in a watchdog-protected process', () => {
    const directory = mkdtempSync(join(tmpdir(), 'opx-grpc-parser-'))
    try {
      const modulePath = join(directory, 'parser.cjs')
      const source = readFileSync(new URL('../../src/engine/grpc-frame-parser.ts', import.meta.url), 'utf8')
      writeFileSync(modulePath, transpileModule(source, {
        compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 }
      }).outputText)
      const script = `
        const assert = require('node:assert/strict')
        const { gzipSync } = require('node:zlib')
        const { GrpcFrameParser, MAX_GRPC_MESSAGE_BYTES: cap } = require(${JSON.stringify(modulePath)})
        assert.equal(cap, 16 * 1024 * 1024)
        const received = [], skipped = []
        const parser = new GrpcFrameParser(body => received.push(body.length), reason => skipped.push(reason))
        function header(length, compressed = false) {
          const bytes = Buffer.alloc(5); bytes[0] = Number(compressed); bytes.writeUInt32BE(length, 1); return bytes
        }
        const before = process.memoryUsage().arrayBuffers
        const idle = Array.from({ length: 32 }, () => new GrpcFrameParser(() => {}))
        for (const stream of idle) stream.push(header(cap))
        // An idle peer providing only a header cannot reserve a full payload.
        assert.ok(process.memoryUsage().arrayBuffers - before < cap)
        // Quadratic accumulation would repeatedly copy hundreds of GiB here.
        const length = 1024 * 1024, byte = Buffer.from([65])
        parser.push(header(length))
        for (let i = 0; i < length; i++) parser.push(byte)
        const bomb = gzipSync(Buffer.alloc(cap + 1, 65))
        parser.push(Buffer.concat([header(bomb.length, true), bomb, header(1), byte]))
        assert.deepEqual(received, [length, 1])
        assert.equal(skipped.length, 1)
        console.log('bounded gRPC inspection')
      `
      expect(execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8', timeout: 5000, windowsHide: true
      }).trim()).toBe('bounded gRPC inspection')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 10_000)
})
