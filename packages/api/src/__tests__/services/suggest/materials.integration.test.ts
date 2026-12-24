/**
 * The sample rows of a private table, as the abstract reads them (ADR-053).
 *
 * The pipeline writes abstracts for private packages, and read as an anonymous
 * caller their rows were refused: the abstract came from the schema alone.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { unlink } from 'node:fs/promises'
import { createLogger } from '@kukan/shared'
import { createTestApp, mockStorage } from '../../test-helpers/test-app'
import { writeParquet } from '../../test-helpers/parquet'
import { createQueryableResource, QUERYABLE_SCHEMA } from '../../test-helpers/queryable-resource'
import { getTestDb, cleanDatabase, closeTestDb, ensureTestUser } from '../../test-helpers/test-db'
import { QueryService } from '../../../services/query/query-service'
import { loadMaterial, PIPELINE_READER } from '../../../services/suggest/materials'

const db = getTestDb()

let fixturePath: string
const storage = { ...mockStorage, getSignedUrl: async () => fixturePath }
const app = createTestApp(db, { storage })
const deps = { db, storage, log: createLogger({ name: 'test', level: 'silent' }) }

const artifacts = {
  pipelineStatus: 'success',
  previewKey: 'previews/data.parquet',
  pipelineMetadata: { schema: QUERYABLE_SCHEMA },
  liveStorageKey: null,
}

beforeAll(async () => {
  fixturePath = await writeParquet(`SELECT i AS id, 'name' || i AS name FROM range(100) t(i)`)
})

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
})

afterAll(async () => {
  await unlink(fixturePath).catch(() => {})
  await closeTestDb()
})

describe('loadMaterial for a private table', () => {
  it('reads sample rows for the pipeline', async () => {
    const id = await createQueryableResource(app, db, { private: true })

    const material = await loadMaterial(
      'tabular',
      { id, format: 'CSV' },
      artifacts,
      deps,
      PIPELINE_READER
    )

    expect(material.sampleRows?.length).toBeGreaterThan(0)
    expect(Object.keys(material.sampleRows![0]).sort()).toEqual(['id', 'name'])
  })

  it('still reads none for an anonymous caller', async () => {
    const id = await createQueryableResource(app, db, { private: true })

    const material = await loadMaterial('tabular', { id, format: 'CSV' }, artifacts, deps)

    expect(material.sampleRows).toBeNull()
  })
})

describe('loadMaterial for a wide table of long cells', () => {
  // Past the cap the prompt shows, and names SQL has to be careful with
  const columns = [
    { name: 'it\'s "quoted" 列', type: 'string' },
    { name: 'n', type: 'integer' },
    { name: 'day', type: 'date' },
    { name: 'astral', type: 'string' },
    { name: 'short', type: 'string' },
    { name: 'absent', type: 'string' },
    ...Array.from({ length: 14 }, (_, i) => ({ name: `c${i}`, type: 'float' })),
    { name: 'past the cap', type: 'string' },
  ].map((c) => ({ ...c, nullable: true, nullCount: 0 }))
  let wide: string

  beforeAll(async () => {
    wide = await writeParquet(
      `SELECT repeat('列', 5000) AS "it's ""quoted"" 列", 42 AS n, DATE '2026-04-01' AS day,
        repeat('😀', 150) AS astral, 'そのまま' AS short, NULL::VARCHAR AS absent,
        ${Array.from({ length: 14 }, (_, i) => `${i}.5::DOUBLE AS c${i}`).join(', ')},
        repeat('x', 100000) AS "past the cap"`,
      'wide'
    )
  })
  afterAll(() => unlink(wide).catch(() => {}))

  it('reads what the prompt shows, long text cut before it gets here', async () => {
    const id = await createQueryableResource(app, db)
    const { rows } = await new QueryService(
      db,
      { ...storage, getSignedUrl: async () => wide },
      deps.log
    ).queryForPipeline(id, 'SELECT * FROM data')
    const queried = vi.spyOn(QueryService.prototype, 'queryForPipeline')

    const material = await loadMaterial(
      'tabular',
      { id, format: 'CSV' },
      { ...artifacts, pipelineMetadata: { schema: { rowCount: 1, columns } } },
      { ...deps, storage: { ...storage, getSignedUrl: async () => wide } },
      PIPELINE_READER
    )
    const read = (await queried.mock.results[0]!.value) as { rows: Record<string, unknown>[] }
    queried.mockRestore()

    expect(JSON.stringify(read.rows).length).toBeLessThan(3_000)
    // The cells a prompt gets are the ones it would get from the whole row
    const clamp = (v: unknown) =>
      typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v
    const expected = Object.fromEntries(
      columns.slice(0, 20).map((c) => [c.name, clamp(rows[0]![c.name])])
    )
    expect(material.sampleRows).toEqual([expected])
    expect(expected['it\'s "quoted" 列']).toHaveLength(201)
  })
})
