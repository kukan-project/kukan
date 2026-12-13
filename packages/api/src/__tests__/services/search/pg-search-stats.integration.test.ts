/**
 * The statistics of keyword search on PostgreSQL, and layer 3 brought up to
 * them (ADR-061 stage 1; spec §6.1, §6.2).
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { packageTable, resource, termIds } from '@kukan/db'
import {
  BM25_B,
  BM25_K1,
  CONTENT_UNIT_STATS_FIELD,
  UNIT_TOP_DF_THRESHOLD,
  UNIT_TOP_MIN_PER_TERM,
  UNIT_TOP_PER_RESOURCE,
  createLogger,
} from '@kukan/shared'
import { replaceContentUnits, type AnalysedUnit } from '../../../services/search/pg-content-units'
import { refreshSearchStats } from '../../../services/search/pg-search-stats'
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
  const resources = await db
    .insert(resource)
    .values(
      ['年報', '月報'].map((name) => ({
        packageId: pkg.id,
        name,
        format: 'pdf',
        docSyncDueAt: due,
      }))
    )
    .returning({ id: resource.id })
  await syncDueSearchDocs(db, mockSearch, { log })
  return { pkg: pkg.id, res: resources.map((r) => r.id) }
}

const unit = (line: number, dl: number, terms: Record<string, number>): AnalysedUnit => ({
  lineFrom: line,
  charFrom: 0,
  lineTo: line,
  charTo: 10,
  dl,
  terms: Object.keys(terms),
  tfs: Object.values(terms),
})

async function* each(units: AnalysedUnit[]) {
  yield* units
}

/** `count` sections of the term, of lengths 10, 11, … — the shortest scores highest */
async function manySections(resourceId: string, packageId: string, term: number, count: number) {
  await db.execute(sql`
    INSERT INTO content_unit (resource_id, package_id, version, seq, source, line_from, char_from,
      line_to, char_to, dl, terms, tfs, analyzer_version)
    SELECT ${resourceId}, ${packageId}, 1, g, 0, g, 0, g, 1, 10 + g, ARRAY[${term}::int],
      ARRAY[1::int2], 1
    FROM generate_series(0, ${count - 1}) g`)
}

const df = async (field: number) =>
  (
    await db.execute<{ lexeme: string; df: number }>(sql`
      SELECT t.lexeme, d.df FROM search_term_df d JOIN search_term t ON t.id = d.term_id
      WHERE d.field = ${field} ORDER BY t.lexeme`)
  ).rows

const stats = async () =>
  (
    await db.execute<{ field: number; n: number; avgdl: number }>(
      sql`SELECT field, n, avgdl FROM search_field_stats ORDER BY field`
    )
  ).rows

const topRows = async (term: number) =>
  (
    await db.execute<{ unit_id: number; resource_id: string; impact: number; dl: number }>(sql`
      SELECT t.unit_id, t.resource_id, t.impact, cu.dl FROM unit_term_top t
      JOIN content_unit cu ON cu.id = t.unit_id
      WHERE t.term_id = ${term} ORDER BY t.impact DESC`)
  ).rows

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

