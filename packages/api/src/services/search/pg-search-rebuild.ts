/**
 * The rebuild of keyword search's tables on PostgreSQL, from the metadata and
 * what each resource's interpretation left (ADR-061 stage 1;
 * docs/specs/jp/phase-search-postgresql.md §6.3), and the state the admin
 * screen shows of them.
 *
 * An administrator queues it; its job writes the metadata's terms and fans
 * out one job per resource, which writes its sections and counts itself off.
 * The one that brings the count to the total queues the statistics, which
 * gather every dataset, count, and write the rebuild's end.
 */

import { and, asc, count, countDistinct, eq, gt, max, ne, sql } from 'drizzle-orm'
import {
  contentUnit,
  packageSearch,
  packageTable,
  resource,
  resourcePipeline,
  searchRebuild,
  searchFieldStats,
  searchRebuildFailure,
  searchTerm,
  type Database,
} from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import {
  REBUILD_SEARCH_TERMS_JOB_TYPE,
  REBUILD_SEARCH_UNITS_JOB_TYPE,
  REFRESH_SEARCH_STATS_JOB_TYPE,
  type Logger,
} from '@kukan/shared'
import { ANALYZER_VERSION } from '@kukan/text-analysis'
import { indexedResource } from './resource-docs'
import { regather } from './pg-search-write'
import { rebuildMetadataTerms } from './search-index'
import {
  refreshSearchStats,
  type SearchStatsOptions,
  type SearchStatsResult,
} from './pg-search-stats'

/** Nobody waits for any one of a rebuild's jobs (ADR-058 §6) */
const BULK = { priority: 'low' } as const

/** Resource jobs queued per transaction */
const FAN_OUT_BATCH = 1_000

/** Datasets gathered per transaction at the end */
const GATHER_BATCH = 100

/** Failed resources the admin screen lists at most */
const FAILURES_SHOWN = 100

/**
 * Start a rebuild: record it in place of the last one, and queue its job.
 * One still on its way is replaced too — its resources' jobs then count
 * themselves off nowhere, and their sections are written all the same.
 */
export async function startSearchRebuild(db: Database, queue: JobQueue): Promise<string> {
  return queue.transaction(db, async (tx) => {
    await tx.delete(searchRebuild)
    const [row] = await tx.insert(searchRebuild).values({}).returning({ id: searchRebuild.id })
    await queue.enqueue(REBUILD_SEARCH_TERMS_JOB_TYPE, { rebuildId: row.id }, { ...BULK, tx })
    return row.id
  })
}

/**
 * The rebuild's own job: every dataset's and resource's metadata terms, then
 * one job per live resource of a published dataset for its sections. The
 * total is written before any of them is queued, so none can finish the
 * count before it is there to finish.
 */
export async function fanOutSearchRebuild(
  db: Database,
  queue: JobQueue,
  rebuildId: string,
  log: Logger
): Promise<{ resources: number } | null> {
  // Thrown, for the queue's retry: returning would leave the rebuild preparing for good
  if (!(await rebuildMetadataTerms(db, log))) {
    throw new Error('PostgreSQL search tables cannot be written: no analyser, or not enabled here')
  }
  const ids = (
    await db
      .select({ id: resource.id })
      .from(resource)
      .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
      .where(indexedResource())
      .orderBy(asc(resource.id))
  ).map((r) => r.id)
  const [run] = await db
    .update(searchRebuild)
    .set({ total: ids.length })
    .where(eq(searchRebuild.id, rebuildId))
    .returning({ id: searchRebuild.id })
  // Replaced by a later one: that one's job writes everything again
  if (!run) return null
  if (ids.length === 0) {
    await queue.enqueue(REFRESH_SEARCH_STATS_JOB_TYPE, { rebuildId }, BULK)
    return { resources: 0 }
  }
  for (let i = 0; i < ids.length; i += FAN_OUT_BATCH) {
    const batch = ids.slice(i, i + FAN_OUT_BATCH)
    try {
      await queue.enqueueMany(
        REBUILD_SEARCH_UNITS_JOB_TYPE,
        batch.map((resourceId) => ({ rebuildId, resourceId })),
        BULK
      )
    } catch (err) {
      // Counted as theirs, or the count would never reach the total
      log.error({ err, rebuildId }, 'Rebuild of the search tables: queueing resources failed')
      for (const resourceId of batch) {
        await recordRebuiltResource(db, queue, rebuildId, resourceId, 'not queued')
      }
    }
  }
  return { resources: ids.length }
}

/**
 * Count one resource off the rebuild, with why it failed where it did; the
 * last one queues the statistics, which write the end.
 */
