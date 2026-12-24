/// <reference types="node" />
import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { zstdCompressSync } from 'node:zlib'
import { PayloadTooLargeError } from '../errors'
import { ARTIFACT_LINE_MAX_CHARS, streamLines, zstdLines } from '../lines-node'

describe('zstdLines', () => {
  it('fails at a line over the limit, giving those before it', async () => {
    const longest = 'x'.repeat(ARTIFACT_LINE_MAX_CHARS)
    const artifact = zstdCompressSync(`${longest}\n${longest}y\nz\n`)
    const lengths: number[] = []
    const read = async () => {
      for await (const line of zstdLines(Readable.from([artifact]))) lengths.push(line.length)
    }
    await expect(read()).rejects.toThrow(PayloadTooLargeError)
    expect(lengths).toEqual([ARTIFACT_LINE_MAX_CHARS])
  })

  it('cuts such a line and reads on where the caller is told', async () => {
    const artifact = zstdCompressSync(`${'x'.repeat(ARTIFACT_LINE_MAX_CHARS + 1)}\nz\n`)
    let cuts = 0
    const lengths: number[] = []
    for await (const line of zstdLines(Readable.from([artifact]), () => cuts++)) {
      lengths.push(line.length)
    }
    expect(lengths).toEqual([ARTIFACT_LINE_MAX_CHARS, 1])
    expect(cuts).toBe(1)
  })
})

describe('streamLines', () => {
  it('should yield lines from a simple stream', async () => {
    const stream = Readable.from(Buffer.from('line1\nline2\nline3'))
    const lines: string[] = []
    for await (const line of streamLines(stream)) {
      lines.push(line)
    }
    expect(lines).toEqual(['line1', 'line2', 'line3'])
  })

  it('should handle stream with no newlines', async () => {
    const stream = Readable.from(Buffer.from('single line'))
    const lines: string[] = []
    for await (const line of streamLines(stream)) {
      lines.push(line)
    }
    expect(lines).toEqual(['single line'])
  })

  it('should handle empty stream', async () => {
    const stream = Readable.from(Buffer.from(''))
    const lines: string[] = []
    for await (const line of streamLines(stream)) {
      lines.push(line)
    }
    expect(lines).toEqual([])
  })

  it('should handle trailing newline without extra empty line', async () => {
    const stream = Readable.from(Buffer.from('a\nb\n'))
    const lines: string[] = []
    for await (const line of streamLines(stream)) {
      lines.push(line)
    }
    expect(lines).toEqual(['a', 'b'])
  })

  it('should handle multi-byte characters split across chunks', async () => {
    // '東' = E6 9D B1 in UTF-8. Split it across two chunks.
    const chunk1 = Buffer.from([0x41, 0x0a, 0xe6, 0x9d]) // 'A\n' + first 2 bytes of '東'
    const chunk2 = Buffer.from([0xb1, 0x0a, 0x42]) // last byte of '東' + '\nB'

    const stream = new Readable({
      read() {
        this.push(chunk1)
        this.push(chunk2)
        this.push(null)
      },
    })

    const lines: string[] = []
    for await (const line of streamLines(stream)) {
      lines.push(line)
    }
    expect(lines).toEqual(['A', '東', 'B'])
  })

  it('reads a Shift_JIS stream a chunk at a time, a character split across two', async () => {
    // '東' = 93 8C in Shift_JIS
    const stream = Readable.from([Buffer.from([0x41, 0x0a, 0x93]), Buffer.from([0x8c, 0x0a, 0x42])])
    const lines: string[] = []
    for await (const line of streamLines(stream, 'SJIS')) lines.push(line)
    expect(lines).toEqual(['A', '東', 'B'])
  })

  it('joins a line that runs across many chunks once, keeping empty lines', async () => {
    const chunks = [...Array.from({ length: 1000 }, () => Buffer.from('x')), Buffer.from('\n\ny')]
    const lines: string[] = []
    for await (const line of streamLines(Readable.from(chunks))) lines.push(line)
    expect(lines).toEqual(['x'.repeat(1000), '', 'y'])
  })

  it('drops what a line holds past the cap, wherever the chunks fall, and keeps the next line', async () => {
    const chunks = [
      Buffer.from('abc'),
      Buffer.from('defgh'),
      Buffer.from('ij\nklmnopq\nr'),
      Buffer.from('stuvwxyz'),
    ]
    const lines: string[] = []
    let cuts = 0
    for await (const line of streamLines(Readable.from(chunks), 'utf-8', 4, () => cuts++)) {
      lines.push(line)
    }
    expect(lines).toEqual(['abcd', 'klmn', 'rstu'])
    expect(cuts).toBeGreaterThan(0)
  })

  it('tells of no cut where every line fits the cap', async () => {
    const lines: string[] = []
    let cuts = 0
    const stream = Readable.from([Buffer.from('abcd\nef'), Buffer.from('gh\n')])
    for await (const line of streamLines(stream, 'utf-8', 4, () => cuts++)) lines.push(line)
    expect(lines).toEqual(['abcd', 'efgh'])
    expect(cuts).toBe(0)
  })

  it('ends a line at a newline alone, not at U+2028 or U+2029', async () => {
    const lines: string[] = []
    for await (const line of streamLines(Readable.from(Buffer.from('a\u2028b\u2029c\nd')))) {
      lines.push(line)
    }
    expect(lines).toEqual(['a\u2028b\u2029c', 'd'])
  })

  it('should handle large number of lines across multiple chunks', async () => {
    const text = Array.from({ length: 1000 }, (_, i) => `line${i}`).join('\n')
    const stream = Readable.from(Buffer.from(text))
    const lines: string[] = []
    for await (const line of streamLines(stream)) {
      lines.push(line)
    }
    expect(lines).toHaveLength(1000)
    expect(lines[0]).toBe('line0')
    expect(lines[999]).toBe('line999')
  })
})
