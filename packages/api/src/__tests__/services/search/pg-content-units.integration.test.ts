/**
 * The sections of a resource's text in PostgreSQL's search tables (ADR-061
 * stage 1; spec §5.2): replaced whole, scored into layer 3 for the terms that
 * have rows there, and removed with the content chunks.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { asc, eq, sql } from 'drizzle-orm'
import { contentUnit, packageSearch, packageTable, resource, unitTermTop } from '@kukan/db'
import type { SearchAdapter } from '@kukan/search-adapter'
import { BM25_B, BM25_K1, CONTENT_UNIT_STATS_FIELD, createLogger } from '@kukan/shared'
import {
  replaceContentUnits,
  withContentUnitDeletes,
  type AnalysedUnit,
} from '../../../services/search/pg-content-units'
import { syncDueSearchDocs } from '../../../services/search/search-index'
import { getTestDb, cleanDatabase, closeTestDb } from '../../test-helpers/test-db'
import { mockSearch } from '../../test-helpers/test-app'

const db = getTestDb()
const log = createLogger({ name: 'test', level: 'silent' })

async function seed() {
  const due = sql`NOW() - interval '1 minute'`
  const [pkg] = await db
    .insert(packageTable)
    .values({ name: 'tourism', title: '観光統計', state: 'active', docSyncDueAt: due })
    .returning({ id: packageTable.id })
  const [res] = await db
    .insert(resource)
    .values({ packageId: pkg.id, name: '年報', format: 'pdf', docSyncDueAt: due })
    .returning({ id: resource.id })
  const [other] = await db
    .insert(resource)
    .values({ packageId: pkg.id, name: '別の資料', format: 'pdf' })
    .returning({ id: resource.id })
  // The dataset's layer-1 row, which the sections are gathered into
  await syncDueSearchDocs(db, mockSearch, { log })
  return { pkg: pkg.id, res: res.id, other: other.id }
}

const unit = (lineFrom: number, dl: number, terms: Record<string, number>): AnalysedUnit => ({
  lineFrom,
  charFrom: 0,
  lineTo: lineFrom,
  charTo: 10,
  pageFrom: lineFrom + 1,
  pageTo: lineFrom + 1,
  heading: `見出し ${lineFrom}`,
  dl,
  terms: Object.keys(terms),
  tfs: Object.values(terms),
})

async function* each(units: AnalysedUnit[]) {
  yield* units
}

const termId = async (lexeme: string) => {
  const { rows } = await db.execute<{ id: number }>(
    sql`SELECT id FROM search_term WHERE lexeme = ${lexeme}`
  )
  return rows[0]?.id
}

const termSet = async (packageId: string) =>
  (await db.select().from(packageSearch).where(eq(packageSearch.packageId, packageId)))[0].termSet

const unitsOf = (resourceId: string) =>
  db
    .select()
    .from(contentUnit)
    .where(eq(contentUnit.resourceId, resourceId))
    .orderBy(asc(contentUnit.seq))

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

describe('replaceContentUnits', () => {
  it('writes the sections with their terms as IDs, and gathers them into the dataset', async () => {
    const ids = await seed()
    const target = {
      resourceId: ids.res,
      packageId: ids.pkg,
      version: 3,
      source: 'document' as const,
    }

    const written = await replaceContentUnits(db, target, () =>
      each([unit(0, 120, { 観光: 4, 宿泊: 1 }), unit(1, 80, { 交通: 2 })])
    )

    expect(written).toBe(2)
    const rows = await unitsOf(ids.res)
    const [kanko, shukuhaku, kotsu] = await Promise.all(['観光', '宿泊', '交通'].map(termId))
    expect(rows).toEqual([
      expect.objectContaining({
        packageId: ids.pkg,
        version: 3,
        seq: 0,
        source: 0,
        lineFrom: 0,
        pageFrom: 1,
        heading: '見出し 0',
        dl: 120,
        // Ascending by ID, the counts beside them
        terms: kanko < shukuhaku ? [kanko, shukuhaku] : [shukuhaku, kanko],
        tfs: kanko < shukuhaku ? [4, 1] : [1, 4],
      }),
      expect.objectContaining({ seq: 1, terms: [kotsu], tfs: [2] }),
    ])
    expect(await termSet(ids.pkg)).toEqual(expect.arrayContaining([kanko, shukuhaku, kotsu]))
  })

  it('replaces what the resource had, and takes its terms out of the dataset', async () => {
    const ids = await seed()
    const target = { resourceId: ids.res, packageId: ids.pkg, version: 1, source: 'text' as const }
    await replaceContentUnits(db, target, () => each([unit(0, 50, { 旧語: 1 })]))
    const old = await termId('旧語')

    await replaceContentUnits(db, { ...target, version: 2 }, () => each([unit(0, 50, { 新語: 1 })]))

    const rows = await unitsOf(ids.res)
    expect(rows.map((r) => [r.version, r.terms])).toEqual([[2, [await termId('新語')]]])
    expect(await termSet(ids.pkg)).not.toContain(old)
  })

  it('scores a section into layer 3 only for terms that have rows there, a few per resource', async () => {
    const ids = await seed()
    await db.execute(sql`INSERT INTO search_field_stats (field, n, avgdl, updated)
      VALUES (${CONTENT_UNIT_STATS_FIELD}, 100, 100, NOW())`)
    // Another resource's section already ranks for 観光
    await replaceContentUnits(
      db,
      { resourceId: ids.other, packageId: ids.pkg, version: 1, source: 'document' },
      () => each([unit(0, 100, { 観光: 1 })])
    )
    const [theirs] = await unitsOf(ids.other)
    const kanko = await termId('観光')
    await db.insert(unitTermTop).values({
      termId: kanko,
      unitId: theirs.id,
      resourceId: ids.other,
      impact: 0.1,
    })

    await replaceContentUnits(
      db,
      { resourceId: ids.res, packageId: ids.pkg, version: 1, source: 'document' },
      () => each([1, 2, 3, 4, 5].map((n) => unit(n, 100, { 観光: n, 宿泊: n })))
    )

    const top = await db
      .select()
      .from(unitTermTop)
      .where(eq(unitTermTop.resourceId, ids.res))
      .orderBy(asc(unitTermTop.impact))
    const impact = (tf: number) => tf / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (100 / 100)))
    // The best three of five, and none for 宿泊, which has no rows there
    expect(top.map((t) => t.termId)).toEqual([kanko, kanko, kanko])
    expect(top.map((t) => t.impact)).toEqual([3, 4, 5].map((tf) => expect.closeTo(impact(tf), 5)))
  })
})

describe('withContentUnitDeletes', () => {
  it('removes the sections with the content chunks, and gathers the dataset again', async () => {
    const ids = await seed()
    await replaceContentUnits(
      db,
      { resourceId: ids.res, packageId: ids.pkg, version: 1, source: 'document' },
      () => each([unit(0, 50, { 宿泊: 1 })])
    )
    const shukuhaku = await termId('宿泊')
    const [ours] = await unitsOf(ids.res)
    await db
      .insert(unitTermTop)
      .values({ termId: shukuhaku, unitId: ours.id, resourceId: ids.res, impact: 0.5 })
    const deleteContent = vi.fn(async (_resourceId: string) => {})
    const search = withContentUnitDeletes({ ...mockSearch, deleteContent }, db)

    await search.deleteContent(ids.res)

    expect(deleteContent).toHaveBeenCalledWith(ids.res)
    expect(await unitsOf(ids.res)).toEqual([])
    expect(await db.select().from(unitTermTop)).toEqual([])
    expect(await termSet(ids.pkg)).not.toContain(shukuhaku)
  })

  it('leaves the adapter as it is on a site that writes no sections', () => {
    vi.stubEnv('PG_SEARCH_PARALLEL', 'false')
    const search: SearchAdapter = { ...mockSearch }
    expect(withContentUnitDeletes(search, db)).toBe(search)
  })
})
