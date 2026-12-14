/**
 * Golden-set evaluation of passage search (ADR-061 §決定 4).
 *
 * Runs every golden query against a live KUKAN instance, keyword-only and
 * hybrid, and asks of the passages returned whether one is a right one: in the
 * resource named, on the pages given, holding the text given. Reports Hit@1,
 * Hit@5 and MRR@10 per query type, and for each query no right passage came
 * back for, why: the first stage did not find the resource; or it did, and
 * the right passage came back only further down (the second stage's ranking);
 * or not at all, its words not being the query's.
 *
 * Usage (from the repo root):
 *   pnpm eval:passages [--base http://localhost:3000] [--file <golden-passages.yaml>]
 *   KUKAN_TOKEN=kukan_xxx pnpm eval:passages --engine opensearch,postgres
 *   (pnpm forwards flags as-is — do NOT add `--`, parseArgs would reject it)
 *
 * `--engine` runs the set on each engine named and sets them side by side, as
 * eval:search does (docs/specs/jp/phase-search-postgresql.md §8.2).
 *
 * The golden set lives next to this script — copy golden-passages.example.yaml
 * to golden-passages.yaml (gitignored; deployment-specific) and fill it in.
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
/** The API's most passages: how far down the right one is looked for, on a miss */
const MAX_K = 20
/** What the passages' first stage reads, as PASSAGE_DATASETS and PASSAGE_CANDIDATE_RESOURCES */
const FIRST_STAGE_DATASETS = 10
const FIRST_STAGE_RESOURCES = 20
const DEFAULT_FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'golden-passages.yaml')
const QUERY_TYPES = ['exact', 'natural', 'synonym', 'word'] as const

interface RelevantPassage {
  /** The resource's name, as the catalogue shows it */
  resource: string
  /** The pages (slides, sheets) the passage is on, first and last; any page where absent */
  pages?: [number, number]
  /** Text the passage holds; compared with width and spaces evened out */
  contains?: string
}

interface GoldenPassageQuery {
  query: string
  type: (typeof QUERY_TYPES)[number]
  relevant: RelevantPassage[]
}

interface ReturnedPassage {
  resourceName: string | null
  text: string
  first: { page?: number; slide?: number; sheet?: number }
  last: { page?: number; slide?: number; sheet?: number }
}

interface Answer extends Timed {
  passages: ReturnedPassage[]
  via: string
  semantic: string
}

const unit = (loc: ReturnedPassage['first']) => loc.page ?? loc.slide ?? loc.sheet
const fold = (text: string) => text.normalize('NFKC').replace(/\s+/g, '')

function isRight(passage: ReturnedPassage, relevant: RelevantPassage): boolean {
  if ((passage.resourceName ?? '').trim() !== relevant.resource.trim()) return false
  if (relevant.pages) {
    const [from, to] = relevant.pages
    const first = unit(passage.first)
    const last = unit(passage.last) ?? first
    if (first === undefined || last === undefined || last < from || first > to) return false
  }
  return !relevant.contains || fold(passage.text).includes(fold(relevant.contains))
}

/** Where a search sends its requests: the engine, if named, and the token it needs */
interface Target {
  base: string
  engine?: Engine
  headers?: HeadersInit
}

async function searchPassages(
  t: Target,
  q: string,
  semantic: boolean,
  k = K,
  perResource = 3
): Promise<Answer> {
  const params = new URLSearchParams({
    q,
    k: String(k),
    per_resource: String(perResource),
    max_chars: '32000',
    semantic: String(semantic),
  })
  if (t.engine) params.set('engine', t.engine)
  return getJson<Answer>(`${t.base}/api/v1/passages?${params}`, `passages "${q}"`, t.headers)
}

/**
 * The resources the first stage read, as `runPassageSearch` takes them: the
 * datasets of a relaxed search, their matched resources in order, the first
 * FIRST_STAGE_RESOURCES of them
 */
