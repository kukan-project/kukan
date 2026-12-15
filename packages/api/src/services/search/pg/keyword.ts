/**
 * The keyword side of PostgreSQL's dataset search, as SQL to be put together
 * (ADR-061 §決定 2–4; docs/specs/jp/phase-search-postgresql.md §7.1). The
 * fusion's statement takes these CTEs in (search.ts).
 *
 * Every statement over `package_search` runs with seq scans off (`inSearchTx`):
 * the planner does not count the detoasting of `term_set`, and on a common
 * term picks a seq scan a hundred times slower than the GIN bitmap. And with
 * JIT off: a disabled seq scan still costs 10^10, past any `jit_above_cost`,
 * and compiling took 0.8 s of a 0.9 s fused search (bench-pg-search.ts).
 */

import { sql, type SQL } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import {
  CONTENT_LEG_WEIGHT,
  RESOURCE_LEG_WEIGHT,
  extrasPair,
  type SearchFilters,
  type SearchQuery,
} from '@kukan/search-adapter'
import { BM25_B, BM25_K1, expandMeanings } from '@kukan/shared'
import type { FieldWeight, PgQuery } from './query-terms'

/**
 * The sections a search scores every one of, at most, by estimate (matched
 * datasets × sections per dataset); above it, candidates from layer 3
 * (ADR-061 §決定 3: 50,000 sections took 16 seconds at 2 ACU)
 */
export const FULL_SCORE_MAX_UNITS = 30_000
/**
 * The sections holding every text term that are added to the candidates, at
 * most, by estimate (n × Π df/n). Above it, the order is approximate (§決定 2)
 */
export const ALL_TERMS_UNITS_MAX = 50_000
/**
 * The datasets whose sections are all scored on the candidates route, the
 * top by metadata and resource score: on one common term, tens of datasets
 * tie on metadata and their order falls to sections layer 3 seldom holds
 * (ADR-061 §決定 2)
 */
export const FULLY_SCORED_TOP_DATASETS = 100

/** How the sections were scored: every one of the matched datasets', or candidates from layer 3 */
export type PgRoute = 'full' | 'candidates'

/** Run statements over `package_search` with seq scans and JIT off */
export function inSearchTx<T>(
  db: Database,
  run: (tx: Pick<Database, 'execute'>) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    // One round trip: set_config(…, true) is SET LOCAL
    await tx.execute(
      sql`SELECT set_config('enable_seqscan', 'off', true), set_config('jit', 'off', true)`
    )
    return run(tx)
  })
}

// Constants as literals: as parameters, PostgreSQL may take 0.75 for an int
const K1 = sql.raw(String(BM25_K1))
const B = sql.raw(String(BM25_B))
const num = (x: number) => sql.raw(String(x))

export const ints = (xs: number[]) => sql`${sql.param(xs)}::int[]`
const floats = (xs: number[]) => sql`${sql.param(xs)}::float8[]`
const texts = (xs: string[]) => sql`${sql.param(xs)}::text[]`

