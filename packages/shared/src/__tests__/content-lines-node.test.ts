/// <reference types="node" />
import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { lineText, streamLines } from '../content-lines-node'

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

describe('lineText', () => {
  /** The pattern the loop replaced, for lines short enough to run it on */
  const byPattern = (line: string) =>
    line
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  it('reads a line as the tag-stripping pattern did', () => {
    const lines = [
      '<html><body><h1>Title</h1><p>Hello <b>world</b></p></body></html>',
      '<a href="x">link</a> and <img src="y" alt="z"> text',
      'no tags at all',
      '',
      '   ',
      '<br>',
      'a < b and c > d',
      'unclosed <tag at the end',
      '<<nested>> brackets',
      '<a<b>c',
      'x > y <p>z</p> <',
      '>leading close<i>t</i>',
      '\t<td>東京</td>\t<td>大阪</td>\t',
    ]
    for (const line of lines) expect(lineText(line), line).toBe(byPattern(line))
  })

  it('reads a line of nothing but tags without a piece for each', () => {
    expect(lineText('<>'.repeat(500_000))).toBe('')
    expect(lineText(`${'<i></i>'.repeat(100_000)}end`)).toBe('end')
  })

  it('keeps an unclosed run of brackets as text without rescanning it', () => {
    const run = '<'.repeat(200_000)
    expect(lineText(`<p>head</p>${run}`)).toBe(`head ${run}`)
    expect(lineText(`${run}>`)).toBe('')
  })
})
