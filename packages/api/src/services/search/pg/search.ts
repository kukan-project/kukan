/**
 * Dataset search on PostgreSQL's search tables (ADR-061 stage 1;
 * docs/specs/jp/phase-search-postgresql.md §7.1–§7.3, §8.1). Called only by
 * `engine=postgres`, for the comparison with OpenSearch: what the users get
 * stays OpenSearch's.
 *
 * Holds still what the comparison must not vary: the fusion window, RRF and
 * the vector vote, the relaxing of the words, and what the facets count. The
 * keyword leg and the vector leg are read in one statement, filtered once on
 * layer 1 (§7.2), and fused by the same `fuseRrf` as `hybridSearch`.
 */

import { sql, type SQL } from 'drizzle-orm'
import {
  CONTENT_LEG_WEIGHT,
  MAX_MATCHED_RESOURCES_PER_PACKAGE,
  RESOURCE_LEG_WEIGHT,
} from '@kukan/search-adapter'
import type { DatasetDoc, MatchedResource, SearchFacets, SearchQuery } from '@kukan/search-adapter'
import { CONTENT_UNIT_SOURCES, EMPTY_FACETS, type SemanticState } from '@kukan/shared'
import type { Analyze } from '@kukan/text-analysis'
import { FUSION_WINDOW } from '../../../config'
import type { UnitAddress } from '../passage-text'
import {
  embedQuery,
  fetchNamedResources,
  fetchSemanticDocs,
  fuseWindows,
  mergeFacets,
  relaxedSteps,
  vectorLegPlan,
  withSemanticResource,
  type HybridSearchDeps,
  type HybridSearchQuery,
  type HybridSearchResult,
} from '../hybrid-search'
import {
  chooseRoute,
  datasetWhere,
  facetStatement,
  filterClauses,
  holds,
  inSearchTx,
  ints,
  rankedCtes,
  resourceScore,
  tagClause,
  unitScore,
  type PgRoute,
} from './keyword'
import { prepareQuery, type PgQuery } from './query-terms'

export type PgSearchDeps = Pick<
  HybridSearchDeps,
  'db' | 'dbSearch' | 'ai' | 'logger' | 'settings'
> & {
  analyze: Analyze
}

export interface PgSearchResult extends HybridSearchResult {
  /** How the sections were scored; null for a listing or a sorted search, which score nothing */
  route: PgRoute | null
  /** q as it was read: the passages' second stage scores the sections with it */
  query: PgQuery | null
}

interface VectorHitRow {
  id: string
  resourceId: string
  similarity: number
}

