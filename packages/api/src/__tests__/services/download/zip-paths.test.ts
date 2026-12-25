import { describe, expect, it } from 'vitest'
import { safeSegment, zipPaths } from '../../../services/download/zip-paths'

const file = (filename: string | null, section: string | null = null, id = 'id') => ({
  id,
  filename,
  section,
})

describe('safeSegment', () => {
  it.each([
    ['人口.csv', '人口.csv'],
    ['../../etc/passwd', '_.._etc_passwd'],
    ['..', ''],
    ['.hidden', 'hidden'],
    ['a\\b:c*?.csv', 'a_b_c__.csv'],
    ['CON.txt', '_CON.txt'],
    ['console.txt', 'console.txt'],
    ['name. ', 'name'],
    ['abc\u202egpj.exe', 'abc_gpj.exe'],
    // Decomposed, as macOS writes it
    ['カ\u3099.csv', 'ガ.csv'],
  ])('%j becomes %j', (raw, safe) => {
    expect(safeSegment(raw)).toBe(safe)
  })

  it('cuts a long name on a character boundary and keeps its extension', () => {
    const name = safeSegment(`${'統'.repeat(200)}.csv`)
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200)
    expect(name).toMatch(/^統+\.csv$/)
  })
})

describe('zipPaths', () => {
  it('puts files in folders of their section headings', () => {
    expect(
      zipPaths([file('a.csv', '統計/第1表'), file('a.csv', '統計/第2表'), file('a.csv')])
    ).toEqual(['統計/第1表/a.csv', '統計/第2表/a.csv', 'a.csv'])
  })

  it('numbers names that would collide, whatever their case', () => {
    expect(zipPaths([file('a.csv'), file('A.csv'), file('a (2).csv')])).toEqual([
      'a.csv',
      'A (2).csv',
      'a (2) (2).csv',
    ])
  })

  it("keeps the descriptor's name and folders' names for them", () => {
    expect(zipPaths([file('datapackage.json'), file('表'), file('a.csv', '表')])).toEqual([
      'datapackage (2).json',
      '表 (2)',
      '表/a.csv',
    ])
  })

  it('falls back to the id, and never leaves the folder', () => {
    expect(zipPaths([file('..', '../..', 'r1'), file(null, null, 'r2')])).toEqual(['r1', 'r2'])
  })
})