/** The filters on layer 1 (alias `p`), as today's `buildFilterClauses` */
export function filterClauses(filters: SearchFilters | undefined): SQL[] {
  const f = filters ?? {}
  const clauses: SQL[] = [sql`p.state = ${f.state ?? 'active'}`]
  if (f.name) clauses.push(sql`starts_with(p.name, ${f.name})`)
  if (f.organizations?.length) clauses.push(sql`p.organization = ANY(${texts(f.organizations)})`)
  if (f.tags?.length) clauses.push(sql`p.tags @> ${texts(f.tags)}`)
  // Upper-cased on both sides, as `format_upper`
  if (f.formats?.length)
    clauses.push(sql`p.formats @> ${texts(f.formats.map((x) => x.toUpperCase()))}`)
  if (f.licenses?.length) clauses.push(sql`p.license_id = ANY(${texts(f.licenses)})`)
  if (f.areas?.length) clauses.push(sql`p.area_roots && ${texts(f.areas)}`)
  if (f.areaPlaces?.length) clauses.push(sql`p.area_places && ${texts(f.areaPlaces)}`)
  const meanings = expandMeanings(f.meanings)
  if (meanings) clauses.push(sql`p.vocab_meanings && ${texts(meanings)}`)
  if (f.extras?.length)
    clauses.push(
      sql`p.extras_pairs @> ${texts(f.extras.map(({ key, value }) => extrasPair(key, value)))}`
    )
  if (f.resourceExtras?.length)
    clauses.push(
      sql`p.resource_extras_pairs @> ${texts(f.resourceExtras.map(({ key, value }) => extrasPair(key, value)))}`
    )
  if (f.groups?.length) clauses.push(sql`p.groups @> ${texts(f.groups)}`)
  if (f.updatedFrom) clauses.push(sql`p.updated >= ${f.updatedFrom.toISOString()}`)
  if (f.updatedTo) clauses.push(sql`p.updated <= ${f.updatedTo.toISOString()}`)
  if (f.excludePrivate) {
    clauses.push(
      f.allowPrivateOrgIds?.length
        ? sql`(NOT p.private OR p.owner_org_id = ANY(${sql.param(f.allowPrivateOrgIds)}::uuid[]))`
        : sql`NOT p.private`
    )
  }
  if (f.ownerOrgIds?.length)
    clauses.push(sql`p.owner_org_id = ANY(${sql.param(f.ownerOrgIds)}::uuid[])`)
  if (f.isPrivate !== undefined) clauses.push(sql`p.private = ${f.isPrivate}`)
  if (f.creatorUserId) clauses.push(sql`p.creator_user_id = ${f.creatorUserId}`)
  return clauses
}

/**
 * Which datasets q matches on layer 1: every metadata term somewhere in the
 * dataset (`term_set`), or q whole as one of its tags (spec §7.1). With
 * `minWords`, that many of q's words, a word held where all of its terms are;
 * a word the analysis drops whole counts as held.
 */
export function termClause(q: PgQuery, minWords?: number): SQL {
  if (minWords === undefined) return sql`(${holds(q.metaIds)} OR ${tagClause(q)})`
  // Words held everywhere are counted, not tested: in the OR, they would turn the GIN scan into a full one
  const held = q.words.filter((w) => w.ids?.length === 0).length
  const each = q.words.filter((w) => w.ids?.length !== 0).map((w) => holds(w.ids))
  if (minWords <= held || each.length === 0) return sql`true`
  return sql`(${tagClause(q)} OR ((${sql.join(each, sql` OR `)})
    AND (${sql.join(
      each.map((h) => sql`(${h})::int`),
      sql` + `
    )}) >= ${minWords - held}))`
}

/** What a search admits on layer 1 (alias `p`): its filters, and q's terms where q is given */
export function datasetWhere(
  filters: SearchFilters | undefined,
  q: PgQuery | null,
  minWords?: number
): SQL {
  const clauses = filterClauses(filters)
  return sql.join(q ? [...clauses, termClause(q, minWords)] : clauses, sql` AND `)
}

/** Whether a dataset (alias `p`) holds every one of `ids`: none for null, all for none */
export function holds(ids: number[] | null): SQL {
  return ids === null ? sql`false` : ids.length === 0 ? sql`true` : sql`p.term_set @> ${ints(ids)}`
}

/** Whether a dataset (alias `p`) has q whole as a tag */
export function tagClause(q: PgQuery): SQL {
  return sql`p.tags @> ${texts([q.tag.lexeme])}`
}

/** `tfPart` in JavaScript, for a reader that sets the scores out term by term */
export function bm25TfPart(tf: number, dl: number, avgdl: number): number {
  return tf / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / avgdl))
}

/** Lucene's BM25 tf part, without the (k1 + 1): constants as literals, the rest as given */
function tfPart(tf: SQL, dl: SQL, avgdl: SQL): SQL {
  return sql`${tf} / (${tf} + ${K1} * (1 - ${B} + ${B} * ${dl} / ${avgdl}))`
}

/**
 * The fields of `terms`/`tfs`/`dl` that score `weights`: each term at its
 * best field, summed. Only where every term is in one of them, as the
 * `cross_fields` match with `operator: and` of today's leg. With the words
 * relaxed (`minWords`, given its `wordSlots`), only the terms of the words
 * held whole, as today's leg then matches each word on its own, its terms
 * still all required.
 */
