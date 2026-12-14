/**
 * OpenSearch's dataset scores, set against PostgreSQL's (ADR-061 §決定 3;
 * docs/specs/jp/phase-search-postgresql.md §8.3).
 *
 * For each golden query, takes the datasets whose own fields OpenSearch
 * scores highest, reads Lucene's account of each score (`explain`), and sets
 * it term by term and field by field beside PostgreSQL's metadata score for
 * the same dataset. Only the dataset's own fields: the resources and the
 * text are scored differently by design (chunks become sections), and are
 * judged on the golden set instead.
 *
 * Usage (from the repo root, with the site's DATABASE_URL and OPENSEARCH_URL):
 *   pnpm --filter @kukan/api compare-explain [--file <golden-queries.yaml>] [--top 5] [--query <q>]
 *
 * A term is named as each analyser leaves it. Where they part (Lindera and
 * kuromoji split a word differently), the term shows on one side only, and
 * the dataset's total says what it costs.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { config } from 'dotenv'
import { load } from 'js-yaml'
import { inArray, sql } from 'drizzle-orm'
import { closePool, createDb, searchTerm } from '@kukan/db'
import { OpenSearchAdapter, type Explanation } from '@kukan/search-adapter'
import { loadEnv } from '@kukan/shared'
import { createAnalyzer } from '@kukan/text-analysis'
import { DATASET_FIELDS, termOfKey } from '../src/services/search/pg-search-write'
import { bm25TfPart, holds, metaScore, tagClause } from '../src/services/search/pg/keyword'
import { prepareQuery, type PgQuery } from '../src/services/search/pg/query-terms'

const here = dirname(fileURLToPath(import.meta.url))
if (process.env.NODE_ENV !== 'production') config({ path: resolve(here, '../../../.env') })

/**
 * How far apart a score may be, relatively, and still agree. Lucene keeps a
 * field's length in one byte (four significant bits), so a long field's
 * length is off by up to about 6%, and its tf part by less; the statistics
 * differ besides where OpenSearch's still count deleted documents.
 *
 * Beyond it, expected: the resource documents share the index and their
 * `name` field, so a term common in resource names has a larger df there,
 * and `cross_fields` lowers its idf in every field.
 */
const TOLERANCE = 0.05

const FIELD_NAMES = Object.fromEntries(
  Object.entries(DATASET_FIELDS).map(([name, field]) => [field, name])
) as Record<number, string>

/** term → field → score */
type Breakdown = Map<string, Map<string, number>>

/** Lucene's per-field term scores, from the `weight(field:term in doc)` nodes */
function luceneBreakdown(e: Explanation, into: Breakdown = new Map()): Breakdown {
  const m = /^weight\((?:Synonym\()?(\w+):(.*?)\)? in \d+\)/.exec(e.description)
  if (m) {
    const [, field, term] = m
    const fields = into.get(term) ?? new Map<string, number>()
    fields.set(field, Math.max(fields.get(field) ?? 0, e.value))
    into.set(term, fields)
    return into
  }
  for (const d of e.details ?? []) luceneBreakdown(d, into)
  return into
}

type Layer1Row = {
  package_id: string
  meta: number
  matched: boolean
  tag: boolean
  meta_terms: number[]
  meta_tfs: number[]
  meta_dl: number[]
}

/** PostgreSQL's per-field term scores, as `metaScore` sums them */
function pgBreakdown(q: PgQuery, row: Layer1Row, lexemes: Map<number, string>): Breakdown {
  const out: Breakdown = new Map()
  for (const w of q.dataset) {
    const i = row.meta_terms.indexOf(w.key)
    if (i < 0) continue
    const tf = row.meta_tfs[i]
    const dl = row.meta_dl[w.field]
    const score = w.weight * bm25TfPart(tf, dl, w.avgdl)
    const term = lexemes.get(termOfKey(w.key)) ?? `#${termOfKey(w.key)}`
    const fields = out.get(term) ?? new Map<string, number>()
    fields.set(FIELD_NAMES[w.field], score)
    out.set(term, fields)
  }
  if (row.tag) out.set(q.tag.lexeme, (out.get(q.tag.lexeme) ?? new Map()).set('tags', q.tag.score))
  return out
}

