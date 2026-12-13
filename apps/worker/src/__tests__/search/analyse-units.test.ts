import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AnalysedUnit } from '@kukan/api/services/search/pg-content-units'
import { analyseUnits } from '../../search/analyse-units'
import { ndjsonValues } from '../../pipeline/node-utils'
import { artifactOf } from '../test-helpers/document-text'
import { MAX_CONTENT_CHUNK_SIZE } from '@kukan/shared'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'analyse-units-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function unitsOf(path: string): Promise<AnalysedUnit[]> {
  const units: AnalysedUnit[] = []
  for await (const unit of ndjsonValues<AnalysedUnit>(path)) units.push(unit)
  return units
}

describe('analyseUnits', () => {
  it('cuts a document by its headings and gives each section its terms', async () => {
    const input = join(dir, 'text.ndjson.zst')
    const out = join(dir, 'units')
    const body = '観光客の数を市町村ごとに集計した。'.repeat(30)
    await writeFile(
      input,
      artifactOf([
        { loc: { page: 1 }, headings: ['第1章 概要'], text: body },
        { loc: { page: 2 }, headings: ['第2章 方法'], text: body },
      ])
    )

    expect(await analyseUnits('document', input, out)).toEqual({ units: 2 })
    const units = await unitsOf(out)
    expect(units[0]).toMatchObject({
      lineFrom: 0,
      charFrom: 0,
      lineTo: 0,
      charTo: body.length,
      pageFrom: 1,
      pageTo: 1,
      heading: '第1章 概要',
    })
    expect(units[1]).toMatchObject({ lineFrom: 1, pageFrom: 2, heading: '第2章 方法' })
    const tf = new Map(units[0].terms.map((t, i) => [t, units[0].tfs[i]]))
    expect(tf.get('観光')).toBe(30)
    expect(units[0].dl).toBeGreaterThan(0)
  })

  it("reads a line past a chunk's size only as far as the chunk holds it", async () => {
    const input = join(dir, 'text.ndjson.zst')
    const out = join(dir, 'units')
    // 3 bytes a character: the chunk keeps the first 64KB, and 観光 falls past it
    const long = 'あ'.repeat(MAX_CONTENT_CHUNK_SIZE / 3) + '観光'
    await writeFile(input, artifactOf([{ loc: { page: 1 }, text: `${long}\n宿泊施設` }]))

    await analyseUnits('document', input, out)
    const units = await unitsOf(out)
    const terms = units.flatMap((u) => u.terms)
    expect(terms).toContain('宿泊')
    expect(terms).not.toContain('観光')
    // Addressed within the block as the artifact holds it
    expect(units.at(-1)).toMatchObject({ lineTo: 0, charTo: long.length + 1 + '宿泊施設'.length })
  })

  it('reads any other source as the lines the content index took', async () => {
    const input = join(dir, 'lines.ndjson')
    const out = join(dir, 'units')
    const lines = ['市区町村: 札幌市、函館市', '', '自由記述の文です']
    await writeFile(input, lines.map((l) => JSON.stringify(l) + '\n').join(''))

    expect(await analyseUnits('profile', input, out)).toEqual({ units: 1 })
    const [unit] = await unitsOf(out)
    expect(unit).toMatchObject({ lineFrom: 0, charFrom: 0, lineTo: 2, charTo: lines[2].length })
    expect(unit.terms).toEqual(expect.arrayContaining(['札幌', '記述']))
  })

  it('leaves out a section with no terms', async () => {
    const input = join(dir, 'lines.ndjson')
    const out = join(dir, 'units')
    await writeFile(input, JSON.stringify('、。・') + '\n')

    expect(await analyseUnits('text', input, out)).toEqual({ units: 0 })
    expect(await unitsOf(out)).toEqual([])
  })
})