function fieldedScore(
  prefix: string,
  weights: FieldWeight[],
  relaxed?: { minWords: number | undefined; wordSlots: number[][] }
): SQL {
  if (weights.length === 0) return sql`0::float8`
  const col = (name: string) => sql.raw(`${prefix}${name}`)
  const perSlot = sql`SELECT w.slot,
        max(w.weight * ${tfPart(sql`x.tf`, sql`${col('dl')}[w.field + 1]`, sql`w.avgdl`)}) AS best
      FROM unnest(${ints(weights.map((w) => w.key))}, ${ints(weights.map((w) => w.field))},
        ${ints(weights.map((w) => w.slot))}, ${floats(weights.map((w) => w.weight))},
        ${floats(weights.map((w) => w.avgdl))}) w(key, field, slot, weight, avgdl)
      CROSS JOIN LATERAL (SELECT ${col('tfs')}[array_position(${col('terms')}, w.key)]::float8 AS tf) x
      WHERE x.tf IS NOT NULL GROUP BY w.slot`
  if (relaxed?.minWords !== undefined) {
    const pairs = relaxed.wordSlots.flatMap((slots, word) => slots.map((slot) => [word, slot]))
    if (pairs.length === 0) return sql`0::float8`
    const words = ints(pairs.map(([word]) => word))
    const slots = ints(pairs.map(([, slot]) => slot))
    return sql`coalesce((SELECT sum(s.best) FROM (
        SELECT h.slot, h.best, array_agg(h.slot) OVER () AS held FROM (${perSlot}) h) s
      WHERE EXISTS (SELECT FROM unnest(${words}, ${slots}) g(word, slot) WHERE g.slot = s.slot
        AND NOT EXISTS (SELECT FROM unnest(${words}, ${slots}) o(word, slot)
          WHERE o.word = g.word AND o.slot <> ALL(s.held)))), 0)`
  }
  const terms = new Set(weights.map((w) => w.slot)).size
  return sql`coalesce((SELECT CASE WHEN count(*) = ${num(terms)} THEN sum(s.best) END FROM (
      ${perSlot}) s), 0)`
}

/** A dataset's metadata score (alias `p`): its fields, or q whole as a tag, whichever is more */
export function metaScore(q: PgQuery, minWords?: number): SQL {
  const fields = fieldedScore('p.meta_', q.dataset, { minWords, wordSlots: q.wordSlots })
  return sql`greatest(${fields}, CASE WHEN ${tagClause(q)} THEN ${num(q.tag.score)} ELSE 0 END)`
}

/** A resource's metadata score (alias `r`) */
export function resourceScore(q: PgQuery, minWords?: number): SQL {
  return fieldedScore('r.search_', q.resource, { minWords, wordSlots: q.wordSlots })
}

/** A section's score (alias `cu`): the text terms it holds, summed */
export function unitScore(q: PgQuery): SQL {
  const { ids, weights, avgdl } = q.content
  return sql`coalesce((SELECT sum(w.weight * ${tfPart(sql`x.tf`, sql`cu.dl`, num(avgdl))})
    FROM unnest(${ints(ids)}, ${floats(weights)}) w(term, weight)
    CROSS JOIN LATERAL (SELECT cu.tfs[array_position(cu.terms, w.term)]::float8 AS tf) x
    WHERE x.tf IS NOT NULL), 0)`
}

/** The route the sections take, by the sections the matched datasets hold by estimate (ADR-061 §決定 3) */
export function chooseRoute(matched: number, unitsPerDataset: number): PgRoute {
  return matched * unitsPerDataset <= FULL_SCORE_MAX_UNITS ? 'full' : 'candidates'
}

/**
 * The scored sections of the matched datasets (`m`), as CTEs ending in
 * `units(package_id, resource_id, score)`.
 *
 * `candidates`: for each term with rows in layer 3, those; for one without,
 * every section holding it (it is rare, or newly common). And the sections
 * holding every term, unless there are too many by estimate. Each candidate
 * is read by its key: `OFFSET 0` keeps the planner from flattening the
 * lookup into a join it may drive from the matched datasets' side (§決定 3).
 * The candidates are scored once, then kept to the matched datasets: joined
 * per candidate, the planner, underestimating `m`, read all of it for each
 * one (16.8 s on 30,000 matches and 7,000 candidates).
 */
