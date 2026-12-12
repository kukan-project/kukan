// Layers 1 and 2 of the three-layer shape (ADR-061 §決定 2) built from real
// extracted text, to set the synthetic data's sizes against a real corpus.
// Reads a directory tree of text artifacts (`<package>/<resource>.<token>.text.ndjson.zst`,
// as the storage bucket's `previews/` holds them), cuts each into sections by
// the §決定 2 rule, analyses them with Lindera (decompose ∪ normal and the
// kuromoji_analyzer filter chain), and reports the tables' sizes and the
// per-resource figures to scale from.
//
// Sections: a boundary where the heading, page or sheet changes; a section
// under --min characters joins the next; one over --max is cut.
//
// Analysis runs in --shards processes, each writing its share of sections with
// the terms as text; --finish then numbers the terms and builds the tables.
//
//   SPIKE_DATABASE_URL=.../spike_real_units node spike/adr-061/real-units.mjs --init
//   (same) node spike/adr-061/real-units.mjs <dir> [<dir> ...] --shard 0 --shards 16 [--max 4000] [--min 400]
//   (same) node spike/adr-061/real-units.mjs --finish
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { filterTerms, loadLindera } from './analysis.mjs'
import { arg, connect, flag, timed } from './lib.mjs'

const MAX = arg('max', 4000)
const MIN = arg('min', 400)
const SHARD = arg('shard', 0)
const SHARDS = arg('shards', 1)
const dirs = process.argv.slice(2).filter((a) => !a.startsWith('--') && !/^\d+$/.test(a))

const bag = (terms) => terms.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map())

const boundary = (loc = {}, headings) =>
  JSON.stringify([headings?.at?.(-1) ?? null, loc.page ?? null, loc.sheet ?? null])

/** Entries → sections by the §決定 2 rule. */
function sections(entries) {
  const out = []
  let cur = ''
  let key = null
  const flush = () => {
    for (let i = 0; i < cur.length; i += MAX) out.push(cur.slice(i, i + MAX))
    cur = ''
  }
  for (const e of entries) {
    const k = boundary(e.loc, e.headings)
    if (key !== null && k !== key && cur.length >= MIN) flush()
    if (cur.length + e.text.length > MAX && cur.length >= MIN) flush()
    cur += (cur ? '\n' : '') + e.text
    key = k
  }
  if (cur) flush()
  // a short last section joins the one before it
  if (out.length > 1 && out.at(-1).length < MIN && out.at(-2).length + out.at(-1).length <= MAX)
    out.splice(-2, 2, out.at(-2) + '\n' + out.at(-1))
  return out
}

const c = await connect()

if (flag('init')) {
  await c.query(`
    DROP TABLE IF EXISTS unit_raw, content_unit, package_search, term;
    CREATE UNLOGGED TABLE unit_raw (
      resource_id int NOT NULL,
      package_id int NOT NULL,
      seq int2 NOT NULL,
      dl int2 NOT NULL,
      chars int NOT NULL,
      terms text[] NOT NULL,
      tfs int2[] NOT NULL
    );`)
  await c.end()
  process.exit(0)
}

