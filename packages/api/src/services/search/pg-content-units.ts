/**
 * Writes of the sections of resources' text to PostgreSQL's search tables:
 * layer 2 (`content_unit`) and layer 3 (`unit_term_top`) (ADR-061 stage 1;
 * docs/specs/jp/phase-search-postgresql.md §5.2).
 *
 * The worker's Index step analyses the text and writes it here, in the run
 * that writes the content chunks to OpenSearch. What removes the chunks
 * removes the sections, through the search adapter (`withContentUnitDeletes`).
 */

import { sql } from 'drizzle-orm'
import { contentUnit, termIds, type Database, type Transaction } from '@kukan/db'
import type { SearchAdapter } from '@kukan/search-adapter'
import {
  CONTENT_UNIT_SOURCES,
  CONTENT_UNIT_STATS_FIELD,
  UNIT_TOP_PER_RESOURCE,
  createLogger,
  type ContentUnitSource,
} from '@kukan/shared'
import { ANALYZER_VERSION } from '@kukan/text-analysis'
import { INT2_MAX, pgSearchEnabled, regather } from './pg-search-write'
import { unitImpact } from './pg-search-stats'

export { pgSearchEnabled }

/** A section as the heavy process analysed it: its terms as text */
export interface AnalysedUnit {
  lineFrom: number
  charFrom: number
  lineTo: number
  charTo: number
  pageFrom?: number
  pageTo?: number
  heading?: string
  /** The length BM25 normalises by */
  dl: number
  /** Each term once, with its count in `tfs` */
  terms: string[]
  tfs: number[]
}

export interface ContentUnitsTarget {
  resourceId: string
  packageId: string
  /** `resource_version.version` of the content the sections were read from */
  version: number
  source: ContentUnitSource
}

/**
 * `regather: false` is for the rebuild, whose resources' jobs would each
 * gather their whole dataset again: it gathers every dataset once at its end.
 */
export interface GatherOption {
  regather?: boolean
}

/** Rows a statement inserts at most */
const INSERT_BATCH = 500

const log = createLogger({ name: 'pg-search' })

/**
 * Replace the resource's sections with `units`, then its layer-3 rows, then
 * gather its dataset's terms again, in one transaction. The terms go into the
 * dictionary first, outside it (spec §4.1). `units` is read twice: for the
 * terms, then for the rows, so a long text is never held whole.
 *
 * @returns the sections written.
 */
export async function replaceContentUnits(
  db: Database,
  target: ContentUnitsTarget,
  units: () => AsyncIterable<AnalysedUnit>,
  { regather: gather = true }: GatherOption = {}
): Promise<number> {
  const lexemes = new Set<string>()
  for await (const unit of units()) for (const t of unit.terms) lexemes.add(t)
  const ids = await termIds(db, lexemes)

  return db.transaction(async (tx) => {
    await dropUnits(tx, [target.resourceId])
    let seq = 0
    let batch: (typeof contentUnit.$inferInsert)[] = []
    const flush = async () => {
      if (batch.length > 0) await tx.insert(contentUnit).values(batch)
      batch = []
    }
    for await (const unit of units()) {
      const row = encodeUnit(unit, ids)
      if (!row) continue
      batch.push({
        resourceId: target.resourceId,
        packageId: target.packageId,
        version: target.version,
        seq: seq++,
        source: CONTENT_UNIT_SOURCES[target.source],
        lineFrom: unit.lineFrom,
        charFrom: unit.charFrom,
        lineTo: unit.lineTo,
        charTo: unit.charTo,
        pageFrom: unit.pageFrom ?? null,
        pageTo: unit.pageTo ?? null,
        heading: unit.heading ?? null,
        dl: Math.min(unit.dl, INT2_MAX),
        ...row,
        analyzerVersion: ANALYZER_VERSION,
      })
      if (batch.length >= INSERT_BATCH) await flush()
    }
    await flush()
    await insertTopRows(tx, target.resourceId, [...ids.values()])
    if (gather) await regather(tx, [target.packageId])
    return seq
  })
}

