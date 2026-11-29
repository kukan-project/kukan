import { describe, it, expect } from 'vitest'
import { DuckDBInstance } from '@duckdb/node-api'
import type { ResourceColumn } from '@kukan/shared'
import { pageColumns } from '../../../services/odata/odata-service'

const column = (name: string, type: ResourceColumn['type'] = 'string'): ResourceColumn => ({
  name,
  type,
  nullable: true,
  nullCount: 0,
})

async function read(select: string): Promise<{ names: string[]; rows: unknown[][] }> {
  const instance = await DuckDBInstance.create(':memory:')
  const conn = await instance.connect()
  try {
    const reader = await conn.runAndReadAll(
      `SELECT ${select} FROM (SELECT 1 AS id, 'POINT (1 2)'::GEOMETRY AS geometry, 'a' AS name ` +
        `UNION ALL SELECT 2, NULL, 'b')`
    )
    return { names: reader.columnNames(), rows: reader.getRowsJson() as unknown[][] }
  } finally {
    conn.closeSync()
    instance.closeSync()
  }
}

describe('pageColumns', () => {
  it('reads every column as it is where the table has no shape', () => {
    expect(pageColumns({ columns: [column('id'), column('name')] })).toBe('*')
  })

  it('reads a shape as its WKT, under its own name', async () => {
    const select = pageColumns({
      columns: [column('id', 'integer'), column('geometry', 'geometry'), column('name')],
    })
    const { names, rows } = await read(select)
    const at = names.indexOf('geometry')
    expect([...names].sort()).toEqual(['geometry', 'id', 'name'])
    expect(rows[0][at]).toBe('POINT (1 2)')
    expect(rows[1][at]).toBeNull()
  })

  it('reads a table of shapes alone', async () => {
    const select = pageColumns({ columns: [column('geometry', 'geometry')] })
    const instance = await DuckDBInstance.create(':memory:')
    const conn = await instance.connect()
    try {
      const reader = await conn.runAndReadAll(
        `SELECT ${select} FROM (SELECT 'POINT (1 2)'::GEOMETRY AS geometry)`
      )
      expect(reader.columnNames()).toEqual(['geometry'])
    } finally {
      conn.closeSync()
      instance.closeSync()
    }
  })
})