export function unitCtes(q: PgQuery, route: PgRoute): SQL {
  const { ids, dfs, units } = q.content
  if (ids.length === 0)
    return sql`units AS (SELECT NULL::uuid AS package_id, NULL::uuid AS resource_id, 0::float8 AS score WHERE false)`
  if (route === 'full')
    return sql`units AS (
      SELECT cu.package_id, cu.resource_id, ${unitScore(q)} AS score
      FROM content_unit cu JOIN m ON m.package_id = cu.package_id
      WHERE cu.terms && ${ints(ids)})`
  const allTermsEstimate = dfs.reduce((est, df) => (est * df) / units, units)
  const allTerms =
    q.contentComplete && allTermsEstimate <= ALL_TERMS_UNITS_MAX
      ? sql`UNION SELECT u.id FROM content_unit u WHERE u.terms @> ${ints(ids)}`
      : sql``
  // DISTINCT: a section in several terms' rows is scored once
  return sql`cand AS (
      SELECT DISTINCT x.unit_id FROM unnest(${ints(ids)}) t(term),
      LATERAL ((SELECT s.unit_id FROM unit_term_top s WHERE s.term_id = t.term)
               UNION ALL
               (SELECT u.id FROM content_unit u
                WHERE NOT EXISTS (SELECT FROM unit_term_top s WHERE s.term_id = t.term)
                  AND u.terms @> ARRAY[t.term])) x
      ${allTerms}),
    scored AS MATERIALIZED (
      SELECT cu.package_id, cu.resource_id, ${unitScore(q)} AS score
      FROM cand, LATERAL (SELECT * FROM content_unit u WHERE u.id = cand.unit_id OFFSET 0) cu),
    units AS (SELECT s.* FROM scored s WHERE s.package_id IN (SELECT package_id FROM m))`
}

/** The order of a listing or an explicitly sorted search, ending on the id (`SearchQuery.sortBy`) */
function sortOrder(query: SearchQuery, alias: string): SQL {
  const dir = sql.raw(query.sortOrder === 'asc' ? 'ASC' : 'DESC')
  const col = (name: string) => sql.raw(`${alias}.${name}`)
  switch (query.sortBy) {
    case 'id':
      return sql`${col('package_id')} ${dir}`
    case 'name':
    case 'created':
    case 'updated':
      return sql`${col(query.sortBy)} ${dir} NULLS LAST, ${col('package_id')} ${dir}`
    default:
      return sql`${col('updated')} DESC NULLS LAST, ${col('package_id')} DESC`
  }
}

/**
 * `best_unit(package_id, score)`: each dataset's best scored section. On the
 * candidates route, the sections of the top `fullyScored` datasets by the
 * rest of the score are all scored too, each read by `package_id` behind
 * `OFFSET 0` (without it the planner read the whole GIN: 6.7 s on the
 * synthetic data)
 */
function bestUnitCte(q: PgQuery, route: PgRoute, fullyScored: number): SQL {
  const { ids } = q.content
  if (route === 'full' || ids.length === 0 || fullyScored <= 0)
    return sql`best_unit AS (SELECT package_id, max(score) AS score FROM units GROUP BY package_id)`
  return sql`fully_scored AS (
      SELECT m.package_id FROM m LEFT JOIN res ON res.package_id = m.package_id
      ORDER BY m.meta + ${num(RESOURCE_LEG_WEIGHT)} * coalesce(res.score, 0) DESC,
        m.updated DESC NULLS LAST, m.package_id DESC
      LIMIT ${num(fullyScored)}),
    fully_scored_units AS (
      SELECT cu.package_id, ${unitScore(q)} AS score
      FROM fully_scored f,
        LATERAL (SELECT * FROM content_unit u WHERE u.package_id = f.package_id OFFSET 0) cu
      WHERE cu.terms && ${ints(ids)}),
    best_unit AS (
      SELECT package_id, max(score) AS score
      FROM (SELECT package_id, score FROM units
            UNION ALL SELECT package_id, score FROM fully_scored_units) x
      GROUP BY package_id)`
}

