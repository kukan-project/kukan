import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractDocumentText } from '@/pipeline/interpret/document/document-text'
import { interpretWorkbook } from '@/pipeline/interpret/table/workbook'
import { xlsxBuffer } from '../../../test-helpers/xlsx'

vi.mock('@/config', async (original) => ({
  ...(await original<typeof import('@/config')>()),
  XLSX_MAX_EXPANDED_BYTES: 100_000,
}))

describe('what the parts of a workbook expand to, together', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kukan-xlsx-budget-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function read(buffer: Buffer) {
    const path = join(dir, 'book.xlsx')
    await writeFile(path, buffer)
    return {
      table: () => interpretWorkbook(path, join(dir, 'out.csv'), join(dir, 'out.parquet')),
      text: () => extractDocumentText(path, 'xlsx', join(dir, 'text.ndjson.zst')),
    }
  }

  /** Rows of a table, about `bytes` of XML. */
  const table = (bytes: number) => [
    [{ inline: '名称' }, { inline: '人数' }],
    ...Array.from({ length: Math.floor(bytes / 90) }, (_, i) => [{ inline: `施設${i}` }, i]),
  ]
  const sheets = (n: number, bytes: number) =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [i + 1, `<a>${'<c/>'.repeat(bytes / 4)}</a>`])
    )

  it('settles a workbook past it as too large, however little each sheet is', async () => {
    const { table: asTable, text } = await read(
      await xlsxBuffer({ sheets: {}, raw: sheets(6, 20_000) })
    )
    expect(await asTable()).toEqual({
      schema: { rowCount: 0, columns: [] },
      reason: 'too-large',
    })
    // Not read again another way, whose reason would be told too
    await expect(text()).rejects.toThrow(/^XLSX expands to over 100000 bytes$/)
  })

  it('counts the shared strings and the other parts too', async () => {
    const { table: asTable, text } = await read(
      await xlsxBuffer({
        shared: [`<si><t>${'あ'.repeat(20_000)}</t></si>`],
        sheets: {},
        raw: sheets(3, 20_000),
      })
    )
    expect((await asTable()).reason).toBe('too-large')
    await expect(text()).rejects.toThrow(/expands to over/)
  })

  it('reads a table of more than half of it, whose sheet is read twice', async () => {
    const rows = table(70_000)
    const { table: asTable, text } = await read(await xlsxBuffer({ sheets: { 1: rows } }))
    const result = await asTable()
    expect(result.reason).toBeUndefined()
    expect(result.schema.rowCount).toBe(rows.length - 1)
    expect((await text()).bytes).toBeGreaterThan(0)
  })
})
