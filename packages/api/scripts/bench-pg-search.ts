/**
 * Latency and recall of keyword search on PostgreSQL over the synthetic data
 * (ADR-061 stage 1; docs/specs/jp/phase-search-postgresql.md §8.4, §9). Run
 * after seed-synthetic-search.ts, against the same database.
 *
 * Calls the search's own functions, as `engine=postgres` does, without the
 * HTTP around them. Queries are drawn by the df of their terms among the
 * sections, as the spike's (`spike/adr-061/bench-units.mjs`): C common
 * (5–40% of the sections), M mid (0.2–2%), R rare (0.002–0.02%), and `org`
 * narrowed to one organization. For each, the first run of its text and a
 * repeat (the first is not a cold cache: the common terms recur):
 *
 *   keyword   the dataset search with its count and facets, no vector leg
 *   hybrid    the same, fused with the vector leg (a random query vector)
 *   stage 2   the best sections of the first stage's candidate resources
 *             (the passages' second stage, without reading the artifact)
 *
 * and, where the search took candidates from layer 3, recall@k of its order
 * against every section scored (ADR-061: 0.9 or more). The first CM query's
 * plan is explained, to show each candidate read by its key. With --hnsw, an
 * HNSW index on the embeddings, cast to their dimension, is built first, and
 * the fused statement's plan shows whether it is used: as the statement is
 * now, it is not, taking each dataset's closest resource rather than the
 * closest of all, without the cast (ADR-061 stage 1 decides the shape).
 *
 * Usage (from the repo root):
 *   pnpm --filter @kukan/api bench-pg-search --database-url <url>
 *     [--per-type 10] [--types C,CC,CCC,CM,CR,R,Corg,CCorg] [--k 20] [--hnsw]
 *     [--exact-timeout 300000] [--seed 1]
 */
import { parseArgs } from 'node:util'
import { sql, type SQL } from 'drizzle-orm'
import type { MeteredAI } from '@kukan/ai-adapter'
import { closePool, createDb, type Database } from '@kukan/db'
import type { SearchAdapter, SearchQuery } from '@kukan/search-adapter'
import { CONTENT_UNIT_STATS_FIELD, createLogger } from '@kukan/shared'
import type { Analyze } from '@kukan/text-analysis'
import {
  datasetWhere,
  filterClauses,
  inSearchTx,
  rankedCtes,
  type PgRoute,
} from '../src/services/search/pg/keyword'
import { bestUnits, fusedWindowStatement, pgSearch } from '../src/services/search/pg/search'
import { mean, percentile } from './eval-utils'

const { values } = parseArgs({
  options: {
    'database-url': { type: 'string' },
    'per-type': { type: 'string', default: '10' },
    types: { type: 'string', default: 'C,CC,CCC,CM,CR,R,Corg,CCorg' },
    k: { type: 'string', default: '20' },
    hnsw: { type: 'boolean', default: false },
    'exact-timeout': { type: 'string', default: '300000' },
    seed: { type: 'string', default: '1' },
  },
})
const url = values['database-url']
if (!url) {
  console.error('--database-url is required: the database seed-synthetic-search.ts filled')
  process.exit(1)
}
const PER_TYPE = Number(values['per-type'])
const TYPES = values.types!.split(',')
const K = Number(values.k)
const EXACT_TIMEOUT_MS = Number(values['exact-timeout'])
/** Candidate resources the passages' second stage reads, as PASSAGE_CANDIDATE_RESOURCES */
const STAGE2_RESOURCES = 20
const STAGE2_PER_RESOURCE = 3

let seed = Number(values.seed)
function rand(): number {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]

/** The synthetic terms are their own lexemes: a query is its terms with spaces */
const analyze: Analyze = (text) => {
  const terms = text.split(/\s+/).filter(Boolean)
  return { terms, length: terms.length }
}

const ms = (x: number | null | undefined) =>
  x == null ? '-' : x >= 1000 ? `${(x / 1000).toFixed(1)}s` : `${Math.round(x)}ms`
const cell = (xs: number[]) =>
  xs.length ? `${ms(percentile(xs, 0.5))} / ${ms(percentile(xs, 0.95))}` : '-'

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; result: T }> {
  const started = performance.now()
  const result = await run()
  return { ms: performance.now() - started, result }
}