/**
 * The CTEs that rank the matched datasets, ending in `bm(package_id, score, rk)`.
 * Scored: the metadata, plus the best resource's metadata and the best
 * section, each weighed (spec §7.1). A listing (no q) or a sorted search is
 * ordered by its sort, unscored.
 */
export function rankedCtes(
  query: SearchQuery,
  where: SQL,
  q: PgQuery | null,
  route: PgRoute,
  minWords?: number,
  fullyScored = FULLY_SCORED_TOP_DATASETS
): SQL {
  if (!q || query.sortBy !== undefined) {
    return sql`m AS MATERIALIZED (
        SELECT p.package_id, p.name, p.created, p.updated FROM package_search p WHERE ${where}),
      bm AS (SELECT m.package_id, 0::float8 AS score, row_number() OVER (ORDER BY ${sortOrder(query, 'm')}) AS rk FROM m)`
  }
  return sql`m AS MATERIALIZED (
      SELECT p.package_id, p.updated, ${metaScore(q, minWords)} AS meta FROM package_search p WHERE ${where}),
    ${unitCtes(q, route)},
    res AS (
      SELECT r.package_id, max(${resourceScore(q, minWords)}) AS score
      FROM m JOIN resource r ON r.package_id = m.package_id
      WHERE r.state = 'active' AND r.search_terms && ${ints(q.resource.map((w) => w.key))}
      GROUP BY r.package_id),
    ${bestUnitCte(q, route, fullyScored)},
    bm AS (
      SELECT m.package_id, s.score,
        row_number() OVER (ORDER BY s.score DESC, m.updated DESC NULLS LAST, m.package_id DESC) AS rk
      FROM m
      LEFT JOIN res ON res.package_id = m.package_id
      LEFT JOIN best_unit bu ON bu.package_id = m.package_id
      CROSS JOIN LATERAL (SELECT m.meta + ${num(RESOURCE_LEG_WEIGHT)} * coalesce(res.score, 0)
        + ${num(CONTENT_LEG_WEIGHT)} * coalesce(bu.score, 0) AS score) s)`
}

/** The facet columns of the datasets `where` admits, counted as today's aggregations */
export function facetStatement(where: SQL, query: SearchQuery): SQL {
  const f = query.filters
  const places = f?.areas?.length
    ? sql`WHERE s.area_roots && ${texts(f.areas)}`
    : f?.areaPlaces?.length
      ? sql`WHERE s.area_places && ${texts(f.areaPlaces)}`
      : null
  const bucket = (facet: string, from: SQL, limit: number) =>
    sql`(SELECT ${facet} AS facet, v AS name, count(DISTINCT s.package_id)::int AS count
        FROM ${from} WHERE v IS NOT NULL AND v <> '' GROUP BY v ORDER BY 3 DESC, 2 LIMIT ${limit})`
  const facets = [
    bucket('organizations', sql`s, LATERAL (SELECT s.organization AS v) x`, 200),
    bucket('tags', sql`s, unnest(s.tags) v`, 200),
    bucket('formats', sql`s, unnest(s.formats) v`, 200),
    bucket('licenses', sql`s, LATERAL (SELECT s.license_id AS v) x`, 200),
    bucket('groups', sql`s, unnest(s.groups) v`, 200),
  ]
  if (query.vocabularyFacets) {
    facets.push(bucket('areas', sql`s, unnest(s.area_roots) v`, 100))
    facets.push(
      bucket(
        'meanings',
        sql`s, LATERAL (SELECT DISTINCT split_part(m, ':', 1) AS v FROM unnest(s.vocab_meanings) m) x`,
        50
      )
    )
    if (places)
      facets.push(
        bucket('areaPlaces', sql`(SELECT * FROM s ${places}) s, unnest(s.area_places) v`, 3000)
      )
  }
  return sql`WITH s AS MATERIALIZED (
      SELECT p.package_id, p.organization, p.license_id, p.groups, p.tags, p.formats,
        p.area_roots, p.area_places, p.vocab_meanings
      FROM package_search p WHERE ${where})
    ${sql.join(facets, sql` UNION ALL `)}`
}
