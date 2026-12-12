// Is the term-id layout's lead a TOAST artefact? Scores the same common-term
// queries over every match on:
//   tsv        — tsvector, default storage (TOASTed and compressed past ~2 KB)
//   tsv_main   — tsvector, STORAGE MAIN (compressed, kept in the row)
//   tsv_plain  — tsvector, STORAGE PLAIN (neither compressed nor moved out)
//   ids        — term-id arrays, GIN array_ops
//   ids_intarr — the same arrays, GIN gin__int_ops (intarray, available on RDS)
// Needs passage_ids (build-ids.mjs or layout.mjs) in the target database.
//
//   node spike/adr-061/variants.mjs [--queries 20] [--skip-build]
import { arg, connect, flag, percentile, timed } from './lib.mjs'

const QUERIES = arg('queries', 20)
const K1 = 1.2
const B = 0.75

const c = await connect()
await c.query(`SET maintenance_work_mem = '2GB'`)
if (!flag('skip-build')) {
  for (const [name, storage] of [
    ['passage_main', 'MAIN'],
    ['passage_plain', 'PLAIN'],
  ]) {
    await timed(`${name} (STORAGE ${storage})`, async () => {
      await c.query(`DROP TABLE IF EXISTS ${name}`)
      await c.query(
        `CREATE TABLE ${name} (id bigint PRIMARY KEY, dl int NOT NULL, tsv tsvector NOT NULL)`
      )
      await c.query(`ALTER TABLE ${name} ALTER COLUMN tsv SET STORAGE ${storage}`)
      await c.query(`INSERT INTO ${name} SELECT id, dl, tsv FROM passage`)
      await c.query(`CREATE INDEX ${name}_tsv ON ${name} USING gin (tsv)`)
      await c.query(`VACUUM ANALYZE ${name}`)
    })
  }
  await c.query(`CREATE EXTENSION IF NOT EXISTS intarray`)
  await timed('gin__int_ops index', () =>
    c.query(`DROP INDEX IF EXISTS passage_ids_intarr;
             CREATE INDEX passage_ids_intarr ON passage_ids USING gin (terms gin__int_ops)`)
  )
}

const size = async (rel) =>
  (await c.query(`SELECT pg_size_pretty(pg_table_size($1)) AS s`, [rel])).rows[0].s
const isize = async (rel) =>
  (await c.query(`SELECT pg_size_pretty(pg_relation_size($1)) AS s`, [rel])).rows[0].s
console.table([
  { variant: 'tsv', table: await size('passage'), gin: await isize('passage_tsv') },
  { variant: 'tsv_main', table: await size('passage_main'), gin: await isize('passage_main_tsv') },
  {
    variant: 'tsv_plain',
    table: await size('passage_plain'),
    gin: await isize('passage_plain_tsv'),
  },
  { variant: 'ids', table: await size('passage_ids'), gin: await isize('passage_ids_terms') },
  { variant: 'ids_intarr', table: '(same)', gin: await isize('passage_ids_intarr') },
])

const {
  rows: [stats],
} = await c.query(`SELECT n::float8 AS n, avgdl FROM corpus_stats`)
const { rows: common } = await c.query(
  `SELECT t.id, t.lexeme, t.df FROM term t WHERE t.df BETWEEN $1::float8 AND $2::float8 ORDER BY t.id LIMIT $3`,
  [stats.n * 0.02, stats.n * 0.2, QUERIES]
)
const idf = (df) => Math.log(1 + (stats.n - df + 0.5) / (df + 0.5))
const norm = `${K1} * (1 - ${B} + ${B} * p.dl / ${stats.avgdl})`
const tsvSql = (table) => `SELECT p.id,
    (SELECT sum(q.idf * t.tf * ${K1 + 1} / (t.tf + ${norm}))
     FROM (SELECT u.lexeme, array_length(u.positions, 1) AS tf FROM unnest(p.tsv) u) t
     JOIN unnest($1::text[], $2::float8[]) q(lexeme, idf) USING (lexeme)) AS score
  FROM ${table} p WHERE p.tsv @@ array_to_string($1::text[], ' & ')::tsquery
  ORDER BY score DESC LIMIT 10`
// With intarray installed, a bare @> on int4[] resolves to intarray's operator;
// the schema-qualified one is the built-in, which only array_ops serves.
const idsSql = (op) => `SELECT p.id,
    (SELECT sum(q.idf * p.tfs[array_position(p.terms, q.tid)] * ${K1 + 1}
                / (p.tfs[array_position(p.terms, q.tid)] + ${norm}))
     FROM unnest($2::int[], $1::float8[]) q(tid, idf)) AS score
  FROM passage_ids p WHERE p.terms ${op} $2::int[]
  ORDER BY score DESC LIMIT 10`
const variants = {
  tsv: [tsvSql('passage'), (t) => [[t.lexeme], [idf(t.df)]]],
  tsv_main: [tsvSql('passage_main'), (t) => [[t.lexeme], [idf(t.df)]]],
  tsv_plain: [tsvSql('passage_plain'), (t) => [[t.lexeme], [idf(t.df)]]],
  ids: [idsSql('OPERATOR(pg_catalog.@>)'), (t) => [[idf(t.df)], [t.id]]],
  ids_intarr: [idsSql('@>'), (t) => [[idf(t.df)], [t.id]]],
}

const out = []
for (const [name, [sql, params]] of Object.entries(variants)) {
  const lat = []
  const perRow = []
  for (const t of common) {
    await c.query(sql, params(t)) // warm
    const s = performance.now()
    await c.query(sql, params(t))
    const ms = performance.now() - s
    lat.push(ms)
    perRow.push((ms * 1000) / t.df)
  }
  const plan = (await c.query(`EXPLAIN ${sql}`, params(common[0]))).rows
    .map((r) => r['QUERY PLAN'])
    .join(' ')
  out.push({
    variant: name,
    'p50 ms': Math.round(percentile(lat, 50)),
    'p95 ms': Math.round(percentile(lat, 95)),
    'µs per scored row': percentile(perRow, 50).toFixed(1),
    index: plan.match(/Bitmap Index Scan on (\S+)/)?.[1] ?? 'seq scan',
  })
}
console.log(
  `${common.length} single common-term queries, matches median ${percentile(
    common.map((t) => t.df),
    50
  )}`
)
console.table(out)
await c.end()
