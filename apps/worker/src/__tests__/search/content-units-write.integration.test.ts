/**
 * The Index step's sections, from the lines through the heavy process into
 * `content_unit` (ADR-061 stage 1; spec §5.2).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { Readable } from 'node:stream'
import { asc, eq } from 'drizzle-orm'
import { contentUnit, packageTable, resource } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { buildPipelineContext } from '../../pipeline/run/build-context'
import { executeIndexContent } from '../../pipeline/steps/index-content'
import { stopHeavyProcess } from '../../heavy'
import { getTestDb, cleanDatabase, closeTestDb } from '../test-helpers/test-db'

const db = getTestDb()

const storage = (bytes: Buffer) =>
  ({
    download: async () => Readable.from([bytes]),
    head: async () => ({ size: bytes.length }),
  }) as unknown as StorageAdapter

beforeEach(async () => {
  await cleanDatabase()
  vi.stubEnv('PG_SEARCH_PARALLEL', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await stopHeavyProcess()
  await closeTestDb()
})

describe('the sections of a text resource', () => {
  it('are written from the lines the content index took', async () => {
    const [pkg] = await db
      .insert(packageTable)
      .values({ name: 'tourism', state: 'active' })
      .returning({ id: packageTable.id })
    const [res] = await db
      .insert(resource)
      .values({ packageId: pkg.id, name: '報告', format: 'txt' })
      .returning({ id: resource.id })
    const text = ['観光客の数を集計した。'.repeat(50), '宿泊施設の一覧。'.repeat(600)].join('\n')
    const ctx = buildPipelineContext(db, storage(Buffer.from(text)))

    await executeIndexContent(res.id, pkg.id, 'key', 'TXT', { previewKey: null }, ctx, 2)

    const rows = await db
      .select()
      .from(contentUnit)
      .where(eq(contentUnit.resourceId, res.id))
      .orderBy(asc(contentUnit.seq))
    // The first line, then the second cut at 4,000 characters
    expect(rows.map((r) => [r.lineFrom, r.charFrom, r.lineTo, r.charTo])).toEqual([
      [0, 0, 0, 550],
      [1, 0, 1, 4000],
      [1, 4000, 1, 4800],
    ])
    expect(rows.every((r) => r.version === 2 && r.source === 2 && r.terms.length > 0)).toBe(true)
  }, 60_000)
})
