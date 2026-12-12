// Synthetic passage table for ADR-061 stage 1: how fast can SQL BM25 return the
// top k when a query matches hundreds of thousands of rows?
//
// Terms follow Zipf (s = 1): floor(V ^ random()) has density 1/k. A passage
// holds L/2..1.5L tokens — content words left after part-of-speech filtering
// of ~1,500 characters. Terms are 't<rank>' so the 'simple' parser keeps them.
//
//   node spike/adr-061/generate.mjs [--rows 5000000] [--len 400] [--vocab 500000] [--workers 8]
//   node spike/adr-061/generate.mjs --df-only   (recount df on the existing table)
import pg from 'pg'
import { arg, connect, flag, timed } from './lib.mjs'

const ROWS = arg('rows', 5_000_000)
const LEN = arg('len', 400)
const VOCAB = arg('vocab', 500_000)
const WORKERS = arg('workers', 8)
const CHUNK = 20_000

const admin = await connect()
if (!flag('df-only')) {
  await timed('reset schema', () =>
    admin.query(`
    DROP TABLE IF EXISTS passage, term_df, corpus_stats, hot_posting;
    CREATE TABLE passage (
      id bigint PRIMARY KEY,
      resource_id int NOT NULL,
      org_id int NOT NULL,
      dl int NOT NULL,
      tsv tsvector NOT NULL
    );
  `)
  )

  const pool = new pg.Pool({ connectionString: process.env.SPIKE_DATABASE_URL, max: WORKERS })
  let next = 0
  let done = 0
  const started = Date.now()
  async function worker() {
    for (;;) {
      const lo = next
      if (lo >= ROWS) return
      next += CHUNK
      const hi = Math.min(lo + CHUNK, ROWS)
      // The token count is correlated with g so the subquery runs per row, not once.
      await pool.query(
        `INSERT INTO passage (id, resource_id, org_id, dl, tsv)
       SELECT g, g / 30, (g / 30) % 200, t.n, to_tsvector('simple', t.s)
       FROM generate_series($1::bigint, $2::bigint - 1) g,
       LATERAL (
         SELECT count(*)::int AS n,
                string_agg('t' || floor(power($3::float8, random()))::int, ' ') AS s
         FROM generate_series(1, $4::int / 2 + (g % $4::int)::int)
       ) t`,
        [lo, hi, VOCAB, LEN]
      )
      done += hi - lo
      const rate = done / ((Date.now() - started) / 1000)
      process.stdout.write(`\r  ${done.toLocaleString()} rows  ${Math.round(rate)} rows/s   `)
    }
  }
  await timed(`insert ${ROWS.toLocaleString()} rows`, () =>
    Promise.all(Array.from({ length: WORKERS }, worker))
  )
  process.stdout.write('\n')
  await pool.end()

  await timed('GIN index', () => admin.query(`CREATE INDEX passage_tsv ON passage USING gin (tsv)`))
  await timed('org index', () => admin.query(`CREATE INDEX passage_org ON passage (org_id)`))
  await timed('analyze', () => admin.query(`VACUUM ANALYZE passage`))
}

// df for every lexeme: the cost of "updating df in a batch" (ADR-061 decision 2).
// Not ts_stat(): at 5M rows it grew past the container's 16 GB and was OOM-killed.
await timed('df table', () =>
  admin.query(`
    DROP TABLE IF EXISTS term_df, corpus_stats;
    CREATE TABLE term_df AS SELECT u.lexeme, count(*)::int AS df FROM passage p, unnest(p.tsv) u GROUP BY u.lexeme;
    ALTER TABLE term_df ADD PRIMARY KEY (lexeme);
    CREATE TABLE corpus_stats AS SELECT count(*)::bigint AS n, avg(dl)::float8 AS avgdl FROM passage;
  `)
)

const { rows } = await admin.query(`
  SELECT pg_size_pretty(pg_table_size('passage')) AS heap_and_toast,
         pg_size_pretty(pg_relation_size('passage_tsv')) AS gin,
         (SELECT count(*) FROM term_df) AS lexemes,
         (SELECT avg(pg_column_size(tsv))::int FROM passage TABLESAMPLE BERNOULLI (1)) AS avg_tsv_bytes,
         (SELECT avgdl FROM corpus_stats) AS avgdl`)
console.table(rows)
await admin.end()