async function firstStage(t: Target, q: string, semantic: boolean): Promise<Set<string>> {
  const params = new URLSearchParams({
    q,
    limit: String(FIRST_STAGE_DATASETS),
    match: 'relaxed',
  })
  if (!semantic) params.set('semantic', 'false')
  if (t.engine) params.set('engine', t.engine)
  const body = await getJson<{ items: { matchedResources?: { id: string; name?: string }[] }[] }>(
    `${t.base}/api/v1/packages?${params}`,
    `search "${q}"`,
    t.headers
  )
  const read = new Map(
    body.items.flatMap((item) => (item.matchedResources ?? []).map((r) => [r.id, r.name] as const))
  )
  return new Set(
    [...read.values()].slice(0, FIRST_STAGE_RESOURCES).map((name) => (name ?? '').trim())
  )
}

type Loss = 'first stage' | 'second-stage rank' | 'word mismatch'

interface Scored {
  /** 1-based rank of the first right passage; 0 where none came back */
  rank: number
  /** Whether the first stage found a resource named */
  found: boolean
  /** Where none came back: why */
  lost?: Loss
  top: string
}

async function score(
  t: Target,
  q: GoldenPassageQuery,
  semantic: boolean
): Promise<Scored & { answer: Answer }> {
  const right = (passages: ReturnedPassage[]) =>
    passages.findIndex((p) => q.relevant.some((r) => isRight(p, r)))
  // One after the other on an engine: timed side by side, each would slow the other
  const [answer, found] = t.engine
    ? [await searchPassages(t, q.query, semantic), await firstStage(t, q.query, semantic)]
    : await Promise.all([searchPassages(t, q.query, semantic), firstStage(t, q.query, semantic)])
  const inFirst = q.relevant.some((r) => found.has(r.resource.trim()))
  const index = right(answer.passages)
  const top = answer.passages[0]
  const topText = top ? `${top.resourceName} p${unit(top.first) ?? '-'}` : '(none)'
  if (index >= 0) return { rank: index + 1, found: inFirst, top: topText, answer }
  if (!inFirst) return { rank: 0, found: false, lost: 'first stage', top: topText, answer }
  // Found, and not in the top K: further down, or nowhere the words are. Asked
  // twice: with 20 a resource, one resource's sections can fill the list
  const further = async (perResource: number) =>
    right((await searchPassages(t, q.query, semantic, MAX_K, perResource)).passages) >= 0
  const lost = (await further(3)) || (await further(MAX_K)) ? 'second-stage rank' : 'word mismatch'
  return { rank: 0, found: true, lost, top: topText, answer }
}

const hitAt = (rank: number, n: number) => (rank > 0 && rank <= n ? 1 : 0)
const rr = (rank: number) => (rank > 0 ? 1 / rank : 0)

type Row = {
  q: GoldenPassageQuery
  keyword: Scored & { answer: Answer }
  hybrid: Scored & { answer: Answer }
}

async function evaluateAll(t: Target, queries: GoldenPassageQuery[]): Promise<Row[]> {
  const rows: Row[] = []
  for (const q of queries) {
    const [keyword, hybrid] = t.engine
      ? [await score(t, q, false), await score(t, q, true)]
      : await Promise.all([score(t, q, false), score(t, q, true)])
    rows.push({ q, keyword, hybrid })
  }
  return rows
}