/** The top k datasets of a route's order, or null where it took longer than `timeoutMs` */
async function topK(db: Database, ranked: SQL, timeoutMs: number): Promise<string[] | null> {
  try {
    return await inSearchTx(db, async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${timeoutMs}`))
      const { rows } = await tx.execute<{ package_id: string }>(
        sql`WITH ${ranked} SELECT package_id FROM bm WHERE rk <= ${K} ORDER BY rk`
      )
      return rows.map((r) => r.package_id)
    })
  } catch (err) {
    if ((err as { cause?: { code?: string } }).cause?.code === '57014') return null
    throw err
  }
}

async function explain(db: Database, statement: SQL): Promise<string[]> {
  return inSearchTx(db, async (tx) => {
    const { rows } = await tx.execute<{ 'QUERY PLAN': string }>(
      sql`EXPLAIN (ANALYZE, BUFFERS) ${statement}`
    )
    return rows.map((r) => r['QUERY PLAN'])
  })
}

interface Result {
  type: string
  matches: number
  route: PgRoute | null
  keyword: [number, number]
  hybrid: [number, number]
  stage2?: [number, number]
  recall?: number
}

async function main() {
  const db = createDb(url!)
  const [stats] = (
    await db.execute<{ n: number }>(
      sql`SELECT n FROM search_field_stats WHERE field = ${CONTENT_UNIT_STATS_FIELD}`
    )
  ).rows
  if (!stats) throw new Error('No statistics: run seed-synthetic-search.ts first')
  const [{ model }] = (
    await db.execute<{ model: string }>(
      sql`SELECT embedding_model AS model FROM resource WHERE embedding_model IS NOT NULL LIMIT 1`
    )
  ).rows
  const dimensions = Number(model.split('@')[1])

  const band = async (lo: number, hi: number) =>
    (
      await db.execute<{ lexeme: string }>(sql`
        SELECT t.lexeme FROM search_term_df d JOIN search_term t ON t.id = d.term_id
        WHERE d.field = ${CONTENT_UNIT_STATS_FIELD} AND d.df >= ${Math.ceil(lo * stats.n)} AND d.df < ${Math.ceil(hi * stats.n)}`)
    ).rows.map((r) => r.lexeme)
  const bands: Record<string, string[]> = {
    C: await band(0.05, 0.4),
    M: await band(0.002, 0.02),
    R: await band(0.00002, 0.0002),
  }
  console.log(
    `sections ${stats.n.toLocaleString()}; terms: common ${bands.C.length}, mid ${bands.M.length}, rare ${bands.R.length}`
  )

  const randomVector = () => Array.from({ length: dimensions }, () => rand() - 0.5)
  const deps = {
    db,
    analyze,
    logger: createLogger({ name: 'bench', level: 'warn' }),
    ai: {
      getEmbeddingInfo: () => ({ model: model.split('@')[0], dimensions }),
      embed: async () => randomVector(),
    } as unknown as MeteredAI,
    // Every resource clears the floor: the vector leg at its widest
    dbSearch: { searchByVector: async () => [], vectorFloor: () => -1 } as unknown as SearchAdapter,
  }

  if (values.hnsw) {
    const started = performance.now()
    await db.execute(
      sql.raw(`CREATE INDEX IF NOT EXISTS bench_resource_embedding_hnsw ON resource
        USING hnsw ((embedding::vector(${dimensions})) vector_cosine_ops)
        WHERE embedding_model = '${model}'`)
    )
    console.log(`HNSW index: ${ms(performance.now() - started)}`)
  }

  const results: Result[] = []
  let explainedCm = false
  let explainedFused = false
  for (const type of TYPES) {
    const letters = type.replace('org', '').split('')
    const short = [...new Set(letters)].find(
      (b) => (bands[b]?.length ?? 0) < letters.filter((l) => l === b).length
    )
    if (short) {
      console.log(`${type}: skipped, too few ${short} terms in this data`)
      continue
    }
    for (let i = 0; i < PER_TYPE; i++) {
      const words: string[] = []
      while (words.length < letters.length) {
        const w = pick(bands[letters[words.length]])
        if (w && !words.includes(w)) words.push(w)
      }
      const q = words.join(' ')
      const query: SearchQuery = {
        q,
        offset: 0,
        limit: K,
        facets: true,
        ...(type.endsWith('org') && {
          filters: { organizations: [`org-${Math.floor(rand() * 200)}`] },
        }),
      }

      const run = async (semantic: boolean) => {
        const first = await timed(() => pgSearch(deps, { ...query, semantic }))
        const repeat = await timed(() => pgSearch(deps, { ...query, semantic }))
        // A failed fusion answers keyword-only: timed as hybrid, it would pass for one
        for (const { result } of [first, repeat])
          if (semantic && result.semantic !== 'applied')
            throw new Error(`"${q}": the vector leg was ${result.semantic}, not applied`)
        return { found: first.result, times: [first.ms, repeat.ms] as [number, number] }
      }
      // Whichever runs second finds the first's pages in the cache: each goes first half the time
      const hybridFirst = i % 2 === 1
      const early = await run(hybridFirst)
      const late = await run(!hybridFirst)
      const [keyword, hybrid] = hybridFirst ? [late, early] : [early, late]
      const found = keyword.found
      const r: Result = {
        type,
        matches: found.total,
        route: found.route,
        keyword: keyword.times,
        hybrid: hybrid.times,
      }

      const candidates = [
        ...new Set(found.items.flatMap((item) => (item.matchedResources ?? []).map((m) => m.id))),
      ].slice(0, STAGE2_RESOURCES)
      if (candidates.length) {
        const second = async () =>
          (await timed(() => bestUnits(db, found.query, candidates, STAGE2_PER_RESOURCE))).ms
        r.stage2 = [await second(), await second()]
      }

      const pq = found.query
      // The condition the search counted with, relaxed or not
      const where = pq && datasetWhere(query.filters, pq, found.minWords)
      if (pq && where && found.route === 'candidates') {
        const exact = await topK(
          db,
          rankedCtes(query, where, pq, 'full', found.minWords),
          EXACT_TIMEOUT_MS
        )
        const approx = await topK(
          db,
          rankedCtes(query, where, pq, 'candidates', found.minWords),
          EXACT_TIMEOUT_MS
        )
        if (exact && approx)
          r.recall = exact.length
            ? approx.filter((id) => exact.includes(id)).length / exact.length
            : 1
      }
      // Explained on the candidates whichever route the count chose: a small database chooses full
      if (pq && where && type === 'CM' && !explainedCm) {
        explainedCm = true
        const plan = await explain(
          db,
          sql`WITH ${rankedCtes(query, where, pq, 'candidates', found.minWords)}
            SELECT package_id FROM bm WHERE rk <= ${K} ORDER BY rk`
        )
        const byKey = plan.some((line) =>
          /Index Scan using content_unit_pkey on content_unit\b/.test(line)
        )
        console.log(
          `\nCM "${q}", candidates: each read by its key — ${byKey ? 'yes' : 'NO'}\n${plan.join('\n')}`
        )
      }

      if (values.hnsw && pq && where && !explainedFused) {
        explainedFused = true
        const plan = await explain(
          db,
          fusedWindowStatement(
            rankedCtes(query, where, pq, found.route ?? 'full', found.minWords),
            filterClauses(query.filters),
            randomVector(),
            model,
            -1
          )
        )
        const used = plan.some((line) => line.includes('bench_resource_embedding_hnsw'))
        console.log(
          `\nfused "${q}": the HNSW index is ${used ? 'used' : 'NOT used'}\n${plan.join('\n')}`
        )
      }

      results.push(r)
      process.stdout.write('.')
    }
    process.stdout.write(` ${type}\n`)
  }

  const rows = (subset: Result[], label: string) => {
    const col = (pick: (r: Result) => number | undefined) =>
      subset.map(pick).filter((x): x is number => x !== undefined)
    const recalls = col((r) => r.recall)
    return {
      '': label,
      queries: subset.length,
      'matches p50': percentile(
        subset.map((r) => r.matches),
        0.5
      ),
      routes: [...new Set(subset.map((r) => r.route ?? '-'))].join(','),
      keyword: cell(col((r) => r.keyword[0])),
      'keyword repeat': cell(col((r) => r.keyword[1])),
      hybrid: cell(col((r) => r.hybrid[0])),
      'hybrid repeat': cell(col((r) => r.hybrid[1])),
      'stage 2': cell(col((r) => r.stage2?.[0])),
      'stage 2 repeat': cell(col((r) => r.stage2?.[1])),
      [`recall@${K}`]: recalls.length ? mean(recalls).toFixed(2) : '-',
      // A query either route timed out on is left out, which favours the cheap ones
      'recall timed out': subset.filter((r) => r.route === 'candidates' && r.recall === undefined)
        .length,
    }
  }
  console.log('\nby query type (cells: p50 / p95):')
  console.table(
    TYPES.map((type) =>
      rows(
        results.filter((r) => r.type === type),
        type
      )
    )
  )
  console.log('by route:')
  console.table(
    (['full', 'candidates'] as const).map((route) =>
      rows(
        results.filter((r) => r.route === route),
        route
      )
    )
  )
  await closePool()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