export async function recordRebuiltResource(
  db: Database,
  queue: JobQueue,
  rebuildId: string,
  resourceId: string,
  failure: string | null
): Promise<void> {
  await queue.transaction(db, async (tx) => {
    const [run] = await tx
      .update(searchRebuild)
      .set(
        failure === null
          ? { done: sql`${searchRebuild.done} + 1` }
          : { failed: sql`${searchRebuild.failed} + 1` }
      )
      .where(eq(searchRebuild.id, rebuildId))
      .returning({
        total: searchRebuild.total,
        done: searchRebuild.done,
        failed: searchRebuild.failed,
      })
    // Replaced by a later rebuild, which counts its own
    if (!run) return
    if (failure !== null) {
      await tx
        .insert(searchRebuildFailure)
        .values({ rebuildId, resourceId, reason: failure })
        .onConflictDoUpdate({
          target: [searchRebuildFailure.rebuildId, searchRebuildFailure.resourceId],
          set: { reason: failure },
        })
    }
    if (run.total !== null && run.done + run.failed === run.total) {
      await queue.enqueue(REFRESH_SEARCH_STATS_JOB_TYPE, { rebuildId }, { ...BULK, tx })
    }
  })
}

/**
 * The statistics, after a rebuild first gathers every dataset's terms — its
 * resources' jobs left that to here — and then writes its end.
 */
export async function refreshSearchStatsAfter(
  db: Database,
  rebuildId: string | undefined,
  options?: Pick<SearchStatsOptions, 'inTurn'>
): Promise<SearchStatsResult> {
  if (rebuildId) {
    let after: string | undefined
    for (;;) {
      const batch = await db
        .select({ id: packageSearch.packageId })
        .from(packageSearch)
        .where(after ? gt(packageSearch.packageId, after) : undefined)
        .orderBy(asc(packageSearch.packageId))
        .limit(GATHER_BATCH)
      if (batch.length === 0) break
      await db.transaction((tx) =>
        regather(
          tx,
          batch.map((r) => r.id)
        )
      )
      after = batch[batch.length - 1].id
    }
  }
  const result = await refreshSearchStats(db, options)
  if (rebuildId) {
    await db
      .update(searchRebuild)
      .set({ finished: sql`now()` })
      .where(eq(searchRebuild.id, rebuildId))
  }
  return result
}

/** What the admin screen's card shows of the tables (spec §6.3) */
export interface SearchTablesStatus {
  datasets: { written: number; target: number }
  resources: { withSections: number; withContent: number }
  /** Datasets and resources whose terms another analyser wrote */
  staleRows: number
  /** The rebuild's resource jobs still to run */
  waitingJobs: number
  statsCounted: string | null
  terms: { count: number; maxId: number | null }
  rebuild: {
    created: string
    finished: string | null
    total: number | null
    done: number
    failed: number
    failures: {
      resourceId: string
      resource: string | null
      dataset: string | null
      reason: string
    }[]
  } | null
}

export async function searchTablesStatus(
  db: Database,
  queue: JobQueue
): Promise<SearchTablesStatus> {
  const stale = ne(packageSearch.analyzerVersion, ANALYZER_VERSION)
  const [[datasets], target, [sections], withContent, staleRows, jobs, [stats], [terms], [run]] =
    await Promise.all([
      db
        .select({
          written: count(),
          stale: sql<number>`count(*) FILTER (WHERE ${stale})`.mapWith(Number),
        })
        .from(packageSearch),
      db.$count(packageTable, eq(packageTable.state, 'active')),
      // From the resource index alone: the card is read every few seconds while
      // a rebuild runs, and the sections are the largest table there is. Their
      // analyser is told by their resources', which a rebuild writes with them
      db.select({ resources: countDistinct(contentUnit.resourceId) }).from(contentUnit),
      db
        .select({ n: count() })
        .from(resource)
        .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
        .innerJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
        .where(
          and(
            indexedResource(),
            sql`coalesce((${resourcePipeline.metadata}->>'contentChunks')::int, 0) > 0`
          )
        )
        .then(([r]) => r.n),
      db.$count(resource, ne(resource.searchAnalyzerVersion, ANALYZER_VERSION)),
      queue.countJobs(),
      db.select({ at: max(searchFieldStats.updated) }).from(searchFieldStats),
      db.select({ count: count(), maxId: max(searchTerm.id) }).from(searchTerm),
      db.select().from(searchRebuild).limit(1),
    ])
  const failures = run
    ? await db
        .select({
          resourceId: searchRebuildFailure.resourceId,
          resource: resource.name,
          dataset: packageTable.title,
          reason: searchRebuildFailure.reason,
        })
        .from(searchRebuildFailure)
        .leftJoin(resource, eq(resource.id, searchRebuildFailure.resourceId))
        .leftJoin(packageTable, eq(packageTable.id, resource.packageId))
        .where(eq(searchRebuildFailure.rebuildId, run.id))
        .orderBy(asc(searchRebuildFailure.resourceId))
        .limit(FAILURES_SHOWN)
    : []
  return {
    datasets: { written: datasets.written, target },
    resources: { withSections: sections.resources, withContent },
    staleRows: datasets.stale + staleRows,
    waitingJobs: jobs
      .filter((j) => j.type === REBUILD_SEARCH_UNITS_JOB_TYPE && j.status !== 'dead')
      .reduce((n, j) => n + j.count, 0),
    statsCounted: stats?.at?.toISOString() ?? null,
    terms: { count: terms.count, maxId: terms.maxId },
    rebuild: run
      ? {
          created: run.created.toISOString(),
          finished: run.finished?.toISOString() ?? null,
          total: run.total,
          done: run.done,
          failed: run.failed,
          failures,
        }
      : null,
  }
}
