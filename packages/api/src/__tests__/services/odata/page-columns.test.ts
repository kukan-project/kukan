import { describe, it, expect } from 'vitest'
import { DuckDBInstance } from '@duckdb/node-api'
import type { ResourceColumn } from '@kukan/shared'
import { pageColumns } from '../../../services/odata/odata-service'

const served = (...names: string[]): ResourceColumn[] =>
  names.map((name) => ({ name, type: 'string', nullable: true, nullCount: 0 }))

async function columnsRead(select: string): Promise<{ names: string[]; rows: number }> {
  const instance = await DuckDBInstance.create(':memory:')
  const conn = await instance.connect()
  try {
    const reader = await conn.runAndReadAll(
      `SELECT ${select} FROM (SELECT 1 AS id, 'POINT (1 2)'::GEOMETRY AS geometry, 'a' AS name ` +
        `UNION ALL SELECT 2, NULL, 'b')`
    )
    return { names: reader.columnNames(), rows: reader.currentRowCount }
  } finally {
    conn.closeSync()
    instance.closeSync()
  }
}

describe('pageColumns', () => {
  it('reads every column where the feed leaves none out', () => {
    expect(pageColumns({ columns: served('id'), unserved: [] })).toBe('*')
  })

  it('leaves out the columns the feed does not serve, and one the file lacks is no error', async () => {
    const select = pageColumns({ columns: served('id', 'name'), unserved: ['geometry', 'gone'] })
    expect(await columnsRead(select)).toEqual({ names: ['id', 'name'], rows: 2 })
  })

  it('keeps the rows where the feed serves no column of the file', async () => {
    const select = pageColumns({ columns: [], unserved: ['id', 'geometry', 'name'] })
    expect(await columnsRead(select)).toEqual({ names: ['_'], rows: 2 })
  })
})
