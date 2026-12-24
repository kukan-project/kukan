/// <reference types="node" />
import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  streamToBuffer,
  streamToTempFile,
  cleanupTempFile,
  removeStaleWorkerTemp,
} from '../../pipeline/node-utils'

// detectEncoding / bufferToUtf8 / streamLines tests live in packages/shared
// (encoding-node.test.ts, lines-node.test.ts)

/**
 * Run `fn` with `tmpdir()` pointing at a directory only it looks in: tmpdir()
 * reads TMPDIR on every call.
 */
async function inOwnTmpdir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'kukan-test-'))
  const saved = process.env.TMPDIR
  process.env.TMPDIR = root
  try {
    await fn(root)
  } finally {
    // Assigned undefined, it would read as the string "undefined"
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
    await rm(root, { recursive: true, force: true })
  }
}

describe('streamToBuffer', () => {
  it('should collect stream chunks into a single Buffer', async () => {
    const stream = Readable.from([Buffer.from('hello '), Buffer.from('world')])
    const result = await streamToBuffer(stream)
    expect(result.toString()).toBe('hello world')
  })

  it('should cap at maxBytes and include the cap-crossing chunk so truncation is detectable', async () => {
    const stream = Readable.from([Buffer.from('hello '), Buffer.from('world')])
    const result = await streamToBuffer(stream, 5)
    // First chunk (6 bytes "hello ") crosses the 5-byte cap; it is included and
    // the stream is then destroyed, so length >= maxBytes signals truncation.
    expect(result.length).toBeGreaterThanOrEqual(5)
    expect(result.toString()).toBe('hello ')
  })

  it('should return the whole stream when under maxBytes (no truncation)', async () => {
    const stream = Readable.from([Buffer.from('ab'), Buffer.from('cd')])
    const result = await streamToBuffer(stream, 100)
    expect(result.toString()).toBe('abcd')
    expect(result.length).toBeLessThan(100)
  })

  it('should handle empty stream', async () => {
    const stream = Readable.from([])
    const result = await streamToBuffer(stream)
    expect(result.length).toBe(0)
  })
})

describe('streamToTempFile + cleanupTempFile', () => {
  it('should sanitize extension to prevent path traversal', async () => {
    const stream = Readable.from([Buffer.from('x')])
    const filePath = await streamToTempFile(stream, '../../../etc/passwd')
    expect(filePath).toMatch(/data\.etcpasswd$/)
    await cleanupTempFile(filePath)
  })

  it('should write stream to a temp file and clean up', async () => {
    const content = 'temp file content'
    const stream = Readable.from([Buffer.from(content)])

    const filePath = await streamToTempFile(stream)
    expect(existsSync(filePath)).toBe(true)

    const written = await readFile(filePath, 'utf-8')
    expect(written).toBe(content)

    await cleanupTempFile(filePath)
    expect(existsSync(filePath)).toBe(false)
  })

  it('leaves nothing behind when the stream fails', async () => {
    await inOwnTmpdir(async (root) => {
      const failing = new Readable({
        read() {
          this.destroy(new Error('broken download'))
        },
      })
      await expect(streamToTempFile(failing)).rejects.toThrow('broken download')
      expect(await readdir(root)).toEqual([])
    })
  })
})

describe('removeStaleWorkerTemp', () => {
  it("removes the worker's own directories left untouched, and nothing else", async () => {
    await inOwnTmpdir(async (root) => {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
      for (const name of ['kukan-heavy-a', 'kukan-worker-b', 'kukan-lake-tmp-c']) {
        await mkdir(join(root, name))
      }
      await utimes(join(root, 'kukan-heavy-a'), twoHoursAgo, twoHoursAgo)
      // Spared however old: the lake's spill is the web's as well as the worker's
      await utimes(join(root, 'kukan-lake-tmp-c'), twoHoursAgo, twoHoursAgo)

      expect(await removeStaleWorkerTemp(60 * 60 * 1000)).toBe(1)
      expect((await readdir(root)).sort()).toEqual(['kukan-lake-tmp-c', 'kukan-worker-b'])
    })
  })
})