/** Search datasets on PostgreSQL, as `hybridSearch` does on OpenSearch */
export async function pgSearch(
  deps: PgSearchDeps,
  query: HybridSearchQuery
): Promise<PgSearchResult> {
  const { db, dbSearch, ai, logger } = deps
  const text = query.q.trim()
  const offset = query.offset ?? 0
  const limit = query.limit ?? 20

  // The query embedding is the slow part of the vector leg: under way while the counts run
  const [plan, q] = await Promise.all([
    dbSearch.searchByVector ? vectorLegPlan(deps, query) : null,
    text ? prepareQuery(db, deps.analyze, text) : null,
  ])
  const vectorPromise = plan ? embedQuery(ai, plan.key, text, logger) : Promise.resolve(null)
  const filters = filterClauses(query.filters)
  const whereFor = (minWords?: number) => datasetWhere(query.filters, q, minWords)

  // The facets of all of q's words alongside the count: redone only where the words are relaxed
  let facetsPromise = query.facets ? facets(db, whereFor(), query) : undefined
  // Handled now, awaited last: a rejection must not go unobserved meanwhile
  facetsPromise?.catch(() => {})

  // Fewer of q's words, a step at a time, where no dataset holds all of them
  let minWords: number | undefined
  let total = await count(db, whereFor())
  if (q && query.relax && total === 0) {
    for (const k of relaxedSteps(q.words.length)) {
      const n = await count(db, whereFor(k))
      if (n > 0) {
        minWords = k
        total = n
        break
      }
    }
    if (minWords !== undefined && query.facets) {
      facetsPromise = facets(db, whereFor(minWords), query)
      facetsPromise.catch(() => {})
    }
  }
  const scored = q !== null && query.sortBy === undefined
  const route = scored ? chooseRoute(total, q.content.units / Math.max(1, q.datasets)) : null
  const ranked = rankedCtes(query, whereFor(minWords), q, route ?? 'full', minWords)

  const vector = await vectorPromise
  let semantic: SemanticState = plan ? 'degraded' : 'off'
  // An adapter that cannot say where its floor is gets the old full vote, and no cut
  const floor = plan ? dbSearch.vectorFloor?.(plan.similarityOffset) : undefined
  let window: { bm: string[]; vc: VectorHitRow[] } | null = null
  if (vector && plan) {
    try {
      window = await fusedWindow(db, ranked, filters, vector, plan.key, floor ?? 0)
      semantic = 'applied'
    } catch (err) {
      logger.error({ err }, 'Vector search failed — degrading to keyword-only search')
    }
  }

  let pageIds: string[]
  let fusedTotal = total
  let hits = new Map<string, VectorHitRow>()
  let vectorOnly = new Set<string>()
  let voteWeight = (_similarity: number) => 1
  const fused = window && fuseWindows(window.bm, window.vc, floor)
  // Past the fused list but within the keyword total: keyword order, as hybridSearch pages
  if (!window || !fused || (offset >= fused.fusedIds.length && total > offset)) {
    pageIds = await keywordPage(db, ranked, offset, limit)
  } else {
    ;({ vectorOnly, voteWeight } = fused)
    hits = new Map(window.vc.map((hit) => [hit.id, hit]))
    pageIds = fused.fusedIds.slice(offset, offset + limit)
    fusedTotal = Math.max(total, fused.fusedIds.length)
  }

  const keywordIds = pageIds.filter((id) => !vectorOnly.has(id))
  const [docs, matched, missing, named, baseFacets, extraFacets] = await Promise.all([
    pageIds.length ? fetchSemanticDocs(db, pageIds) : new Map<string, DatasetDoc>(),
    q ? matchedResources(db, q, keywordIds, minWords) : new Map<string, MatchedResource[]>(),
    q && minWords !== undefined ? missingWords(db, q, keywordIds) : new Map<string, string[]>(),
    hits.size
      ? fetchNamedResources(
          db,
          pageIds.flatMap((id) => (hits.get(id) ? [hits.get(id)!.resourceId] : []))
        )
      : new Map<string, MatchedResource>(),
    facetsPromise,
    query.facets && vectorOnly.size
      ? facets(db, sql`p.package_id = ANY(${sql.param([...vectorOnly])}::uuid[])`, query)
      : undefined,
  ])

  const items = pageIds.flatMap((id) => {
    const found = docs.get(id)
    if (!found) return []
    const semanticOnly = vectorOnly.has(id)
    const { matchSource: _semantic, ...plain } = found
    const resources = matched.get(id) ?? []
    let doc: DatasetDoc = semanticOnly
      ? found
      : {
          ...plain,
          ...(resources.length && {
            matchedResources: resources.slice(0, MAX_MATCHED_RESOURCES_PER_PACKAGE),
            matchedResourcesCount: { total: resources.length, atLeast: false },
          }),
          ...(missing.get(id)?.length && { missingWords: missing.get(id) }),
        }
    const hit = hits.get(id)
    const resource = hit && named.get(hit.resourceId)
    if (hit && resource)
      doc = withSemanticResource(
        doc,
        {
          ...(doc.matchedResources?.find((r) => r.id === hit.resourceId) ?? resource),
          similarity: hit.similarity,
        },
        voteWeight(hit.similarity)
      )
    return [doc]
  })

  const facetResult = extraFacets ? mergeFacets(baseFacets, extraFacets) : baseFacets
  return {
    items,
    total: fusedTotal,
    offset,
    limit,
    ...(facetResult && { facets: facetResult }),
    minWords,
    semantic,
    route,
    query: q,
  }
}

