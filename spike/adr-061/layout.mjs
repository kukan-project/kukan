// Row layout: tsvector (lexeme strings in every row) against a term
// dictionary plus per-row term-id and tf arrays (each lexeme stored once).
// Compares on-disk size and the per-row cost of BM25 scoring.
//
//   node spike/adr-061/layout.mjs [--queries 20]
import { arg, connect, percentile, timed } from './lib.mjs'

const QUERIES = arg('queries', 20)
const K1 = 1.2
const B = 0.75

const c = await connect()
await c.query(`SET work_mem = '512MB'`)
await timed('term dictionary + id arrays', () =>
  c.query(`
    DROP TABLE IF EXISTS term, passage_ids;
    CREATE TABLE term (id int PRIMARY KEY, lexeme text NOT NULL UNIQUE, df int NOT NULL);
    INSERT INTO term SELECT row_number() OVER (ORDER BY df DESC, lexeme), lexeme, df FROM term_df;
    CREATE TABLE passage_ids AS
      SELECT p.id, p.dl,
             array_agg(t.id ORDER BY t.id) AS terms,
             array_agg(array_length(u.positions, 1)::int2 ORDER BY t.id) AS tfs
      FROM passage p, unnest(p.tsv) u JOIN term t ON t.lexeme = u.lexeme
      GROUP BY p.id, p.dl;
    ALTER TABLE passage_ids ADD PRIMARY KEY (id);`)
)
await timed('GIN on id arrays', () =>
  c.query(`CREATE INDEX passage_ids_terms ON passage_ids USING gin (terms)`)
)
await c.query(`VACUUM ANALYZE passage_ids, term`)

const { rows: sizes } = await c.query(`
  SELECT 'tsvector' AS layout,
         pg_size_pretty(pg_table_size('passage')) AS "heap+toast (whole row)",
         pg_size_pretty(sum(pg_column_size(tsv))) AS "search columns",
         avg(pg_column_size(tsv))::int AS "bytes/row",
         pg_size_pretty(pg_relation_size('passage_tsv')) AS gin,
         '-' AS dictionary
  FROM passage
  UNION ALL
  SELECT 'term ids + tf',
         pg_size_pretty(pg_table_size('passage_ids')),
         pg_size_pretty(sum(pg_column_size(terms) + pg_column_size(tfs))),
         avg(pg_column_size(terms) + pg_column_size(tfs))::int,
         pg_size_pretty(pg_relation_size('passage_ids_terms')),
         pg_size_pretty(pg_total_relation_size('term'))
  FROM passage_ids`)
console.table(sizes)

// Scoring cost: the same common-term queries scored over every match.
const {
  rows: [stats],
} = await c.query(`SELECT n::float8 AS n, avgdl FROM corpus_stats`)
const { rows: common } = await c.query(
  `SELECT id, lexeme, df FROM term WHERE df BETWEEN $1 AND $2 ORDER BY id LIMIT $3`,
  [Math.floor(stats.n * 0.02), Math.floor(stats.n * 0.2), QUERIES]
)
const idf = (df) => Math.log(1 + (stats.n - df + 0.5) / (df + 0.5))
const norm = `${K1} * (1 - ${B} + ${B} * p.dl / ${stats.avgdl})`
const SQL = {
  tsvector: `SELECT p.id,
      (SELECT sum(q.idf * t.tf * ${K1 + 1} / (t.tf + ${norm}))
       FROM (SELECT u.lexeme, array_length(u.positions, 1) AS tf FROM unnest(p.tsv) u) t
       JOIN unnest($1::text[], $2::float8[]) q(lexeme, idf) USING (lexeme)) AS score
    FROM passage p WHERE p.tsv @@ array_to_string($1::text[], ' & ')::tsquery
    ORDER BY score DESC LIMIT 10`,
  ids: `SELECT p.id,
      (SELECT sum(q.idf * p.tfs[array_position(p.terms, q.tid)] * ${K1 + 1}
                  / (p.tfs[array_position(p.terms, q.tid)] + ${norm}))
       FROM unnest($2::int[], $1::float8[]) q(tid, idf)) AS score
    FROM passage_ids p WHERE p.terms @> $2::int[]
    ORDER BY score DESC LIMIT 10`,
}
const lat = { tsvector: [], ids: [] }
const perRow = { tsvector: [], ids: [] }
for (const t of common) {
  const params = { tsvector: [[t.lexeme], [idf(t.df)]], ids: [[idf(t.df)], [t.id]] }
  for (const layout of ['tsvector', 'ids']) {
    await c.query(SQL[layout], params[layout]) // warm
    const s = performance.now()
    await c.query(SQL[layout], params[layout])
    const ms = performance.now() - s
    lat[layout].push(ms)
    perRow[layout].push((ms * 1000) / t.df)
  }
}
console.table(
  ['tsvector', 'ids'].map((layout) => ({
    layout,
    queries: common.length,
    'matches (median)': percentile(
      common.map((t) => t.df),
      50
    ),
    'p50 ms': Math.round(percentile(lat[layout], 50)),
    'p95 ms': Math.round(percentile(lat[layout], 95)),
    'µs per scored row (median)': percentile(perRow[layout], 50).toFixed(1),
  }))
)
await c.end()