/** A section's terms as IDs, ascending, with their counts; null where none has an ID */
function encodeUnit(
  unit: AnalysedUnit,
  ids: Map<string, number>
): { terms: number[]; tfs: number[] } | null {
  const pairs: [number, number][] = []
  unit.terms.forEach((t, i) => {
    const id = ids.get(t)
    if (id !== undefined) pairs.push([id, Math.min(unit.tfs[i], INT2_MAX)])
  })
  if (pairs.length === 0) return null
  pairs.sort((a, b) => a[0] - b[0])
  return { terms: pairs.map((p) => p[0]), tfs: pairs.map((p) => p[1]) }
}

/**
 * The resource's sections in layer 3, for the terms that have rows there: the
 * best few per term, scored with the latest statistics (ADR-061 §決定 4). A
 * term without rows is left to the periodic job, which adds them once its df
 * passes the threshold, and which trims each term back to its target. Nothing
 * is written before the statistics are first counted.
 */
async function insertTopRows(tx: Transaction, resourceId: string, terms: number[]): Promise<void> {
  await tx.execute(sql`
    INSERT INTO unit_term_top (term_id, unit_id, resource_id, impact)
    SELECT term_id, unit_id, ${resourceId}::uuid, impact FROM (
      SELECT term_id, unit_id, impact,
        row_number() OVER (PARTITION BY term_id ORDER BY impact DESC) AS rank
      FROM (
        SELECT u.term_id, cu.id AS unit_id,
          ${unitImpact(sql`u.tf`, sql`cu.dl`, sql`s.avgdl`)} AS impact
        FROM content_unit cu
        CROSS JOIN LATERAL unnest(cu.terms, cu.tfs::real[]) AS u(term_id, tf)
        JOIN search_field_stats s ON s.field = ${CONTENT_UNIT_STATS_FIELD}
        WHERE cu.resource_id = ${resourceId} AND u.term_id IN (
          -- Each of the resource's terms looked up once, not once per section
          SELECT t FROM unnest(${sql.param(terms)}::int[]) AS t
          WHERE EXISTS (SELECT FROM unit_term_top top WHERE top.term_id = t))
      ) scored
    ) ranked
    WHERE rank <= ${UNIT_TOP_PER_RESOURCE}`)
}

/** Remove the resource's sections, for a rebuild that found it has none to write */
export async function removeContentUnits(
  db: Database,
  resourceId: string,
  { regather: gather = true }: GatherOption = {}
): Promise<void> {
  await db.transaction(async (tx) => {
    const packageIds = await dropUnits(tx, [resourceId])
    if (gather) await regather(tx, packageIds)
  })
}

/** Delete the resources' sections and layer-3 rows; returns the datasets they were in */
async function dropUnits(tx: Transaction, resourceIds: string[]): Promise<string[]> {
  const ids = sql.param(resourceIds)
  await tx.execute(sql`DELETE FROM unit_term_top WHERE resource_id = ANY(${ids}::uuid[])`)
  const { rows } = await tx.execute<{ package_id: string }>(sql`
    DELETE FROM content_unit WHERE resource_id = ANY(${ids}::uuid[]) RETURNING package_id`)
  return [...new Set(rows.map((r) => r.package_id))]
}

/**
 * `search` with each removal of a resource's content chunks removing its
 * sections too, on a site that writes them (spec §5.2): the chunks and the
 * sections then go together wherever the content index is cleared — a
 * resource deleted, a version replaced or purged, a withdrawal discarded, a
 * repair of the index. Stage 1 compares the two, so a failure here is logged
 * and the removal of the chunks stands.
 */
export function withContentUnitDeletes<T extends SearchAdapter>(search: T, db: Database): T {
  if (!pgSearchEnabled()) return search
  const deleteContent = async (resourceId: string) => {
    await search.deleteContent(resourceId)
    try {
      await removeContentUnits(db, resourceId)
    } catch (err) {
      log.error(
        { err, resourceId },
        'PostgreSQL search tables: removing sections failed; a rebuild puts it right'
      )
    }
  }
  return new Proxy(search, {
    get(target, prop) {
      if (prop === 'deleteContent') return deleteContent
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
