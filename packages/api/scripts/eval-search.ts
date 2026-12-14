/**
 * Golden-set search quality evaluation (ADR-034, spec §9).
 *
 * Runs every golden query against a live KUKAN instance twice — keyword-only
 * (semantic=false) and hybrid — and reports Recall@10 / nDCG@10 per query and
 * per query type. Exits non-zero when hybrid degrades an `exact` query below
 * the keyword-only baseline (the ADR-034 shipping condition).
 *
 * Usage (from the repo root):
 *   pnpm eval:search [--base http://localhost:3000] [--file <golden-queries.yaml>]
 *   KUKAN_TOKEN=kukan_xxx pnpm eval:search --engine opensearch,postgres
 *   (pnpm forwards flags as-is — do NOT add `--`, parseArgs would reject it)
 *
 * `--engine` runs the set on each engine named and sets them side by side
 * (ADR-061 stage 1, docs/specs/jp/phase-search-postgresql.md §8.2): the
 * overall and per type, the difference in points, and how long each took by
 * the route PostgreSQL chose. `engine=` is a sysadmin's, so it needs
 * KUKAN_TOKEN.
 *
 * The golden set lives next to this script — copy golden-queries.example.yaml
 * to golden-queries.yaml (gitignored; deployment-specific) and fill it in.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { load } from 'js-yaml'
import {
  MODES,
  difference,
  engineOptions,
  getJson,
  mean,
  pct,
  printTimings,
  requireVectorLeg,
  runEngines,
  type Engine,
  type Timed,
} from './eval-utils.js'

const K = 10
// Default golden-set location, independent of the working directory
const DEFAULT_FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'golden-queries.yaml')
const QUERY_TYPES = ['synonym', 'natural', 'exact', 'word', 'value'] as const

interface GoldenQuery {
  query: string
  type: (typeof QUERY_TYPES)[number]
  relevant: string[]
  /**
   * The resources inside those datasets that answer the query, by name.
   *
   * Optional, and scored separately. A dataset of a hundred tables is found by
   * ranking the dataset, but it is *read* by opening one table — and only the
   * per-resource metrics below say whether the search pointed at the right one.
   */
  relevantResources?: string[]
}

interface Metrics {
  recall: number
  ndcg: number
}

/** How soon the reader is shown a resource that answers the query */
interface ResourceMetrics {
  /** Of the relevant resources, how many appear at all */
  recall: number
  /** 1 / rank of the first relevant one across every resource surfaced */
  mrr: number
}

function evaluate(topNames: string[], relevant: string[]): Metrics {
  const relevantSet = new Set(relevant)
  const hits = topNames.filter((name) => relevantSet.has(name)).length
  const recall = relevant.length === 0 ? 0 : hits / Math.min(relevant.length, K)

  let dcg = 0
  topNames.forEach((name, index) => {
    if (relevantSet.has(name)) dcg += 1 / Math.log2(index + 2)
  })
  let idcg = 0
  for (let i = 0; i < Math.min(relevant.length, K); i++) idcg += 1 / Math.log2(i + 2)
  const ndcg = idcg === 0 ? 0 : dcg / idcg

  return { recall, ndcg }
}

interface SearchAnswer extends Timed {
  names: string[]
  /**
   * Every resource the results named, in the order a reader meets them:
   * package by package, and within each, as the search surfaced them.
   */
  resourceNames: string[]
  /** What the search did, as it reports it — 'applied' | 'off' | 'degraded' */
  semantic?: string
}

/**
 * Score the resources against the ones the query is about.
 *
 * Only the names are compared. A resource id is a UUID that differs per
 * deployment, and the golden set is written by hand against a catalogue
 * someone can read.
 */
function evaluateResources(surfaced: string[], relevant: string[]): ResourceMetrics {
  // Trimmed on both sides: a harvested resource name can end in a newline the
  // catalogue never shows, and a golden entry typed by hand will not carry it
  const relevantSet = new Set(relevant.map((name) => name.trim()))
  const names = surfaced.map((name) => name.trim())
  const hits = new Set(names.filter((name) => relevantSet.has(name)))
  const first = names.findIndex((name) => relevantSet.has(name))
  return {
    recall: relevant.length === 0 ? 0 : hits.size / relevant.length,
    mrr: first < 0 ? 0 : 1 / (first + 1),
  }
}

