/**
 * The search sync writes the metadata's terms to PostgreSQL's search tables
 * on a site with PG_SEARCH_PARALLEL (ADR-061 stage 1; spec §5.1, §5.3).
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { organization, packageSearch, packageTable, packageTag, resource, tag } from '@kukan/db'
import { createLogger } from '@kukan/shared'
import { rebuildMetadataIndex, syncDueSearchDocs } from '../../../services/search/search-index'
import { getTestDb, cleanDatabase, closeTestDb } from '../../test-helpers/test-db'
import { mockSearch } from '../../test-helpers/test-app'

const db = getTestDb()
const log = createLogger({ name: 'test', level: 'silent' })
const due = sql`NOW() - interval '1 minute'`

async function seed() {
  const [org] = await db
    .insert(organization)
    .values({ name: 'tokyo-metro', title: '東京都' })
    .returning({ id: organization.id })
  const [pkg] = await db
    .insert(packageTable)
    .values({
      name: 'tokyo-population',
      title: '東京都の人口統計',
      notes: '区市町村別の人口',
      ownerOrg: org.id,
      state: 'active',
      extras: { theme: '人口' },
      docSyncDueAt: due,
    })
    .returning({ id: packageTable.id })
  const [t] = await db.insert(tag).values({ name: 'opendata' }).returning({ id: tag.id })
  await db.insert(packageTag).values({ packageId: pkg.id, tagId: t.id })
  const [live] = await db
    .insert(resource)
    .values({
      packageId: pkg.id,
      name: '世帯数の一覧',
      format: 'csv',
      extras: { unit: '世帯' },
      docSyncDueAt: due,
    })
    .returning({ id: resource.id })
  const [gone] = await db
    .insert(resource)
    .values({ packageId: pkg.id, name: '古い面積', format: 'pdf', state: 'deleted' })
    .returning({ id: resource.id })
  return { pkg: pkg.id, live: live.id, gone: gone.id }
}

const termId = async (lexeme: string) => {
  const { rows } = await db.execute<{ id: number }>(
    sql`SELECT id FROM search_term WHERE lexeme = ${lexeme}`
  )
  return rows[0]?.id
}

const row = async (packageId: string) =>
  (await db.select().from(packageSearch).where(eq(packageSearch.packageId, packageId)))[0]

beforeEach(async () => {
  await cleanDatabase()
  vi.stubEnv('PG_SEARCH_PARALLEL', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await closeTestDb()
})

describe('PostgreSQL search tables from the sync', () => {
  it('writes the dataset, its resources and the unions of the live ones', async () => {
    const ids = await seed()
    await syncDueSearchDocs(db, mockSearch, { log })

    const ps = await row(ids.pkg)
    expect(ps).toMatchObject({
      name: 'tokyo-population',
      organization: 'tokyo-metro',
      tags: ['opendata'],
      formats: ['CSV'],
      resourceExtrasPairs: [JSON.stringify(['unit', '世帯'])],
      extrasPairs: [JSON.stringify(['theme', '人口'])],
      private: false,
      state: 'active',
    })

    // The title's terms and the live resource's are in term_set; the deleted
    // resource's are not, and a tag is held whole, outside term_set
    const [jinko, setai, menseki, opendata] = await Promise.all(
      ['人口', '世帯', '面積', 'opendata'].map(termId)
    )
    expect(ps.termSet).toContain(jinko)
    expect(ps.termSet).toContain(setai)
    expect(menseki).toBeUndefined()
    expect(ps.termSet).not.toContain(opendata)
    expect(ps.metaTerms).toContain(opendata * 8 + 3)
    expect(ps.metaTerms).toContain(jinko * 8 + 0)
    expect(ps.termSet).toEqual([...ps.termSet].sort((a, b) => a - b))

    const [r] = await db
      .select({ terms: resource.searchTerms, dl: resource.searchDl })
      .from(resource)
      .where(eq(resource.id, ids.live))
    expect(r.terms).toContain(setai * 8 + 0)
    expect(r.dl).toHaveLength(5)
  })

  it('drops the unions of a resource deleted later', async () => {
    const ids = await seed()
    await syncDueSearchDocs(db, mockSearch, { log })
    await db
      .update(resource)
      .set({ state: 'deleted', docSyncDueAt: due })
      .where(eq(resource.id, ids.live))
    await syncDueSearchDocs(db, mockSearch, { log })

    const ps = await row(ids.pkg)
    expect(ps.formats).toEqual([])
    expect(ps.termSet).not.toContain(await termId('世帯'))
    expect(ps.termSet).toContain(await termId('人口'))
  })

  it('removes a deleted dataset', async () => {
    const ids = await seed()
    await syncDueSearchDocs(db, mockSearch, { log })
    await db
      .update(packageTable)
      .set({ state: 'deleted', docSyncDueAt: due })
      .where(eq(packageTable.id, ids.pkg))
    await syncDueSearchDocs(db, mockSearch, { log })

    expect(await row(ids.pkg)).toBeUndefined()
  })

  it('writes the same from the metadata rebuild, and sweeps what is no longer live', async () => {
    const ids = await seed()
    await rebuildMetadataIndex(db, mockSearch, log)
    const ps = await row(ids.pkg)
    expect(ps.formats).toEqual(['CSV'])
    expect(ps.termSet).toContain(await termId('世帯'))

    await db.update(packageTable).set({ state: 'deleted' }).where(eq(packageTable.id, ids.pkg))
    await rebuildMetadataIndex(db, mockSearch, log)
    expect(await row(ids.pkg)).toBeUndefined()
  })

  it('writes nothing on a site without the switch', async () => {
    vi.stubEnv('PG_SEARCH_PARALLEL', 'false')
    const ids = await seed()
    await syncDueSearchDocs(db, mockSearch, { log })

    expect(await row(ids.pkg)).toBeUndefined()
    const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM search_term`)
    expect(rows[0]).toEqual({ n: 0 })
  })

  it('clears the marks when the search tables cannot be written', async () => {
    const ids = await seed()
    await db.execute(sql`ALTER TABLE package_search RENAME TO package_search_away`)
    try {
      await syncDueSearchDocs(db, mockSearch, { log })
    } finally {
      await db.execute(sql`ALTER TABLE package_search_away RENAME TO package_search`)
    }
    const [pkg] = await db
      .select({ due: packageTable.docSyncDueAt })
      .from(packageTable)
      .where(eq(packageTable.id, ids.pkg))
    expect(pkg.due).toBeNull()
  })
})