if (!flag('finish')) {
  const decompose = loadLindera('decompose')
  const normal = loadLindera('normal')
  /** decompose ∪ normal, as analyzer.mjs measures it against OpenSearch's search mode. */
  const analyse = (text) => {
    const d = filterTerms(decompose(text))
    const extra = bag(filterTerms(normal(text)))
    for (const [term, k] of bag(d)) extra.set(term, Math.max(0, (extra.get(term) ?? 0) - k))
    return [...d, ...[...extra].flatMap(([term, k]) => Array(k).fill(term))]
  }
  // Every shard lists the same files in the same order, so the ids agree across shards
  const files = []
  let pid = 0
  for (const dir of dirs)
    for (const pkg of readdirSync(dir).sort()) {
      for (const f of readdirSync(join(dir, pkg)).sort())
        if (f.endsWith('.text.ndjson.zst')) files.push({ pid, path: join(dir, pkg, f) })
      pid++
    }
  let batch = []
  const insert = async () => {
    if (!batch.length) return
    const values = batch.map(
      (_, i) => `(${Array.from({ length: 7 }, (_, k) => `$${i * 7 + k + 1}`).join(',')})`
    )
    await c.query(
      `INSERT INTO unit_raw (resource_id, package_id, seq, dl, chars, terms, tfs) VALUES ${values}`,
      batch.flat()
    )
    batch = []
  }
  await timed(`shard ${SHARD}/${SHARDS}`, async () => {
    for (const [rid, f] of files.entries()) {
      if (rid % SHARDS !== SHARD) continue
      const lines = execFileSync('zstd', ['-dc', f.path], { maxBuffer: 2 ** 30 })
        .toString()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((o) => typeof o.text === 'string' && o.text.trim())
      for (const [seq, text] of sections(lines).entries()) {
        const tf = bag(analyse(text))
        if (!tf.size) continue
        const n = [...tf.values()].reduce((a, b) => a + b, 0)
        batch.push([
          rid,
          f.pid,
          Math.min(seq, 32767),
          Math.min(n, 32767),
          text.length,
          [...tf.keys()],
          [...tf.values()].map((v) => Math.min(v, 32767)),
        ])
        if (batch.length >= 200) await insert()
      }
    }
    await insert()
  })
  await c.end()
  process.exit(0)
}

await timed('number the terms and build layer 2', () =>
  c.query(`
    DROP TABLE IF EXISTS content_unit, package_search, term;
    CREATE TABLE term AS
      SELECT row_number() OVER (ORDER BY t)::int AS id, t AS lexeme
      FROM (SELECT DISTINCT unnest(terms) AS t FROM unit_raw) x;
    CREATE UNIQUE INDEX term_lexeme ON term (lexeme);
    CREATE TABLE content_unit (
      id bigint PRIMARY KEY,
      resource_id int NOT NULL,
      package_id int NOT NULL,
      seq int2 NOT NULL,
      dl int2 NOT NULL,
      chars int NOT NULL,
      terms int4[] NOT NULL,
      tfs int2[] NOT NULL
    );
    ALTER TABLE content_unit ALTER COLUMN terms SET STORAGE MAIN, ALTER COLUMN tfs SET STORAGE MAIN;
    INSERT INTO content_unit
      SELECT row_number() OVER (ORDER BY resource_id, seq), resource_id, package_id, seq, dl, chars,
             ARRAY(SELECT t.id FROM unnest(r.terms) WITH ORDINALITY u(lex, o)
                   JOIN term t ON t.lexeme = u.lex ORDER BY u.o),
             tfs
      FROM unit_raw r;`)
)
await timed('GIN and layer 1', () =>
  c.query(`
    CREATE INDEX content_unit_terms ON content_unit USING gin (terms);
    CREATE TABLE package_search AS
      SELECT package_id, array_agg(DISTINCT tid ORDER BY tid) AS term_set
      FROM content_unit, unnest(terms) tid GROUP BY package_id;
    CREATE INDEX package_search_term_set ON package_search USING gin (term_set);`)
)
await c.query(`VACUUM ANALYZE content_unit`)
await c.query(`VACUUM ANALYZE package_search`)

const {
  rows: [r],
} = await c.query(`
  SELECT count(*) AS units, count(DISTINCT resource_id) AS resources,
         (SELECT count(*) FROM package_search) AS packages,
         (SELECT count(*) FROM term) AS vocabulary, sum(chars) AS chars,
         round(avg(dl)) AS avgdl, round(avg(cardinality(terms))) AS distinct_per_unit,
         round(avg(chars)) AS chars_per_unit,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY chars) AS median_chars,
         pg_table_size('content_unit') AS unit_table, pg_relation_size('content_unit_terms') AS unit_gin,
         pg_table_size('package_search') AS package_table,
         pg_relation_size('package_search_term_set') AS package_gin
  FROM content_unit`)
const per = (bytes) => Math.round(Number(bytes) / Number(r.resources))
console.log(
  JSON.stringify(
    {
      ...r,
      perResource: {
        units: +(Number(r.units) / Number(r.resources)).toFixed(1),
        unitTableBytes: per(r.unit_table),
        unitGinBytes: per(r.unit_gin),
        packageBytes: per(Number(r.package_table) + Number(r.package_gin)),
      },
    },
    null,
    2
  )
)
await c.end()