async function searchTopNames(
  base: string,
  query: string,
  semantic: boolean,
  engine?: Engine,
  headers?: HeadersInit
): Promise<SearchAnswer> {
  const params = new URLSearchParams({ q: query, limit: String(K) })
  if (!semantic) params.set('semantic', 'false')
  if (engine) params.set('engine', engine)
  const url = `${base}/api/v1/packages?${params}`

  const body = await getJson<
    Timed & {
      items: Array<{ name: string; matchedResources?: Array<{ name: string }> }>
      semantic?: string
    }
  >(url, `search "${query}"${engine ? ` on ${engine}` : ''}`, headers)
  return {
    names: body.items.map((item) => item.name),
    resourceNames: body.items.flatMap((item) =>
      (item.matchedResources ?? []).map((resource) => resource.name)
    ),
    semantic: body.semantic,
    tookMs: body.tookMs,
    route: body.route,
  }
}

type Row = {
  q: GoldenQuery
  keyword: Metrics
  hybrid: Metrics
  keywordRes?: ResourceMetrics
  hybridRes?: ResourceMetrics
  state?: string
  timed: { keyword: Timed; hybrid: Timed }
}

async function evaluateAll(
  base: string,
  queries: GoldenQuery[],
  engine?: Engine,
  headers?: HeadersInit
): Promise<Row[]> {
  const rows: Row[] = []
  for (const q of queries) {
    const search = (semantic: boolean) => searchTopNames(base, q.query, semantic, engine, headers)
    // One after the other on an engine: timed side by side, each would slow the other
    const [keywordNames, hybridNames] = engine
      ? [await search(false), await search(true)]
      : await Promise.all([search(false), search(true)])
    rows.push({
      q,
      keyword: evaluate(keywordNames.names, q.relevant),
      hybrid: evaluate(hybridNames.names, q.relevant),
      ...(q.relevantResources?.length && {
        keywordRes: evaluateResources(keywordNames.resourceNames, q.relevantResources),
        hybridRes: evaluateResources(hybridNames.resourceNames, q.relevantResources),
      }),
      // What the search reports it did: comparing the two legs' results
      // cannot say, a vector leg that cleared nothing returning what one that
      // never ran does
      state: hybridNames.semantic,
      timed: { keyword: keywordNames, hybrid: hybridNames },
    })
  }
  return rows
}

function report(rows: Row[], heading: string) {
  console.log(`\n${heading} (${rows.length} queries, k=${K})\n`)
  console.log('type     R@10 kw→hy   nDCG kw→hy   query')
  for (const { q, keyword, hybrid } of rows) {
    const mark = q.type === 'exact' && hybrid.ndcg < keyword.ndcg ? '  ⚠ exact regression' : ''
    console.log(
      `${q.type.padEnd(8)} ${pct(keyword.recall)}→${pct(hybrid.recall)}   ${pct(keyword.ndcg)}→${pct(hybrid.ndcg)}   ${q.query}${mark}`
    )
  }

  console.log('\nmeans by type (keyword → hybrid):')
  for (const type of QUERY_TYPES) {
    const subset = rows.filter((row) => row.q.type === type)
    if (subset.length === 0) continue
    const kw = {
      r: mean(subset.map((s) => s.keyword.recall)),
      n: mean(subset.map((s) => s.keyword.ndcg)),
    }
    const hy = {
      r: mean(subset.map((s) => s.hybrid.recall)),
      n: mean(subset.map((s) => s.hybrid.ndcg)),
    }
    console.log(
      `  ${type.padEnd(8)} R@10 ${pct(kw.r)}→${pct(hy.r)}   nDCG ${pct(kw.n)}→${pct(hy.n)}   (${subset.length} queries)`
    )
  }
  const overallKw = mean(rows.map((row) => row.keyword.ndcg))
  const overallHy = mean(rows.map((row) => row.hybrid.ndcg))
  console.log(`  ${'overall'.padEnd(8)} nDCG ${pct(overallKw)}→${pct(overallHy)}`)

  // **Ranking the dataset is not the whole job.** A dataset of a hundred tables
  // is opened at one of them, and only this block says whether the search named
  // it. Scored on the queries that declare `relevantResources`; the rest are
  // silent here rather than counted as zero.
  const withResources = rows.filter((row) => row.hybridRes)
  if (withResources.length > 0) {
    console.log(`\nresources surfaced (keyword → hybrid), ${withResources.length} queries:`)
    for (const type of QUERY_TYPES) {
      const subset = withResources.filter((row) => row.q.type === type)
      if (subset.length === 0) continue
      const m = (pick: (row: Row) => ResourceMetrics | undefined, key: keyof ResourceMetrics) =>
        mean(subset.map((row) => pick(row)![key]))
      console.log(
        `  ${type.padEnd(8)} recall ${pct(m((r) => r.keywordRes, 'recall'))}→${pct(m((r) => r.hybridRes, 'recall'))}` +
          `   MRR ${m((r) => r.keywordRes, 'mrr').toFixed(2)}→${m((r) => r.hybridRes, 'mrr').toFixed(2)}` +
          `   (${subset.length} queries)`
      )
    }
    const miss = withResources.filter((row) => row.hybridRes!.mrr === 0)
    if (miss.length > 0) {
      console.log(
        `  no relevant resource surfaced at all: ${miss.map((r) => r.q.query).join(', ')}`
      )
    }
  }
}