describe('refreshSearchStats', () => {
  it('counts df and each field’s rows and mean length', async () => {
    const { pkg, res } = await seed()
    const target = { resourceId: res[0], packageId: pkg, version: 1, source: 'document' as const }
    await replaceContentUnits(db, target, () =>
      each([unit(0, 10, { 宿泊: 2, 施設: 1 }), unit(1, 30, { 宿泊: 1 })])
    )

    await refreshSearchStats(db)

    expect(await df(CONTENT_UNIT_STATS_FIELD)).toEqual([
      { lexeme: '宿泊', df: 2 },
      { lexeme: '施設', df: 1 },
    ])
    // The title, field 0, of the one dataset
    expect((await df(0)).length).toBeGreaterThan(0)
    expect((await df(0)).every((r) => r.df === 1)).toBe(true)
    // A resource's name, statistics number 8, in each of the two
    expect((await df(8)).map((r) => r.df)).toContain(1)
    const byField = new Map((await stats()).map((s) => [s.field, s]))
    expect(byField.get(CONTENT_UNIT_STATS_FIELD)).toEqual({
      field: CONTENT_UNIT_STATS_FIELD,
      n: 2,
      avgdl: 20,
    })
    expect(byField.get(0)?.n).toBe(1)
    expect(byField.get(8)?.n).toBe(2)
    // No dataset has notes: a field with no length has no row to divide by
    expect(byField.has(2)).toBe(false)
  })

  it('gives a term past the threshold its rows, a resource’s best few each', async () => {
    const { pkg, res } = await seed()
    const term = (await termIds(db, ['観光'])).get('観光')!
    const half = Math.ceil((UNIT_TOP_DF_THRESHOLD + 1) / 2)
    await manySections(res[0], pkg, term, half)
    await manySections(res[1], pkg, term, half)

    const result = await refreshSearchStats(db)

    expect(result.refilled).toBe(1)
    const rows = await topRows(term)
    expect(rows).toHaveLength(2 * UNIT_TOP_PER_RESOURCE)
    for (const id of res) {
      // The shortest of each resource's sections
      expect(
        rows
          .filter((r) => r.resource_id === id)
          .map((r) => r.dl)
          .sort()
      ).toEqual([10, 11, 12])
    }
    const [{ avgdl }] = await db
      .execute<{ avgdl: number }>(
        sql`SELECT avgdl FROM search_field_stats WHERE field = ${CONTENT_UNIT_STATS_FIELD}`
      )
      .then((r) => r.rows)
    expect(rows[0].impact).toBeCloseTo(1 / (1 + BM25_K1 * (1 - BM25_B + (BM25_B * 10) / avgdl)), 5)

    // Short of its target for want of resources: made again each time, as one that lost rows
    expect((await refreshSearchStats(db)).refilled).toBe(1)
  })

  it('leaves a term under the threshold with no rows to layer 2', async () => {
    const { pkg, res } = await seed()
    const term = (await termIds(db, ['観光'])).get('観光')!
    await manySections(res[0], pkg, term, 10)

    expect((await refreshSearchStats(db)).refilled).toBe(0)
    expect(await topRows(term)).toEqual([])
  })

  it('trims a term past its target back to its best rows', async () => {
    const { pkg, res } = await seed()
    const term = (await termIds(db, ['観光'])).get('観光')!
    // Rows from before, more than the floor; the term's df is small
    await manySections(res[0], pkg, term, UNIT_TOP_MIN_PER_TERM + 2)
    await db.execute(sql`
      INSERT INTO unit_term_top (term_id, unit_id, resource_id, impact)
      SELECT ${term}, id, resource_id, 1.0 / dl FROM content_unit`)

    const result = await refreshSearchStats(db)

    expect(result.trimmed).toBe(2)
    const rows = await topRows(term)
    expect(rows).toHaveLength(UNIT_TOP_MIN_PER_TERM)
    expect(Math.max(...rows.map((r) => r.dl))).toBe(10 + UNIT_TOP_MIN_PER_TERM - 1)
  })

  it('scores layer 3 again only when the sections’ mean length has moved', async () => {
    const { pkg, res } = await seed()
    const target = { resourceId: res[0], packageId: pkg, version: 1, source: 'document' as const }
    await replaceContentUnits(db, target, () => each([unit(0, 10, { 宿泊: 1 })]))

    // Counted for the first time: nothing scored before to score again
    expect((await refreshSearchStats(db)).rescored).toBe(false)
    // The mean length as it was
    expect((await refreshSearchStats(db)).rescored).toBe(false)
    // As if layer 3 were scored when the sections were far longer
    const scoredWith = (avgdl: number) =>
      db.execute(sql`UPDATE search_field_stats SET scored_avgdl = ${avgdl}
        WHERE field = ${CONTENT_UNIT_STATS_FIELD}`)
    await scoredWith(1000)
    expect((await refreshSearchStats(db)).rescored).toBe(true)
    // Against the mean length it was scored with, not the last count: a slow
    // drift is caught once it adds up
    await scoredWith(10.4)
    expect((await refreshSearchStats(db)).rescored).toBe(false)
    await scoredWith(10.6)
    expect((await refreshSearchStats(db)).rescored).toBe(true)
  })

  it('counts a field’s rows and mean length over the rows that have it', async () => {
    const { pkg } = await seed()
    // A dataset with notes beside one without
    await db.insert(packageTable).values({
      name: 'noted',
      title: '宿泊',
      notes: '宿泊 施設 の 一覧',
      state: 'active',
      docSyncDueAt: sql`NOW() - interval '1 minute'`,
    })
    await syncDueSearchDocs(db, mockSearch, { log })
    expect(pkg).toBeDefined()

    await refreshSearchStats(db)

    const notes = (await stats()).find((s) => s.field === 2)
    expect(notes?.n).toBe(1)
    expect(notes?.avgdl).toBeGreaterThan(0)
    expect((await stats()).find((s) => s.field === 0)?.n).toBe(2)
  })
})
