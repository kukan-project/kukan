/**
 * The rebuild of keyword search's tables on PostgreSQL, and what the admin
 * screen shows of them (ADR-061 stage 1; spec §6.3).
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { asc, eq, sql } from 'drizzle-orm'
import { job, packageSearch, packageTable, resource, searchRebuild } from '@kukan/db'
import { PostgresJobQueue } from '@kukan/queue'
import {
  REBUILD_SEARCH_TERMS_JOB_TYPE,
  REBUILD_SEARCH_UNITS_JOB_TYPE,
  REFRESH_SEARCH_STATS_JOB_TYPE,
  createLogger,
} from '@kukan/shared'
import { replaceContentUnits, type AnalysedUnit } from '../../../services/search/pg-content-units'
import {
  fanOutSearchRebuild,
  recordRebuiltResource,
  refreshSearchStatsAfter,
  searchTablesStatus,
  startSearchRebuild,
} from '../../../services/search/pg-search-rebuild'
import { getTestDb, cleanDatabase, closeTestDb } from '../../test-helpers/test-db'
import { createTestApp } from '../../test-helpers/test-app'

const db = getTestDb()
const queue = new PostgresJobQueue({ db })
const log = createLogger({ name: 'test', level: 'silent' })

async function seed() {
  const [pkg] = await db
    .insert(packageTable)
    .values({ name: 'tourism', title: '観光統計', state: 'active' })
    .returning({ id: packageTable.id })
  const [draft] = await db
    .insert(packageTable)
    .values({ name: 'draft', title: '下書き', state: 'draft' })
    .returning({ id: packageTable.id })
  const resources = await db
    .insert(resource)
    .values([
      { packageId: pkg.id, name: '年報', format: 'pdf' },
      { packageId: pkg.id, name: '月報', format: 'pdf' },
      { packageId: draft.id, name: '草稿', format: 'pdf' },
    ])
    .returning({ id: resource.id })
  return { pkg: pkg.id, res: resources.map((r) => r.id) }
}

const jobsOf = async (type: string) =>
  (await db.select({ payload: job.payload }).from(job).where(eq(job.type, type))).map(
    (j) => j.payload as Record<string, unknown>
  )

const run = async () => (await db.select().from(searchRebuild))[0]

async function* each(units: AnalysedUnit[]) {
  yield* units
}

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

describe('the rebuild of the search tables', () => {
  it('records itself in place of the last one, and queues its job', async () => {
    const first = await startSearchRebuild(db, queue)
    const second = await startSearchRebuild(db, queue)

    expect((await db.select().from(searchRebuild)).map((r) => r.id)).toEqual([second])
    expect(await jobsOf(REBUILD_SEARCH_TERMS_JOB_TYPE)).toEqual([
      { rebuildId: first },
      { rebuildId: second },
    ])
  })

  it('writes the metadata, then queues a job for each published resource', async () => {
    const { pkg, res } = await seed()
    const rebuildId = await startSearchRebuild(db, queue)

    expect(await fanOutSearchRebuild(db, queue, rebuildId, log)).toEqual({ resources: 2 })

    expect((await db.select().from(packageSearch)).map((r) => r.packageId)).toEqual([pkg])
    const [withTerms] = await db
      .select({ terms: resource.searchTerms })
      .from(resource)
      .where(eq(resource.id, res[0]))
    expect(withTerms.terms?.length).toBeGreaterThan(0)
    expect((await run()).total).toBe(2)
    expect((await jobsOf(REBUILD_SEARCH_UNITS_JOB_TYPE)).map((p) => p.resourceId).sort()).toEqual(
      [res[0], res[1]].sort()
    )
  })

  it('goes straight to the statistics where there is no resource', async () => {
    const rebuildId = await startSearchRebuild(db, queue)

    expect(await fanOutSearchRebuild(db, queue, rebuildId, log)).toEqual({ resources: 0 })
    expect(await jobsOf(REFRESH_SEARCH_STATS_JOB_TYPE)).toEqual([{ rebuildId }])
  })

  it('counts its resources off, and the last one queues the statistics', async () => {
    const { res } = await seed()
    const rebuildId = await startSearchRebuild(db, queue)
    await fanOutSearchRebuild(db, queue, rebuildId, log)

    await recordRebuiltResource(db, queue, rebuildId, res[0], null)
    expect(await jobsOf(REFRESH_SEARCH_STATS_JOB_TYPE)).toEqual([])
    await recordRebuiltResource(db, queue, rebuildId, res[1], 'reprocess it')

    expect(await run()).toMatchObject({ total: 2, done: 1, failed: 1, finished: null })
    expect(await jobsOf(REFRESH_SEARCH_STATS_JOB_TYPE)).toEqual([{ rebuildId }])
    const status = await searchTablesStatus(db, queue)
    expect(status.rebuild?.failures).toEqual([
      { resourceId: res[1], resource: '月報', dataset: '観光統計', reason: 'reprocess it' },
    ])
  })

  it('counts nothing for a rebuild another has replaced', async () => {
    const { res } = await seed()
    const old = await startSearchRebuild(db, queue)
    await startSearchRebuild(db, queue)

    await recordRebuiltResource(db, queue, old, res[0], 'gone')

    expect(await run()).toMatchObject({ done: 0, failed: 0 })
  })

  it('gathers every dataset at its end, counts, and records the end', async () => {
    const { pkg, res } = await seed()
    const rebuildId = await startSearchRebuild(db, queue)
    await fanOutSearchRebuild(db, queue, rebuildId, log)
    // As a resource's job writes it: the dataset not gathered
    await replaceContentUnits(
      db,
      { resourceId: res[0], packageId: pkg, version: 1, source: 'document' },
      () =>
        each([
          { lineFrom: 0, charFrom: 0, lineTo: 0, charTo: 5, dl: 3, terms: ['宿泊'], tfs: [1] },
        ]),
      { regather: false }
    )
    const termSet = async () =>
      (await db.select().from(packageSearch).where(eq(packageSearch.packageId, pkg)))[0].termSet
    const before = await termSet()

    await refreshSearchStatsAfter(db, rebuildId)

    const { rows } = await db.execute<{ id: number }>(
      sql`SELECT id FROM search_term WHERE lexeme = '宿泊'`
    )
    expect(before).not.toContain(rows[0].id)
    expect(await termSet()).toContain(rows[0].id)
    expect((await run()).finished).not.toBeNull()
  })

  it('shows how full the tables are', async () => {
    const { pkg, res } = await seed()
    const rebuildId = await startSearchRebuild(db, queue)
    await fanOutSearchRebuild(db, queue, rebuildId, log)
    await replaceContentUnits(
      db,
      { resourceId: res[0], packageId: pkg, version: 1, source: 'document' },
      () =>
        each([{ lineFrom: 0, charFrom: 0, lineTo: 0, charTo: 5, dl: 3, terms: ['宿泊'], tfs: [1] }])
    )
    await refreshSearchStatsAfter(db, undefined)

    const status = await searchTablesStatus(db, queue)

    expect(status).toMatchObject({
      datasets: { written: 1, target: 1 },
      resources: { withSections: 1, withContent: 0 },
      staleRows: 0,
      waitingJobs: 2,
      rebuild: { total: 2, done: 0, failed: 0, finished: null, failures: [] },
    })
    expect(status.statsCounted).not.toBeNull()
    expect(status.terms.count).toBeGreaterThan(0)
    expect(status.terms.maxId).toBeGreaterThan(0)
  })
})

describe('the routes', () => {
  it('say nothing, and queue nothing, where the tables are not written', async () => {
    vi.stubEnv('PG_SEARCH_PARALLEL', 'false')
    const app = createTestApp(db, { queue })

    const status = await app.request('/api/v1/admin/search/pg-status')
    expect(await status.json()).toEqual({ enabled: false })
    const rebuild = await app.request('/api/v1/admin/search/pg-rebuild', { method: 'POST' })
    expect(rebuild.status).toBe(400)
    expect(await db.select().from(searchRebuild)).toEqual([])
  })

  it('queue a rebuild and show it', async () => {
    const app = createTestApp(db, { queue })

    const rebuild = await app.request('/api/v1/admin/search/pg-rebuild', { method: 'POST' })
    expect(rebuild.status).toBe(200)
    const status = await (await app.request('/api/v1/admin/search/pg-status')).json()
    expect(status).toMatchObject({ enabled: true, rebuild: { total: null, done: 0 } })
    expect((await db.select().from(searchRebuild).orderBy(asc(searchRebuild.created))).length).toBe(
      1
    )
  })
})
