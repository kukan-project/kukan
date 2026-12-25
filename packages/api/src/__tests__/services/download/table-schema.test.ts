import { describe, expect, it } from 'vitest'
import type { ResourceColumn, ResourceSchema } from '@kukan/shared'
import { tableDescriptor } from '../../../services/download/table-schema'
import type { QueryTarget } from '../../../services/pipeline/pipeline-service'

const column = (name: string, fields: Partial<ResourceColumn> = {}): ResourceColumn => ({
  name,
  type: 'string',
  nullable: false,
  nullCount: 0,
  ...fields,
})

const target = (
  columns: ResourceColumn[],
  schema: Partial<ResourceSchema> = {},
  fields: Partial<QueryTarget> = {}
): QueryTarget => ({
  previewKey: 'previews/x.parquet',
  schema: { columns, rowCount: 2, ...schema },
  encoding: 'UTF-8',
  rowGroupRows: null,
  describesLiveContent: true,
  primaryKey: null,
  ...fields,
})

/** As the descriptor's file holds it, with what is undefined left out. */
const describeTable = (format: string, of: QueryTarget) =>
  JSON.parse(JSON.stringify(tableDescriptor(format, of)))
const fields = (...columns: ResourceColumn[]) => describeTable('CSV', target(columns)).schema.fields

describe('tableDescriptor', () => {
  it('gives the columns, the key and the encoding of a CSV', () => {
    const read = target([column('コード'), column('人口', { type: 'integer' })], undefined, {
      encoding: 'SJIS',
      primaryKey: ['コード'],
    })
    expect(describeTable('CSV', read)).toEqual({
      type: 'table',
      // Not shift_jis, under which a file with ① or 髙 cannot be read
      encoding: 'windows-31j',
      schema: {
        $schema: 'https://datapackage.org/profiles/2.0/tableschema.json',
        fields: [
          { name: 'コード', type: 'string' },
          { name: '人口', type: 'integer' },
        ],
        primaryKey: ['コード'],
      },
    })
  })

  it('says how a value is written where the default form would refuse it', () => {
    expect(
      fields(
        column('a', { type: 'decimal', settled: true }),
        column('b', { type: 'float' }),
        column('c', { type: 'date' }),
        column('d', { type: 'date', settled: true, dateFormat: '%Y/%m/%d' }),
        column('e', { type: 'date', settled: true, dateFormat: '%Y-%m-%d' }),
        column('f', { type: 'timestamp', settled: true, dateFormat: 'iso8601' }),
        column('g', {
          type: 'integer',
          settled: true,
          noValueMarks: { count: 3, examples: ['-', '…'] },
        })
      )
    ).toEqual([
      { name: 'a', type: 'number', groupChar: ',', 'kukan:settled': 'decimal' },
      { name: 'b', type: 'number' },
      { name: 'c', type: 'date', format: 'any' },
      { name: 'd', type: 'date', format: '%Y/%m/%d', 'kukan:settled': 'date' },
      { name: 'e', type: 'date', 'kukan:settled': 'date' },
      { name: 'f', type: 'datetime', format: 'any', 'kukan:settled': 'timestamp' },
      {
        name: 'g',
        type: 'integer',
        groupChar: ',',
        missingValues: ['', '-', '…'],
        'kukan:settled': 'integer',
      },
    ])
    expect(fields(column('h', { type: 'boolean' }))[0]).toMatchObject({
      type: 'boolean',
      trueValues: expect.arrayContaining(['true', 'TRUE', 'Yes', '1']),
      falseValues: expect.arrayContaining(['false', 'F', 'no', '0']),
    })
  })

  it('gives an inferred date the format the file was read with, a settled one its own', () => {
    const read = target(
      [
        column('a', { type: 'date' }),
        column('b', { type: 'timestamp' }),
        column('c', { type: 'date', settled: true, dateFormat: '%Y/%m/%d' }),
      ],
      { layout: { headerRow: 1, dateFormat: '%y/%m/%d', timestampFormat: '%d/%m/%Y %H:%M' } }
    )
    expect(describeTable('CSV', read).schema.fields).toEqual([
      { name: 'a', type: 'date', format: '%y/%m/%d' },
      { name: 'b', type: 'datetime', format: '%d/%m/%Y %H:%M' },
      { name: 'c', type: 'date', format: '%Y/%m/%d', 'kukan:settled': 'date' },
    ])
  })

  it('does not call a column settled whose dates were left undecided', () => {
    expect(fields(column('a', { settled: true, dateFormatUndecided: true }))).toEqual([
      { name: 'a', type: 'string' },
    ])
  })

  it('gives the dialect where it is not the default', () => {
    const dialect = (format: string, schema: Partial<ResourceSchema> = {}) =>
      describeTable(format, target([column('a')], schema)).dialect
    const comma = { delimiter: ',', quote: '"', escape: '"' }
    expect(dialect('csv')).toBeUndefined()
    expect(dialect('tsv')).toEqual({ delimiter: '\t' })
    expect(dialect('csv', { dialect: comma, layout: { headerRow: 1 } })).toBeUndefined()
    // A comma is the default, but not what a tool expects of a TSV
    expect(dialect('tsv', { dialect: comma })).toEqual({ delimiter: ',' })
    expect(
      dialect('csv', { dialect: { ...comma, delimiter: ';' }, layout: { headerRow: 3 } })
    ).toEqual({
      delimiter: ';',
      headerRows: [3],
    })
    expect(dialect('csv', { dialect: comma, layout: { headerRow: null } })).toEqual({
      header: false,
    })
    expect(dialect('csv', { droppedRows: 1, droppedLines: [4] })).toEqual({ commentRows: [4] })
    const quoted = (quote: string, escape: string) =>
      dialect('csv', { dialect: { delimiter: ',', quote, escape } })
    expect(quoted("'", "'")).toEqual({ quoteChar: "'" })
    expect(quoted('"', '\\')).toEqual({ escapeChar: '\\' })
    expect(quoted('(empty)', '(empty)')).toBeUndefined()
    expect(dialect('csv', { dialect: { delimiter: ';', quote: null, escape: null } })).toEqual({
      delimiter: ';',
    })
  })

  it('leaves out a column made from others, and a key the file no longer has', () => {
    const read = target(
      [column('緯度', { type: 'float' }), column('位置', { type: 'geometry', fromLocation: true })],
      undefined,
      { primaryKey: ['消えた列'] }
    )
    const { schema } = describeTable('CSV', read)
    expect(schema.fields).toEqual([{ name: '緯度', type: 'number' }])
    expect(schema).not.toHaveProperty('primaryKey')
  })

  it('says nothing of a file that is not a CSV, or not read as it is now', () => {
    const columns = [column('a')]
    expect(tableDescriptor('XLSX', target(columns))).toBeNull()
    expect(tableDescriptor(null, target(columns))).toBeNull()
    expect(tableDescriptor('CSV', target([]))).toBeNull()
    expect(
      tableDescriptor('CSV', target(columns, undefined, { describesLiveContent: false }))
    ).toBeNull()
  })
})
