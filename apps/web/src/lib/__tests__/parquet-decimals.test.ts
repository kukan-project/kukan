import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from '../parquet-codecs'
import { decimalText, spellDecimals, withUnscaledDecimals } from '../parquet-decimals'

describe('decimalText', () => {
  it('places the point by the scale, as the hyparquet preview shows the number', () => {
    expect(decimalText('15', 1)).toBe('1.5')
    expect(decimalText('-325', 2)).toBe('-3.25')
    expect(decimalText('5', 3)).toBe('0.005')
    expect(decimalText('-5', 3)).toBe('-0.005')
    expect(decimalText('3000', 3)).toBe('3')
    expect(decimalText('42', 0)).toBe('42')
  })

  it('keeps every digit of a wide decimal', () => {
    expect(decimalText('1234567890123456789025', 2)).toBe('12345678901234567890.25')
  })
})

/**
 * Written by DuckDB's `COPY`, as the Interpret step writes a preview: a
 * DECIMAL(4,2) stored as INT32, a DECIMAL(17,15) as INT64 and a DECIMAL(30,10)
 * as FIXED_LEN_BYTE_ARRAY, each with a negative value and a null.
 */
function fixture() {
  const bytes = readFileSync(join(__dirname, 'fixtures', 'decimals.parquet'))
  // An ArrayBuffer of this realm: hyparquet checks `instanceof ArrayBuffer` (see parquet-codecs.test.ts)
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return {
    byteLength: buffer.byteLength,
    slice: async (s?: number, e?: number) => buffer.slice(s, e),
  }
}

describe('the preview reader, on DECIMAL columns', () => {
  it('rounds past sixteen digits when hyparquet converts them, which is why they are read unscaled', async () => {
    const [row] = await parquetReadObjects({ file: fixture(), compressors, rowEnd: 1 })
    expect(row.d17).toBe(32.964722222222235)
  })

  it('reads every digit, of each way a DECIMAL is stored', async () => {
    const file = fixture()
    const { metadata, scales } = withUnscaledDecimals(await parquetMetadataAsync(file))
    expect(scales).toEqual(
      new Map([
        ['d4', 2],
        ['d17', 15],
        ['d30', 10],
      ])
    )

    const rows = spellDecimals(await parquetReadObjects({ file, metadata, compressors }), scales)
    expect(rows).toEqual([
      { n: 1, d4: '12.34', d17: '32.96472222222223', d30: '12345678901234567890.0123456789' },
      { n: 2, d4: '-0.05', d17: '-33.32638888888889', d30: '-1.5' },
      { n: 3, d4: null, d17: null, d30: null },
    ])
  })

  it('leaves a file with no DECIMAL as it is', async () => {
    const metadata = {
      schema: [
        { name: 'root', num_children: 1 },
        { name: 'a', type: 'DOUBLE' },
      ],
    }
    const read = withUnscaledDecimals(metadata as never)
    expect(read.metadata).toBe(metadata)
    expect(read.scales.size).toBe(0)
  })
})
