/**
 * The statistics of keyword search on PostgreSQL, and layer 3 brought up to
 * them (ADR-061 §決定 3, §決定 4; docs/specs/jp/phase-search-postgresql.md
 * §6.1, §6.2). Run by the daily job and at the end of a rebuild: nothing
 * written between two runs changes a df or a mean length.
 */

import { sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import type { Database, Transaction } from '@kukan/db'
import {
  BM25_B,
  BM25_K1,
  CONTENT_UNIT_STATS_FIELD,
  UNIT_TOP_AVGDL_DRIFT,
  UNIT_TOP_DF_SHARE,
  UNIT_TOP_DF_THRESHOLD,
  UNIT_TOP_MIN_PER_TERM,
  UNIT_TOP_PER_RESOURCE,
} from '@kukan/shared'
import { lockInTransaction } from '../concurrency/advisory-lock'
import {
  DATASET_FIELD_COUNT,
  RESOURCE_FIELD_COUNT,
  RESOURCE_STATS_FIELD_BASE,
} from './pg-search-write'
import { refillReadingOnce } from './pg-refill-once'

/**
 * Two runs at once would each insert the counts the other deleted, and a
 * term's rows refilled by both would be there twice: each refill's delete
 * reads before the other's insert commits. Taken by every transaction that
 * rewrites the statistics or layer 3, so the second waits and then reads it all.
 */
const SEARCH_STATS_LOCK = 'search_stats'

/** Terms whose layer-3 rows one statement makes again: after a rebuild, tens of thousands */
const REFILL_BATCH = 1_000

/**
 * The share of the sections, by the sum of the terms' dfs, past which the
 * terms are made again by reading layer 2 once. SQL scored about 2,100
 * sections a second and a read of all of it took about 140 s, on 150,000
 * synthetic resources: they cross near 6%.
 */
export const REFILL_READ_ONCE_SHARE = 0.05

/** BM25's tf part, without idf: what layer 3 orders a term's sections by */
export const unitImpact = (tf: SQL, dl: SQL, avgdl: SQL): SQL =>
  sql`${tf} / (${tf} + ${BM25_K1}::real * (1 - ${BM25_B}::real + ${BM25_B}::real * ${dl} / ${avgdl}))`

/** A term's layer-3 rows aimed at: the larger of a floor and a share of its df */
const target = (df: SQL): SQL =>
  sql`greatest(${UNIT_TOP_MIN_PER_TERM}, ceil(${df} * ${UNIT_TOP_DF_SHARE}::real))::int`

export interface SearchStatsOptions {
  /** Where the read of layer 2 runs: the worker's turn at its memory (`heavySection`) */
  inTurn?: <T>(fn: () => Promise<T>) => Promise<T>
  /** {@link REFILL_READ_ONCE_SHARE}, to choose the way in a test */
  readOnceShare?: number
  /** The heap slots a read holds (`REFILL_PASS_SLOTS`), to split the terms in a test */
  passSlots?: number
}

export interface SearchStatsResult {
  /** Whether layer 3's scores were worked out again for a new mean length */
  rescored: boolean
  /** Terms whose rows were made again from layer 2 */
  refilled: number
  /** Rows taken off terms past their target */
  trimmed: number
}

/**
 * Count df and each field's row count and mean length again (spec §6.1), score
 * layer 3 again where the sections' mean length moved, and refill and trim it
 * (spec §6.2).
 */
export async function refreshSearchStats(
  db: Database,
  options: SearchStatsOptions = {}
): Promise<SearchStatsResult> {
  const rescored = await db.transaction(async (tx) => {
    await lockInTransaction(tx, SEARCH_STATS_LOCK, '')
    // The mean length layer 3 was last scored with: compared with that rather
    // than with yesterday's, a slow drift is caught once it adds up
    const [before] = (
      await tx.execute<{ scored: number | null; avgdl: number }>(sql`
        SELECT scored_avgdl AS scored, avgdl FROM search_field_stats
        WHERE field = ${CONTENT_UNIT_STATS_FIELD}`)
    ).rows
    await countStats(tx)
    const [after] = (
      await tx.execute<{ avgdl: number }>(sql`
        SELECT avgdl FROM search_field_stats WHERE field = ${CONTENT_UNIT_STATS_FIELD}`)
    ).rows
    if (!after) return false
    // Nothing scored before: the rows there were scored with today's figures or near them
    const scored = before ? (before.scored ?? before.avgdl) : after.avgdl
    const drifted = Math.abs(after.avgdl - scored) >= scored * UNIT_TOP_AVGDL_DRIFT
    if (drifted) {
      await tx.execute(sql`
        UPDATE unit_term_top t SET impact = ${unitImpact(
          sql`cu.tfs[array_position(cu.terms, t.term_id)]::real`,
          sql`cu.dl`,
          sql`${after.avgdl}::real`
        )}
        FROM content_unit cu WHERE cu.id = t.unit_id`)
    }
    await tx.execute(sql`
      UPDATE search_field_stats SET scored_avgdl = ${drifted ? after.avgdl : scored}
      WHERE field = ${CONTENT_UNIT_STATS_FIELD}`)
    return drifted
  })
  const refilled = await refillTopRows(db, options)
  const trimmed = await trimTopRows(db)
  return { rescored, refilled, trimmed }
}

/**
 * df and the per-field figures, counted afresh. Only what a search reads: the
 * datasets layer 1 holds, their live resources, and those resources' sections
 * — as `regather` gathers `term_set`. Deleted and inserted rather than
 * truncated, which would hold every search's read until the commit.
 *
 * A field's row count and mean length are over the rows that have it, as
 * Lucene's `docCount` and its mean are: a resource with no description is
 * not a description of length 0.
 */
async function countStats(tx: Transaction): Promise<void> {
  const base = RESOURCE_STATS_FIELD_BASE
  await tx.execute(sql`DELETE FROM search_term_df`)
  await tx.execute(sql`
    INSERT INTO search_term_df (term_id, field, df)
    SELECT m.t >> 3, m.t & 7, count(*) FROM package_search ps, unnest(ps.meta_terms) m(t)
      GROUP BY 1, 2
    UNION ALL
    SELECT s.t >> 3, ${base} + (s.t & 7), count(*) FROM ${liveResources}, unnest(r.search_terms) s(t)
      GROUP BY 1, 2
    UNION ALL
    SELECT u.t, ${CONTENT_UNIT_STATS_FIELD}, count(*) FROM content_unit cu
      JOIN resource r ON r.id = cu.resource_id AND r.state = 'active', unnest(cu.terms) u(t)
      GROUP BY 1`)
  const datasetDl = sql`ps.meta_dl[f.field + 1]`
  const resourceDl = sql`r.search_dl[f.field + 1]`
  // Upserted, not replaced: the row keeps the mean length layer 3 was scored with
  await tx.execute(sql`
    WITH counted AS (
      SELECT f.field, count(*) FILTER (WHERE ${datasetDl} > 0)::int AS n,
        avg(nullif(${datasetDl}, 0))::real AS avgdl
        FROM package_search ps, generate_series(0, ${DATASET_FIELD_COUNT - 1}) f(field)
        GROUP BY f.field
      UNION ALL
      SELECT ${base} + f.field, count(*) FILTER (WHERE ${resourceDl} > 0)::int,
        avg(nullif(${resourceDl}, 0))::real
        FROM ${liveResources}, generate_series(0, ${RESOURCE_FIELD_COUNT - 1}) f(field)
        GROUP BY f.field
      UNION ALL
      SELECT ${CONTENT_UNIT_STATS_FIELD}, count(*)::int, avg(cu.dl)::real FROM content_unit cu
        JOIN resource r ON r.id = cu.resource_id AND r.state = 'active'
    ),
    -- A field nothing holds has no mean length, which a score divides by
    gone AS (DELETE FROM search_field_stats WHERE field NOT IN
      (SELECT field FROM counted WHERE n > 0 AND avgdl > 0))
    INSERT INTO search_field_stats (field, n, avgdl, updated)
    SELECT field, n, avgdl, now() FROM counted WHERE n > 0 AND avgdl > 0
    ON CONFLICT (field) DO UPDATE SET n = excluded.n, avgdl = excluded.avgdl,
      updated = excluded.updated`)
}

/** The live resources of the datasets layer 1 holds, with their terms written */
const liveResources = sql`resource r JOIN package_search ps ON ps.package_id = r.package_id
  AND r.state = 'active' AND r.search_terms IS NOT NULL`

/**
 * Make again from layer 2 the rows of the terms that need them: one under its
 * target, and one whose df has passed the threshold with no rows yet (ADR-061
 * §決定 4). Many of them — after a rebuild, nearly every common term — by
 * reading layer 2 once; a few in SQL, a batch of terms to a statement. A
 * statement's delete and insert read one snapshot: a section written between
 * the two is in neither, rather than in both.
 */
async function refillTopRows(db: Database, options: SearchStatsOptions): Promise<number> {
  const { rows } = await db.execute<{ term_id: number; target: number; df: number }>(sql`
    SELECT term_id, target, df FROM (
      SELECT d.term_id, d.df, h.n, ${target(sql`d.df`)} AS target
      FROM search_term_df d
      LEFT JOIN (SELECT term_id, count(*) AS n FROM unit_term_top GROUP BY term_id) h
        ON h.term_id = d.term_id
      WHERE d.field = ${CONTENT_UNIT_STATS_FIELD}
    ) t WHERE (n IS NULL AND df > ${UNIT_TOP_DF_THRESHOLD}) OR n < target
    ORDER BY term_id`)
  if (rows.length === 0) return 0
  const [stats] = (
    await db.execute<{ n: number }>(
      sql`SELECT n FROM search_field_stats WHERE field = ${CONTENT_UNIT_STATS_FIELD}`
    )
  ).rows
  const reads = rows.reduce((sum, r) => sum + Number(r.df), 0)
  const { inTurn = (fn) => fn(), readOnceShare = REFILL_READ_ONCE_SHARE, passSlots } = options
  if (stats && reads > stats.n * readOnceShare) {
    // A term has no more rows than sections: its target past its df holds slots never filled
    const terms = rows.map((r) => ({ termId: r.term_id, target: Math.min(r.target, Number(r.df)) }))
    const lock = (client: PoolClient) => lockInTransaction(drizzle(client), SEARCH_STATS_LOCK, '')
    if (await inTurn(() => refillReadingOnce(db, terms, lock, passSlots))) return rows.length
  }
  for (let i = 0; i < rows.length; i += REFILL_BATCH) {
    const batch = rows.slice(i, i + REFILL_BATCH)
    const terms = sql.param(batch.map((r) => r.term_id))
    const targets = sql.param(batch.map((r) => r.target))
    const impact = unitImpact(sql`u.tf`, sql`cu.dl`, sql`s.avgdl`)
    await db.transaction(async (tx) => {
      await lockInTransaction(tx, SEARCH_STATS_LOCK, '')
      await tx.execute(sql`
        WITH wanted AS (
          SELECT * FROM unnest(${terms}::int[], ${targets}::int[]) AS w(term_id, target)),
        gone AS (DELETE FROM unit_term_top t USING wanted w WHERE t.term_id = w.term_id)
        INSERT INTO unit_term_top (term_id, unit_id, resource_id, impact)
        SELECT term_id, unit_id, resource_id, impact FROM (
          SELECT term_id, unit_id, resource_id, impact, target,
            row_number() OVER (PARTITION BY term_id ORDER BY impact DESC) AS term_rank
          FROM (
            SELECT u.term_id, cu.id AS unit_id, cu.resource_id, w.target, ${impact} AS impact,
              row_number() OVER (PARTITION BY u.term_id, cu.resource_id ORDER BY ${impact} DESC)
                AS resource_rank
            FROM content_unit cu
            CROSS JOIN LATERAL unnest(cu.terms, cu.tfs::real[]) AS u(term_id, tf)
            JOIN wanted w ON w.term_id = u.term_id
            JOIN search_field_stats s ON s.field = ${CONTENT_UNIT_STATS_FIELD}
            WHERE cu.terms && ${terms}::int[]
          ) scored
          -- A resource's best few, then the term's best of those
          WHERE resource_rank <= ${UNIT_TOP_PER_RESOURCE}
        ) ranked WHERE term_rank <= target`)
    })
  }
  return rows.length
}

/** Take each term past its target back to it, keeping its best rows */
async function trimTopRows(db: Database): Promise<number> {
  return db.transaction(async (tx) => {
    await lockInTransaction(tx, SEARCH_STATS_LOCK, '')
    const { rowCount } = await tx.execute(sql`
      DELETE FROM unit_term_top t USING (
        SELECT term_id, unit_id FROM (
          SELECT top.term_id, top.unit_id,
            row_number() OVER (PARTITION BY top.term_id ORDER BY top.impact DESC) AS rank,
            ${target(sql`coalesce(d.df, 0)`)} AS target
          FROM unit_term_top top
          LEFT JOIN search_term_df d
            ON d.field = ${CONTENT_UNIT_STATS_FIELD} AND d.term_id = top.term_id
          WHERE top.term_id IN (SELECT term_id FROM unit_term_top GROUP BY term_id
            HAVING count(*) > ${UNIT_TOP_MIN_PER_TERM})
        ) ranked WHERE rank > target
      ) past WHERE t.term_id = past.term_id AND t.unit_id = past.unit_id`)
    return rowCount ?? 0
  })
}