const agree = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE * Math.max(a, b, 1e-9)
const fmt = (x: number | undefined) => (x === undefined ? '     —' : x.toFixed(3).padStart(6))

async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: 'string', default: resolve(here, 'golden-queries.yaml') },
      top: { type: 'string', default: '5' },
      query: { type: 'string' },
    },
  })
  const top = Number(values.top)
  const queries = values.query
    ? [values.query]
    : (load(readFileSync(values.file!, 'utf8')) as { queries: { query: string }[] }).queries.map(
        (q) => q.query
      )

  const env = loadEnv()
  const db = createDb(env.DATABASE_URL)
  const os = new OpenSearchAdapter({
    endpoint: env.OPENSEARCH_URL,
    indexPrefix: env.OPENSEARCH_INDEX_PREFIX,
    awsRegion: env.OPENSEARCH_AWS_REGION,
  })
  const analyze = await createAnalyzer()

  let compared = 0
  let agreed = 0
  const missing: string[] = []
  for (const text of queries) {
    const [hits, q] = await Promise.all([
      os.explainPackageMatch(text, top),
      prepareQuery(db, analyze, text),
    ])
    console.log(`\n■ ${text}`)
    if (hits.length === 0) {
      console.log('  OpenSearch matches no dataset')
      continue
    }
    const { rows } = await db.execute<Layer1Row>(sql`
      SELECT p.package_id, ${metaScore(q)} AS meta,
        (${holds(q.metaIds)} OR ${tagClause(q)}) AS matched, ${tagClause(q)} AS tag,
        p.meta_terms, p.meta_tfs, p.meta_dl
      FROM package_search p
      WHERE p.package_id = ANY(${sql.param(hits.map((h) => h.id))}::uuid[])`)
    const byId = new Map(rows.map((r) => [r.package_id, r]))
    const termIds = [...new Set(q.dataset.map((w) => termOfKey(w.key)))]
    const lexemes = new Map(
      termIds.length
        ? (await db.select().from(searchTerm).where(inArray(searchTerm.id, termIds))).map((t) => [
            t.id,
            t.lexeme,
          ])
        : []
    )
    // Where PostgreSQL would put each of OpenSearch's top datasets among them
    const pgOrder = [...rows].sort((a, b) => b.meta - a.meta).map((r) => r.package_id)

    hits.forEach((hit, i) => {
      const row = byId.get(hit.id)
      if (!row) {
        missing.push(`${text}: ${hit.id}`)
        console.log(`  #${i + 1} ${hit.id}  not in package_search`)
        return
      }
      compared++
      const ok = row.matched && agree(hit.score, row.meta)
      if (ok) agreed++
      console.log(
        `  #${i + 1} ${hit.id}  OpenSearch ${fmt(hit.score)}  PostgreSQL ${fmt(row.meta)}` +
          `  (#${pgOrder.indexOf(hit.id) + 1} there)${row.matched ? '' : '  ✗ not matched'}${ok ? '' : '  ✗'}`
      )
      const os = luceneBreakdown(hit.explanation)
      const pg = pgBreakdown(q, row, lexemes)
      for (const term of new Set([...os.keys(), ...pg.keys()])) {
        const fields = new Set([...(os.get(term)?.keys() ?? []), ...(pg.get(term)?.keys() ?? [])])
        for (const field of fields) {
          const a = os.get(term)?.get(field)
          const b = pg.get(term)?.get(field)
          const mark = a !== undefined && b !== undefined && agree(a, b) ? '' : '  ✗'
          console.log(`      ${field.padEnd(6)} ${fmt(a)} ${fmt(b)}  ${term}${mark}`)
        }
      }
    })
  }

  console.log(
    `\n${agreed} of ${compared} datasets agree within ${TOLERANCE * 100}%` +
      (missing.length ? `; ${missing.length} not in package_search` : '')
  )
  await closePool()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