/**
 * The engines side by side, each against the first named: overall and per
 * type, without AI (keyword) and with (hybrid), and how long each took
 * (ADR-061 stage 1: within 3 points of today's OpenSearch, both ways).
 */
function compare(runs: { engine?: Engine; rows: Row[] }[]) {
  const [first, ...rest] = runs
  console.log(`\nengines compared (nDCG@10 / R@10; the difference is against ${first.engine}):`)
  for (const mode of MODES) {
    console.log(`  ${mode}:`)
    for (const type of [...QUERY_TYPES, 'overall'] as const) {
      const of = (rows: Row[]) =>
        type === 'overall' ? rows : rows.filter((r) => r.q.type === type)
      if (of(first.rows).length === 0) continue
      const m = (rows: Row[], key: keyof Metrics) => mean(of(rows).map((r) => r[mode][key]))
      const cells = runs.map(
        ({ engine, rows }) => `${engine} ${pct(m(rows, 'ndcg'))} / ${pct(m(rows, 'recall'))}`
      )
      const diffs = rest.map(
        ({ rows }) =>
          `${difference(m(first.rows, 'ndcg'), m(rows, 'ndcg'))} / ${difference(m(first.rows, 'recall'), m(rows, 'recall'))}`
      )
      console.log(`    ${type.padEnd(8)} ${cells.join('   ')}   Δ ${diffs.join('  ')}`)
    }
  }
  printTimings(runs, (row, mode) => row.timed[mode])
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string', default: 'http://localhost:3000' },
      file: { type: 'string', default: DEFAULT_FILE },
      engine: { type: 'string' },
    },
  })
  const base = values.base!
  const golden = load(readFileSync(values.file!, 'utf8')) as { queries: GoldenQuery[] }
  const options = engineOptions(values.engine)

  const runs = await runEngines(options, (engine, headers) =>
    evaluateAll(base, golden.queries, engine, headers)
  )
  requireVectorLeg(runs, (row) => row.state, base)

  for (const { engine, rows } of runs)
    report(rows, `Golden-set evaluation — ${base}${engine ? ` on ${engine}` : ''}`)
  if (options) compare(runs)

  // Shipping condition (ADR-034 決定8): hybrid must not degrade exact-match queries
  const regressions = runs.flatMap(({ engine, rows }) =>
    rows
      .filter((row) => row.q.type === 'exact' && row.hybrid.ndcg < row.keyword.ndcg)
      .map(() => engine)
  )
  if (regressions.length > 0) {
    console.error(
      `\n✗ ${regressions.length} exact-match ${regressions.length === 1 ? 'query' : 'queries'} degraded by hybrid search` +
        (options ? ` (${[...new Set(regressions)].join(', ')})` : '')
    )
    process.exit(1)
  }
  console.log('\n✓ no exact-match regression')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
