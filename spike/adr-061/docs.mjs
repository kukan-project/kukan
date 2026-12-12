// Document-level term sets for the first stage (ADR-061 decision 4): one row
// per resource with the union of its passages' term IDs and summed tf. How
// large is a row, and can a common-word query rank resources by document-level
// BM25, or only filter them with AND?
//
//   node spike/adr-061/docs.mjs [--build] [--workers 12] [--per-type 10] [--timeout 30000]
import pg from 'pg'
import { arg, connect, flag, percentile, timed } from './lib.mjs'

const WORKERS = arg('workers', 12)
const PER_TYPE = arg('per-type', 10)
const TIMEOUT_MS = arg('timeout', 30_000)
const TYPES = arg('types', 'C,CC,CCC,CM,CR,R').split(',')
const K = 20
const K1 = 1.2
const B = 0.75

const c = await connect()
if (flag('build')) {
  await c.query(`DROP TABLE IF EXISTS resource_ids, resource_term_df, resource_stats`)
  await c.query(`CREATE TABLE resource_ids (
    resource_id int PRIMARY KEY, dl int NOT NULL, terms int4[] NOT NULL, tfs int2[] NOT NULL)`)
  const {
    rows: [{ max }],
  } = await c.query(`SELECT max(resource_id) AS max FROM passage_ids`)
  const STEP = 2000
  const pool = new pg.Pool({ connectionString: process.env.SPIKE_DATABASE_URL, max: WORKERS })
  let next = 0
  await timed('resource term arrays', () =>
    Promise.all(
      Array.from({ length: WORKERS }, async () => {
        for (;;) {
          const lo = next
          if (lo > max) return
          next += STEP
          await pool.query(
            `INSERT INTO resource_ids (resource_id, dl, terms, tfs)
             SELECT resource_id, sum(tf)::int, array_agg(tid ORDER BY tid), array_agg(least(tf, 32767)::int2 ORDER BY tid)
             FROM (SELECT p.resource_id, u.tid, sum(u.tf)::int AS tf
                   FROM passage_ids p, unnest(p.terms, p.tfs) u(tid, tf)
                   WHERE p.resource_id >= $1 AND p.resource_id < $2
                   GROUP BY p.resource_id, u.tid) x
             GROUP BY resource_id`,
            [lo, lo + STEP]
          )
        }
      })
    )
  )
  await pool.end()
  await timed('GIN on resource term arrays', () =>
    c.query(`CREATE INDEX resource_ids_terms ON resource_ids USING gin (terms)`)
  )
  await timed('resource df', () =>
    c.query(`
      CREATE TABLE resource_term_df AS
        SELECT tid, count(*)::int AS df FROM resource_ids, unnest(terms) tid GROUP BY tid;
      ALTER TABLE resource_term_df ADD PRIMARY KEY (tid);
      CREATE TABLE resource_stats AS SELECT count(*)::float8 AS n, avg(dl)::float8 AS avgdl FROM resource_ids;`)
  )
  await c.query(`VACUUM ANALYZE resource_ids`)
}

const {
  rows: [size],
} = await c.query(`
  SELECT count(*) AS resources,
         avg(cardinality(terms))::int AS distinct_terms,
         avg(pg_column_size(terms) + pg_column_size(tfs))::int AS bytes_per_row,
         pg_size_pretty(pg_table_size('resource_ids')) AS table,
         pg_size_pretty(pg_relation_size('resource_ids_terms')) AS gin
  FROM resource_ids`)
console.table([size])
if (flag('size-only')) process.exit(0)

await c.query(`SET statement_timeout = ${TIMEOUT_MS}`)
const {
  rows: [stats],
} = await c.query(`SELECT n, avgdl FROM resource_stats`)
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
// Bands are passage-level, as in bench.mjs, so the query shapes match.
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
const SQL = {
  and: `SELECT count(*)::int AS n FROM resource_ids r WHERE r.terms @> $1::int[]`,
  bm25: `SELECT r.resource_id,
      (SELECT sum(q.idf * r.tfs[array_position(r.terms, q.tid)]
                  / (r.tfs[array_position(r.terms, q.tid)] + ${norm}))
       FROM unnest($1::int[], $2::float8[]) q(tid, idf)) AS score
    FROM resource_ids r WHERE r.terms @> $1::int[]
    ORDER BY score DESC, r.resource_id LIMIT ${K}`,
}
async function run(sql, params) {
  const t = performance.now()
  try {
    const { rows } = await c.query(sql, params)
    return { ms: performance.now() - t, rows }
  } catch (e) {
    if (e.code === '57014') return { ms: Infinity, rows: [] }
    throw e
  }
}

const fmt = (ms) =>
  ms === Infinity ? 'timeout' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
const out = []
for (const type of TYPES) {
  const res = { and: [], bm25: [], matches: [] }
  for (let i = 0; i < PER_TYPE; i++) {
    const terms = []
    while (terms.length < type.length) {
      const b = bands[type[terms.length]]
      const t = b[Math.floor(rand() * b.length)]
      if (!terms.some((x) => x.tid === t.tid)) terms.push(t)
    }
    const tids = terms.map((t) => t.tid)
    const idfs = terms.map((t) => Math.log(1 + (stats.n - t.rdf + 0.5) / (t.rdf + 0.5)))
    const a = await run(SQL.and, [tids])
    res.and.push(a.ms)
    res.matches.push(a.rows[0]?.n ?? NaN)
    res.bm25.push((await run(SQL.bm25, [tids, idfs])).ms)
  }
  out.push({
    type,
    'matching resources (median)': percentile(res.matches, 50),
    'AND only p50 / p95': `${fmt(percentile(res.and, 50))} / ${fmt(percentile(res.and, 95))}`,
    'document BM25 p50 / p95': `${fmt(percentile(res.bm25, 50))} / ${fmt(percentile(res.bm25, 95))}`,
  })
  process.stdout.write(`${type} `)
}
process.stdout.write('\n')
console.log(`resources=${stats.n} avgdl=${Math.round(stats.avgdl)}`)
console.table(out)
await c.end()
