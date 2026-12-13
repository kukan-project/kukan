import { describe, expect, it } from 'vitest'
import {
  SECTION_RULES,
  splitUnits,
  type SplitRules,
  type SplitUnit,
  type UnitPiece,
} from '../../search/content-units'

async function split(pieces: UnitPiece[], rules: SplitRules): Promise<SplitUnit[]> {
  const units: SplitUnit[] = []
  for await (const unit of splitUnits(pieces, rules)) units.push(unit)
  return units
}

/** A unit's text read back from the pieces by its address */
function textAt(pieces: UnitPiece[], u: SplitUnit): string {
  const byLine = new Map(pieces.map((p) => [p.line, p.text]))
  const out: string[] = []
  for (let line = u.lineFrom; line <= u.lineTo; line++) {
    const text = byLine.get(line)
    if (text === undefined || text === '') continue
    const from = line === u.lineFrom ? u.charFrom : 0
    const to = line === u.lineTo ? u.charTo : text.length
    out.push(text.slice(from, to))
  }
  return out.join('\n')
}

const RULES: SplitRules = { min: 10, max: 40 }

describe('splitUnits', () => {
  it('cuts where the section changes, and joins a short one to the next', async () => {
    const pieces: UnitPiece[] = [
      { line: 0, text: 'short', boundary: 'a', heading: 'A', page: 1 },
      { line: 1, text: 'the body of section b', boundary: 'b', heading: 'B', page: 1 },
      { line: 2, text: 'the body of section c', boundary: 'c', heading: 'C', page: 2 },
    ]
    const units = await split(pieces, RULES)
    expect(units.map((u) => u.text)).toEqual([
      'short\nthe body of section b',
      'the body of section c',
    ])
    expect(units[0]).toMatchObject({ heading: 'A', pageFrom: 1, pageTo: 1 })
    expect(units[1]).toMatchObject({ heading: 'C', pageFrom: 2, pageTo: 2 })
  })

  it('cuts a long section at the last line break within the limit', async () => {
    const text = 'first line of it\nsecond line of it\nthird line of it\nfourth'
    const pieces: UnitPiece[] = [{ line: 0, text }]
    const units = await split(pieces, RULES)
    expect(units.map((u) => u.text)).toEqual([
      'first line of it\nsecond line of it',
      'third line of it\nfourth',
    ])
    for (const u of units) expect(textAt(pieces, u)).toBe(u.text)
  })

  it('cuts a line with no break at the limit, keeping surrogate pairs whole', async () => {
    const text = 'x'.repeat(39) + '𠮷' + 'y'.repeat(20)
    const pieces: UnitPiece[] = [{ line: 0, text }]
    const units = await split(pieces, RULES)
    expect(units[0].text).toBe('x'.repeat(39))
    expect(units[1].text.startsWith('𠮷')).toBe(true)
    expect(units.map((u) => u.text).join('')).toBe(text)
    for (const u of units) expect(u.text.length).toBeLessThanOrEqual(40)
  })

  it('addresses each unit by line and character, across pieces', async () => {
    const pieces: UnitPiece[] = Array.from({ length: 6 }, (_, i) => ({
      line: i,
      text: `line number ${i}`,
    }))
    const units = await split(pieces, RULES)
    expect(units.length).toBeGreaterThan(1)
    for (const u of units) expect(textAt(pieces, u)).toBe(u.text)
    expect(units[0]).toMatchObject({ lineFrom: 0, charFrom: 0 })
    expect(units.at(-1)).toMatchObject({ lineTo: 5, charTo: 'line number 5'.length })
  })

  it('joins a short tail to the section before it', async () => {
    const pieces: UnitPiece[] = [
      { line: 0, text: 'a section long enough', boundary: 'a' },
      { line: 1, text: 'tail', boundary: 'b' },
    ]
    const units = await split(pieces, RULES)
    expect(units.map((u) => u.text)).toEqual(['a section long enough\ntail'])
  })

  it('leaves out pieces with no text', async () => {
    const pieces: UnitPiece[] = [
      { line: 0, text: '', boundary: 'a' },
      { line: 1, text: 'only this has any text', boundary: 'a' },
    ]
    const units = await split(pieces, RULES)
    expect(units).toEqual([
      expect.objectContaining({ lineFrom: 1, text: 'only this has any text' }),
    ])
  })

  it('ends a short section rather than cut a line that fits one of its own', async () => {
    const long = 'a line that fills most of a section'
    const pieces: UnitPiece[] = [
      { line: 0, text: 'short' },
      { line: 1, text: long },
      { line: 2, text: 'and the rest of the text' },
    ]
    const units = await split(pieces, RULES)
    expect(units.map((u) => u.text)).toEqual(['short', long, 'and the rest of the text'])
  })

  it('cuts inside a document block only at its line breaks', async () => {
    const pieces: UnitPiece[] = [
      { line: 0, text: 'x'.repeat(30) },
      { line: 1, text: `${'y'.repeat(5)}\n${'z'.repeat(30)}` },
    ]
    const units = await split(pieces, RULES)
    expect(units.map((u) => u.text)).toEqual([
      `${'x'.repeat(30)}\n${'y'.repeat(5)}`,
      'z'.repeat(30),
    ])
    for (const u of units) expect(textAt(pieces, u)).toBe(u.text)
  })

  it('keeps a document section within the limits it is given', async () => {
    const pieces: UnitPiece[] = Array.from({ length: 50 }, (_, i) => ({
      line: i,
      text: 'あ'.repeat(300),
      boundary: String(Math.floor(i / 10)),
    }))
    const units = await split(pieces, SECTION_RULES)
    for (const u of units) expect(u.text.length).toBeLessThanOrEqual(SECTION_RULES.max)
    expect(units.map((u) => u.text).join('\n')).toBe(pieces.map((p) => p.text).join('\n'))
  })
})
