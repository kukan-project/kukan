// Term dictionary + per-passage term-id / tf arrays, built from the tsvector
// table: each lexeme stored once instead of in every row. Ranges run in
// parallel so the 5M-row table builds in minutes.
//
//   node spike/adr-061/build-ids.mjs [--workers 12]
import pg from 'pg'
import { arg, connect, timed } from './lib.mjs'

const WORKERS = arg('workers', 12)
const CHUNK = 50_000

const c = await connect()
await timed('term dictionary', () =>
  c.query(`
    DROP TABLE IF EXISTS term, passage_ids;
    CREATE TABLE term AS
      SELECT row_number() OVER (ORDER BY df DESC, lexeme)::int AS id, lexeme, df FROM term_df;
    ALTER TABLE term ADD PRIMARY KEY (id);
    CREATE UNIQUE INDEX term_lexeme ON term (lexeme);
    ANALYZE term;
    CREATE TABLE passage_ids (
      id bigint NOT NULL,
      resource_id int NOT NULL,
      org_id int NOT NULL,
      dl int NOT NULL,
      terms int4[] NOT NULL,
      tfs int2[] NOT NULL
    );`)
)

const {
  rows: [{ max }],
} = await c.query(`SELECT max(id)::bigint AS max FROM passage`)
const pool = new pg.Pool({ connectionString: process.env.SPIKE_DATABASE_URL, max: WORKERS })
let next = 0
let done = 0
async function worker() {
  for (;;) {
    const lo = next
    if (lo > Number(max)) return
    next += CHUNK
    await pool.query(
      `INSERT INTO passage_ids (id, resource_id, org_id, dl, terms, tfs)
       SELECT p.id, p.resource_id, p.org_id, p.dl, x.terms, x.tfs
       FROM passage p,
       LATERAL (
         SELECT array_agg(t.id ORDER BY t.id) AS terms,
                array_agg(array_length(u.positions, 1)::int2 ORDER BY t.id) AS tfs
         FROM unnest(p.tsv) u JOIN term t ON t.lexeme = u.lexeme
       ) x
       WHERE p.id >= $1 AND p.id < $2`,
      [lo, lo + CHUNK]
    )
    done += CHUNK
    process.stdout.write(`\r  ${Math.min(done, Number(max) + 1).toLocaleString()} rows   `)
  }
}
await timed('id arrays', () => Promise.all(Array.from({ length: WORKERS }, worker)))
process.stdout.write('\n')
await pool.end()

await timed('primary key', () => c.query(`ALTER TABLE passage_ids ADD PRIMARY KEY (id)`))
await timed('GIN on id arrays', () =>
  c.query(`CREATE INDEX passage_ids_terms ON passage_ids USING gin (terms)`)
)
await timed('resource indexes', () =>
  c.query(`
    CREATE INDEX IF NOT EXISTS passage_resource ON passage (resource_id);
    CREATE INDEX passage_ids_resource ON passage_ids (resource_id);
    CREATE INDEX passage_ids_org ON passage_ids (org_id);`)
)
await c.query(`VACUUM ANALYZE passage_ids`)
await c.query(`ANALYZE passage`)

const { rows } = await c.query(`
  SELECT pg_size_pretty(pg_table_size('passage_ids')) AS heap_and_toast,
         pg_size_pretty(pg_relation_size('passage_ids_terms')) AS gin,
         pg_size_pretty(pg_total_relation_size('term')) AS dictionary,
         (SELECT avg(pg_column_size(terms) + pg_column_size(tfs))::int
          FROM passage_ids TABLESAMPLE BERNOULLI (1)) AS bytes_per_row`)
console.table(rows)
await c.end()