function report(rows: Row[], heading: string) {
  const vias = [...new Set(rows.map((r) => r.hybrid.answer.via))].join(', ')
  const states = [...new Set(rows.map((r) => r.hybrid.answer.semantic))].join(', ')
  console.log(
    `\n${heading} (${rows.length} queries, k=${K}; passages cut by: ${vias}; vector leg: ${states})\n`
  )
  console.log('type     rank kw→hy   top passage (hybrid)                       query')
  for (const { q, keyword, hybrid } of rows) {
    const r = (s: Scored) => (s.rank > 0 ? String(s.rank) : '–').padStart(2)
    console.log(
      `${q.type.padEnd(8)} ${r(keyword)} → ${r(hybrid)}    ${(hybrid.top ?? '').slice(0, 40).padEnd(42)} ${q.query}`
    )
  }

  console.log('\nmeans by type (keyword → hybrid):')
  for (const type of [...QUERY_TYPES, 'overall'] as const) {
    const subset = type === 'overall' ? rows : rows.filter((row) => row.q.type === type)
    if (subset.length === 0) continue
    const m = (pick: (row: Row) => number) => pct(mean(subset.map(pick)))
    console.log(
      `  ${type.padEnd(8)} Hit@1 ${m((r) => hitAt(r.keyword.rank, 1))}→${m((r) => hitAt(r.hybrid.rank, 1))}` +
        `   Hit@5 ${m((r) => hitAt(r.keyword.rank, 5))}→${m((r) => hitAt(r.hybrid.rank, 5))}` +
        `   MRR ${mean(subset.map((r) => rr(r.keyword.rank))).toFixed(2)}→${mean(subset.map((r) => rr(r.hybrid.rank))).toFixed(2)}` +
        `   (${subset.length} queries)`
    )
  }
  // How often the first stage holds a right resource at all: what the second can do at best
  const found = (pick: (row: Row) => Scored) => pct(mean(rows.map((r) => (pick(r).found ? 1 : 0))))
  console.log(
    `  first stage found a right resource: ${found((r) => r.keyword)}→${found((r) => r.hybrid)}`
  )

  // Why each miss: the first stage is the dataset search's, the rest this
  // feature's own. A word mismatch — would the words have matched, rephrased —
  // is what decides passage embeddings (ADR-061 §決定 5).
  const misses = rows.filter((row) => row.hybrid.rank === 0)
  if (misses.length > 0) {
    console.log('\nmisses (hybrid):')
    for (const { q, hybrid } of misses) console.log(`  [${hybrid.lost}] ${q.query}`)
  }
}

/** The engines side by side, each against the first (ADR-061 stage 1: within 3 points) */
function compare(runs: { engine?: Engine; rows: Row[] }[]) {
  const [first, ...rest] = runs
  console.log(`\nengines compared (Hit@5 / MRR@10; the difference is against ${first.engine}):`)
  for (const mode of MODES) {
    console.log(`  ${mode}:`)
    for (const type of [...QUERY_TYPES, 'overall'] as const) {
      const of = (rows: Row[]) =>
        type === 'overall' ? rows : rows.filter((r) => r.q.type === type)
      if (of(first.rows).length === 0) continue
      const hit5 = (rows: Row[]) => mean(of(rows).map((r) => hitAt(r[mode].rank, 5)))
      const mrr = (rows: Row[]) => mean(of(rows).map((r) => rr(r[mode].rank)))
      const cells = runs.map(
        ({ engine, rows }) => `${engine} ${pct(hit5(rows))} / ${mrr(rows).toFixed(2)}`
      )
      const diffs = rest.map(
        ({ rows }) =>
          `${difference(hit5(first.rows), hit5(rows))} / ${difference(mrr(first.rows), mrr(rows), 'plain')}`
      )
      console.log(`    ${type.padEnd(8)} ${cells.join('   ')}   Δ ${diffs.join('  ')}`)
    }
    for (const { engine, rows } of runs) {
      const lost = (why: Loss) => rows.filter((r) => r[mode].lost === why).length
      console.log(
        `    ${engine!.padEnd(10)} misses: first stage ${lost('first stage')}, second-stage rank ${lost('second-stage rank')}, word mismatch ${lost('word mismatch')}`
      )
    }
  }
  printTimings(runs, (row, mode) => row[mode].answer)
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
  const golden = load(readFileSync(values.file!, 'utf8')) as { queries: GoldenPassageQuery[] }
  const options = engineOptions(values.engine)

  const runs = await runEngines(options, (engine, headers) =>
    evaluateAll({ base, engine, headers }, golden.queries)
  )
  // Side by side, a keyword-only run would read as one engine's hybrid
  if (options) requireVectorLeg(runs, (row) => row.hybrid.answer.semantic, base)
  for (const { engine, rows } of runs)
    report(rows, `Passage evaluation — ${base}${engine ? ` on ${engine}` : ''}`)
  if (options) compare(runs)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