async function count(db: PgSearchDeps['db'], where: SQL): Promise<number> {
  const { rows } = await inSearchTx(db, (tx) =>
    tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM package_search p WHERE ${where}`)
  )
  return rows[0].n
}

/** A page of the keyword order */
async function keywordPage(
  db: PgSearchDeps['db'],
  ranked: SQL,
  offset: number,
  limit: number
): Promise<string[]> {
  const { rows } = await inSearchTx(db, (tx) =>
    tx.execute<{ package_id: string }>(sql`WITH ${ranked}
      SELECT package_id FROM bm WHERE rk > ${offset} AND rk <= ${offset + limit} ORDER BY rk`)
  )
  return rows.map((r) => r.package_id)
}

/**
 * Both legs' windows in one statement: the keyword leg's top FUSION_WINDOW,
 * and the vector leg's, each dataset placed at its closest resource
 * (ADR-054), over the datasets the filters admit on layer 1.
 */
async function fusedWindow(
  db: PgSearchDeps['db'],
  ranked: SQL,
  filters: SQL[],
  vector: number[],
  modelKey: string,
  floor: number
): Promise<{ bm: string[]; vc: VectorHitRow[] }> {
  const { rows } = await inSearchTx(db, (tx) =>
    tx.execute<{ leg: 'bm' | 'vc'; package_id: string; resource_id: string | null; value: number }>(
      fusedWindowStatement(ranked, filters, vector, modelKey, floor)
    )
  )
  return {
    bm: rows.filter((r) => r.leg === 'bm').map((r) => r.package_id),
    vc: rows
      .filter((r) => r.leg === 'vc')
      .map((r) => ({ id: r.package_id, resourceId: r.resource_id!, similarity: r.value })),
  }
}

/** `fusedWindow`'s statement: what the benchmark explains (spec §8.4) */
export function fusedWindowStatement(
  ranked: SQL,
  filters: SQL[],
  vector: number[],
  modelKey: string,
  floor: number
): SQL {
  // The CASE guard computes the distance only in the asked vector space, as searchByVector
  return sql`WITH ${ranked},
        f AS MATERIALIZED (SELECT p.package_id FROM package_search p WHERE ${sql.join(filters, sql` AND `)}),
        vbest AS (
          SELECT DISTINCT ON (r.package_id) r.package_id, r.id AS resource_id,
            CASE WHEN r.embedding_model = ${modelKey}
              THEN r.embedding <=> ${JSON.stringify(vector)}::vector END AS dist
          FROM resource r JOIN f ON f.package_id = r.package_id
          WHERE r.state = 'active' AND r.embedding IS NOT NULL AND r.embedding_model = ${modelKey}
          ORDER BY r.package_id, dist, r.id),
        vc AS (SELECT * FROM vbest ORDER BY dist, package_id LIMIT ${FUSION_WINDOW})
      (SELECT 'bm' AS leg, package_id, NULL::uuid AS resource_id, rk::float8 AS value
        FROM bm WHERE rk <= ${FUSION_WINDOW} ORDER BY rk)
      UNION ALL
      (SELECT 'vc', package_id, resource_id, 1 - dist FROM vc WHERE dist <= ${1 - floor} ORDER BY dist, package_id)`
}

async function facets(
  db: PgSearchDeps['db'],
  where: SQL,
  query: SearchQuery
): Promise<SearchFacets> {
  const { rows } = await inSearchTx(db, (tx) =>
    tx.execute<{ facet: keyof SearchFacets; name: string; count: number }>(
      facetStatement(where, query)
    )
  )
  const result: SearchFacets = structuredClone(EMPTY_FACETS)
  for (const r of rows) result[r.facet].push({ name: r.name, count: r.count })
  return result
}

/**
 * The page's datasets' resources that match: by their metadata, or by their
 * best section. Ordered by what each adds to its dataset's score.
 */
async function matchedResources(
  db: PgSearchDeps['db'],
  q: PgQuery,
  packageIds: string[],
  minWords: number | undefined
): Promise<Map<string, MatchedResource[]>> {
  if (packageIds.length === 0) return new Map()
  const { rows } = await db.execute<{
    package_id: string
    id: string
    meta: number
    content: number
  }>(sql`
    SELECT r.package_id, r.id, ${resourceScore(q, minWords)} AS meta,
      coalesce((SELECT max(${unitScore(q)}) FROM content_unit cu
        WHERE cu.resource_id = r.id AND cu.terms && ${ints(q.content.ids)}), 0) AS content
    FROM resource r
    WHERE r.package_id = ANY(${sql.param(packageIds)}::uuid[]) AND r.state = 'active'`)
  const hit = rows
    .filter((r) => r.meta > 0 || r.content > 0)
    .sort((a, b) => worth(b) - worth(a) || (a.id < b.id ? -1 : 1))
  const cards = await fetchNamedResources(
    db,
    hit.map((r) => r.id)
  )
  const byPackage = new Map<string, MatchedResource[]>()
  for (const r of hit) {
    const card = cards.get(r.id)
    if (!card) continue
    const list = byPackage.get(r.package_id) ?? []
    // Matched both ways, a resource is a content match, as OpenSearch's
    list.push({ ...card, matchSource: r.content > 0 ? 'content' : 'metadata' })
    byPackage.set(r.package_id, list)
  }
  return byPackage
}

const worth = (r: { meta: number; content: number }) =>
  Math.max(RESOURCE_LEG_WEIGHT * r.meta, CONTENT_LEG_WEIGHT * r.content)

/** The words each of the page's datasets lacks, where fewer than all were required */
async function missingWords(
  db: PgSearchDeps['db'],
  q: PgQuery,
  packageIds: string[]
): Promise<Map<string, string[]>> {
  if (packageIds.length === 0) return new Map()
  const { rows } = await db.execute<{ package_id: string; tag: boolean; held: boolean[] }>(sql`
    SELECT p.package_id, ${tagClause(q)} AS tag, ARRAY[${sql.join(
      q.words.map((w) => holds(w.ids)),
      sql`, `
    )}]::bool[] AS held
    FROM package_search p WHERE p.package_id = ANY(${sql.param(packageIds)}::uuid[])`)
  // Matched as a tag, a dataset holds every word (spec §7.1)
  return new Map(
    rows.map((r) => [
      r.package_id,
      r.tag ? [] : q.words.filter((_, i) => !r.held[i]).map((w) => w.word),
    ])
  )
}

/** A section's address, with what it was read from: its source and the version of the content */
export interface ScoredUnit extends UnitAddress {
  source: number
  version: number
}

/**
 * The best `perResource` sections of each resource, scored as the first stage
 * scores them (spec §7.3, §7.4), of `sources`: the documents' alone by
 * default, as today's passages leave tables and text formats out.
 */
export async function bestUnits(
  db: PgSearchDeps['db'],
  q: PgQuery | null,
  resourceIds: string[],
  perResource: number,
  sources: number[] = [CONTENT_UNIT_SOURCES.document]
): Promise<Map<string, ScoredUnit[]>> {
  if (!q || resourceIds.length === 0 || q.content.ids.length === 0) return new Map()
  const { rows } = await db.execute<{
    resource_id: string
    source: number
    version: number
    line_from: number
    char_from: number
    line_to: number
    char_to: number
    score: number
  }>(sql`
    SELECT resource_id, source, version, line_from, char_from, line_to, char_to, score FROM (
      SELECT cu.resource_id, cu.source, cu.version, cu.line_from, cu.char_from, cu.line_to, cu.char_to, s.score,
        row_number() OVER (PARTITION BY cu.resource_id ORDER BY s.score DESC, cu.seq) AS rn
      FROM content_unit cu CROSS JOIN LATERAL (SELECT ${unitScore(q)} AS score) s
      WHERE cu.resource_id = ANY(${sql.param(resourceIds)}::uuid[])
        AND cu.source = ANY(${ints(sources)}) AND cu.terms && ${ints(q.content.ids)}) x
    WHERE rn <= ${perResource}`)
  const byResource = new Map<string, ScoredUnit[]>()
  for (const r of rows) {
    const units = byResource.get(r.resource_id) ?? []
    units.push({
      source: r.source,
      version: r.version,
      lineFrom: r.line_from,
      charFrom: r.char_from,
      lineTo: r.line_to,
      charTo: r.char_to,
      score: r.score,
    })
    byResource.set(r.resource_id, units)
  }
  return byResource
}
