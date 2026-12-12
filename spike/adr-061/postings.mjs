// Document-level postings as a table: one row per (resource, term) with the
// idf-free BM25 part ("impact") and an index in impact order. A single word's
// top k is then an index read; several words take each word's top M as
// candidates, check AND and score them exactly. Recall is against exact
// document-level BM25 over every AND match. Needs resource_ids (docs.mjs).
//
//   node spike/adr-061/postings.mjs [--build] [--per-type 10] [--m 200,1000]
import { arg, connect, flag, percentile, timed } from './lib.mjs'

const PER_TYPE = arg('per-type', 10)
const MS = String(arg('m', '200,1000')).split(',').map(Number)
const TYPES = arg('types', 'C,M,CC,CCC,CM,CR').split(',')
const K = 20
const K1 = 1.2
const B = 0.75

const c = await connect()
const {
  rows: [stats],
} = await c.query(`SELECT n, avgdl FROM resource_stats`)
if (flag('build')) {
  await c.query(`SET maintenance_work_mem = '4GB'`)
  await c.query(`SET max_parallel_maintenance_workers = 8`)
  await c.query(`DROP TABLE IF EXISTS resource_posting`)
  await timed('postings table', () =>
    c.query(`
      CREATE TABLE resource_posting AS
      SELECT u.tid AS term_id, r.resource_id,
             (u.tf / (u.tf + ${K1} * (1 - ${B} + ${B} * r.dl / ${stats.avgdl})))::float4 AS impact
      FROM resource_ids r, unnest(r.terms, r.tfs) u(tid, tf)`)
  )
  await timed('impact-ordered index', () =>
    c.query(
      `CREATE INDEX resource_posting_impact ON resource_posting (term_id, impact DESC) INCLUDE (resource_id)`
    )
  )
  await c.query(`VACUUM ANALYZE resource_posting`)
}
const {
  rows: [size],
} = await c.query(`
  SELECT (SELECT reltuples::bigint FROM pg_class WHERE relname = 'resource_posting') AS rows,
         pg_size_pretty(pg_table_size('resource_posting')) AS table,
         pg_size_pretty(pg_relation_size('resource_posting_impact')) AS index`)
console.table([size])

const {
  rows: [pstats],
} = await c.query(`SELECT n::float8 AS n FROM corpus_stats`)
let seed = arg('seed', 1)
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
async function band(lo, hi) {
  const { rows } = await c.query(
    `SELECT t.id AS tid, r.df::float8 AS rdf FROM term t JOIN resource_term_df r ON r.tid = t.id
     WHERE t.df >= $1::float8 AND t.df < $2::float8`,
    [lo * pstats.n, hi * pstats.n]
  )
  return rows
}
const bands = {
  C: await band(0.05, 0.4),
  M: await band(0.002, 0.02),
  R: await band(0.00002, 0.0002),
}

const norm = `${K1} * (1 - ${B} + ${B} * r.dl / ${stats.avgdl})`
const score = `(SELECT sum(q.idf * r.tfs[array_position(r.terms, q.tid)]
                    / (r.tfs[array_position(r.terms, q.tid)] + ${norm}))
               FROM unnest($1::int[], $2::float8[]) q(tid, idf))`
const exactSql = `SELECT r.resource_id, ${score} AS score FROM resource_ids r
  WHERE r.terms @> $1::int[] ORDER BY score DESC, r.resource_id LIMIT ${K}`
const topSql = (m) => `
  WITH cand AS (
    SELECT DISTINCT x.resource_id
    FROM unnest($1::int[]) t(tid),
    LATERAL (SELECT p.resource_id FROM resource_posting p
             WHERE p.term_id = t.tid ORDER BY p.impact DESC LIMIT ${m}) x)
  SELECT r.resource_id, ${score} AS score
  FROM resource_ids r JOIN cand USING (resource_id)
  WHERE r.terms @> $1::int[]
  ORDER BY score DESC, r.resource_id LIMIT ${K}`

async function timedQuery(sql, params, timeout) {
  await c.query(`SET statement_timeout = ${timeout}`)
  const t = performance.now()
  try {
    const { rows } = await c.query(sql, params)
    return { ms: performance.now() - t, rows }
  } catch (e) {
    if (e.code === '57014') return { ms: Infinity, rows: null }
    throw e
  }
}
const recall = (got, want) =>
  !got || !want
    ? undefined
    : want.length
      ? got.filter((g) => want.some((w) => w.resource_id === g.resource_id)).length / want.length
      : 1
const fmt = (ms) =>
  ms === Infinity ? 'timeout' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`

const out = []
for (const type of TYPES) {
  const lat = Object.fromEntries(MS.map((m) => [m, []]))
  const rec = Object.fromEntries(MS.map((m) => [m, []]))
  const exactLat = []
  for (let i = 0; i < PER_TYPE; i++) {
    const terms = []
    while (terms.length < type.length) {
      const b = bands[type[terms.length]]
      const t = b[Math.floor(rand() * b.length)]
      if (!terms.some((x) => x.tid === t.tid)) terms.push(t)
    }
    const params = [
      terms.map((t) => t.tid),
      terms.map((t) => Math.log(1 + (stats.n - t.rdf + 0.5) / (t.rdf + 0.5))),
    ]
    const exact = await timedQuery(exactSql, params, 300_000) // ground truth, generous timeout
    exactLat.push(exact.ms)
    for (const m of MS) {
      const r = await timedQuery(topSql(m), params, 30_000)
      lat[m].push(r.ms)
      const v = recall(r.rows, exact.rows)
      if (v !== undefined) rec[m].push(v)
    }
  }
  const row = {
    type,
    'exact (all AND matches)': `${fmt(percentile(exactLat, 50))} / ${fmt(percentile(exactLat, 95))}`,
  }
  for (const m of MS) {
    row[`top ${m}/word p50 / p95`] =
      `${fmt(percentile(lat[m], 50))} / ${fmt(percentile(lat[m], 95))}`
    row[`top ${m} recall@${K}`] = rec[m].length
      ? (rec[m].reduce((a, b) => a + b, 0) / rec[m].length).toFixed(2)
      : '-'
  }
  out.push(row)
  process.stdout.write(`${type} `)
}
process.stdout.write('\n')
console.table(out)
await c.end()
