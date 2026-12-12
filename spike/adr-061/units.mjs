// The three-layer shape (ADR-061 §決定 2): synthetic data straight into
//   content_unit     — one row per section-sized unit: term IDs + tf + its place
//   package_search   — one row per dataset: the union of its terms (no tf) and
//                      its facet columns
//   unit_term_top    — for common terms only, the top units by BM25 impact:
//                      --top rows or --top-frac of the term's df, whichever is
//                      more, at most --per-resource units of one resource
//   unit_term_floor  — per common term, the lowest impact kept and the count
//                      (the bound the bounded path in bench-units.mjs uses)
// plus resource_vec (random vectors) for the fused query in bench-units.mjs.
//
// Terms follow Zipf over --vocab. Half of a unit's tokens come from a
// resource-local vocabulary (--local, --local-vocab) so the units of one
// resource share terms, as a document's sections do. A resource has
// exponentially many units (mean --units, at most 255); a unit holds
// --len/2 .. 1.5 × --len tokens. Two resources make a package.
//
//   node spike/adr-061/units.mjs [--resources 150000] [--units 30] [--len 700]
//        [--vocab 500000] [--local 0.5] [--local-vocab 1500] [--workers 20]
//        [--top-df 5000] [--top 1000] [--top-frac 0.01] [--per-resource 3] [--sample 0.02]
//   node spike/adr-061/units.mjs --top-only   (rebuild unit_term_top only)
//   node spike/adr-061/units.mjs --size-only  (report sizes)
import pg from 'pg'
import { arg, connect, flag, timed } from './lib.mjs'

const RESOURCES = arg('resources', 150_000)
const UNITS = arg('units', 30)
const LEN = arg('len', 700)
const VOCAB = arg('vocab', 500_000)
const LOCAL = arg('local', 0.5)
const LOCAL_VOCAB = arg('local-vocab', 1500)
const WORKERS = arg('workers', 20)
const TOP_DF = arg('top-df', 5000)
const TOP = arg('top', 1000)
const TOP_FRAC = arg('top-frac', 0.01)
const PER_RESOURCE = arg('per-resource', 3)
const SAMPLE = arg('sample', 0.02)
const K1 = 1.2
const B = 0.75
const ORGS = 200

const admin = await connect()
const pool = () => new pg.Pool({ connectionString: process.env.SPIKE_DATABASE_URL, max: WORKERS })
const parallel = (step, max, body) => {
  const p = pool()
  let next = 0
  return Promise.all(
    Array.from({ length: WORKERS }, async () => {
      for (;;) {
        const lo = next
        if (lo >= max) return
        next += step
        await body(p, lo, Math.min(lo + step, max))
      }
    })
  ).finally(() => p.end())
}

if (!flag('top-only') && !flag('size-only')) {
  await timed('reset schema', () =>
    admin.query(`
      CREATE EXTENSION IF NOT EXISTS vector;
      DROP TABLE IF EXISTS content_unit, package_search, unit_term_top, unit_term_df, unit_stats,
        resource_vec, unit_term_threshold;
      CREATE TABLE content_unit (
        id bigint PRIMARY KEY,
        resource_id int NOT NULL,
        package_id int NOT NULL,
        org_id int NOT NULL,
        seq int2 NOT NULL,
        dl int2 NOT NULL,
        terms int4[] NOT NULL,
        tfs int2[] NOT NULL
      );
      -- keep the arrays in the row (compressed if needed) so a candidate costs one page, not heap + TOAST
      ALTER TABLE content_unit ALTER COLUMN terms SET STORAGE MAIN, ALTER COLUMN tfs SET STORAGE MAIN;`)
  )

  let done = 0
  const started = Date.now()
  await timed(`units of ${RESOURCES.toLocaleString()} resources`, () =>
    parallel(100, RESOURCES, async (p, lo, hi) => {
      // Every volatile expression references an outer column so it is evaluated
      // per row, not once per statement.
      await p.query(
        `INSERT INTO content_unit (id, resource_id, package_id, org_id, seq, dl, terms, tfs)
         SELECT r.id * 256 + s.seq, r.id, r.id / 2, (r.id / 2) % ${ORGS}, s.seq, t.dl, t.terms, t.tfs
         FROM (SELECT g AS id,
                      least(255, greatest(1, ceil(-ln(random() + least(g, 0) + 1e-12) * $3)))::int AS n,
                      ARRAY(SELECT floor(power($4::float8, random() + least(g, 0)))::int
                            FROM generate_series(1, $5)) AS lv
               FROM generate_series($1::int, $2::int - 1) g) r,
         LATERAL generate_series(0, r.n - 1) s(seq),
         LATERAL (
           SELECT sum(tf)::int AS dl,
                  array_agg(tid ORDER BY tid) AS terms,
                  array_agg(least(tf, 32767)::int2 ORDER BY tid) AS tfs
           FROM (SELECT tid, count(*) AS tf
                 FROM (SELECT CASE WHEN random() < $6
                                   THEN r.lv[1 + floor(power($5::float8, random()))::int]
                                   ELSE floor(power($4::float8, random()))::int END AS tid
                       FROM generate_series(1, $7 / 2 + floor(random() * $7)::int + least(s.seq, 0))) x
                 GROUP BY tid) y
         ) t`,
        [lo, hi, UNITS, VOCAB, LOCAL_VOCAB, LOCAL, LEN]
      )
      done += hi - lo
      const rate = done / ((Date.now() - started) / 1000)
      process.stdout.write(`\r  ${done.toLocaleString()} resources  ${Math.round(rate)}/s   `)
    })
  )
  process.stdout.write('\n')

  await timed('GIN on content_unit.terms', () =>
    admin.query(`CREATE INDEX content_unit_terms ON content_unit USING gin (terms)`)
  )
  await timed('resource and package indexes', () =>
    admin.query(`CREATE INDEX content_unit_resource ON content_unit (resource_id, seq);
                 CREATE INDEX content_unit_package ON content_unit (package_id)`)
  )
  await timed('unit stats and df', () =>
    admin.query(`
      CREATE TABLE unit_stats AS
        SELECT count(*)::float8 AS n, avg(dl)::float8 AS avgdl FROM content_unit;
      CREATE TABLE unit_term_df AS
        SELECT tid, count(*)::int AS df FROM content_unit, unnest(terms) tid GROUP BY tid;
      ALTER TABLE unit_term_df ADD PRIMARY KEY (tid);`)
  )
  await admin.query(`VACUUM ANALYZE content_unit`)

  // Layer 1: the union of a package's terms, built per range of packages, and
  // facet columns drawn at random (10 licences, 50 groups, 5,000 tags, 10 formats).
  await timed('package_search', async () => {
    await admin.query(`
      CREATE TABLE package_search (
        package_id int PRIMARY KEY,
        org_id int NOT NULL,
        license int NOT NULL,
        groups int[] NOT NULL,
        tags int[] NOT NULL,
        formats text[] NOT NULL,
        term_set int4[] NOT NULL
      )`)
    await parallel(1000, Math.ceil(RESOURCES / 2), (p, lo, hi) =>
      p.query(
        `INSERT INTO package_search (package_id, org_id, license, groups, tags, formats, term_set)
         SELECT package_id, package_id % ${ORGS}, package_id % 10,
                ARRAY(SELECT (package_id * 7 + i) % 50 FROM generate_series(1, package_id % 4) i),
                ARRAY(SELECT (package_id * 13 + i * 101) % 5000 FROM generate_series(1, package_id % 9) i),
                ARRAY(SELECT 'F' || ((package_id * 3 + i) % 10) FROM generate_series(1, 1 + package_id % 3) i),
                array_agg(tid ORDER BY tid)
         FROM (SELECT DISTINCT package_id, tid
               FROM content_unit u, unnest(u.terms) tid
               WHERE u.package_id >= $1 AND u.package_id < $2) x
         GROUP BY package_id`,
        [lo, hi]
      )
    )
    await admin.query(`CREATE INDEX package_search_term_set ON package_search USING gin (term_set)`)
    // No btree on the facet columns: given one, the planner takes it for a
    // filtered search and rechecks term_set @> on the heap, detoasting the
    // 40KB array per row (1.2 s for 350 rows on Aurora); the GIN alone is 20 ms
    await admin.query(`VACUUM ANALYZE package_search`)
  })

  await timed('resource_vec (random halfvec 1024)', async () => {
    await admin.query(
      `CREATE TABLE resource_vec (resource_id int PRIMARY KEY, package_id int NOT NULL, embedding halfvec(1024) NOT NULL)`
    )
    await parallel(2000, RESOURCES, (p, lo, hi) =>
      p.query(
        `INSERT INTO resource_vec
         SELECT g, g / 2, v.a::halfvec
         FROM generate_series($1::int, $2::int - 1) g,
         LATERAL (SELECT array_agg(random() - 0.5) AS a FROM generate_series(1, 1024 + least(g, 0))) v`,
        [lo, hi]
      )
    )
    await admin.query(`VACUUM ANALYZE resource_vec`)
  })
}

if (!flag('size-only')) {
  // Layer 3, in two passes. Each common term keeps m = max(--top, --top-frac × df)
  // rows. A --sample of the units gives the term the impact at sample rank
  // 3 × m × --sample, a cut that keeps about three times m rows per term in the
  // full data; the full pass keeps the rows above the cut, then a window takes
  // m per term with at most --per-resource per resource. Terms the sample ranks
  // too few rows for are reported.
  const {
    rows: [{ avgdl }],
  } = await admin.query(`SELECT avgdl FROM unit_stats`)
  const impact = (dl) => `(x.tf / (x.tf + ${K1} * (1 - ${B} + ${B} * ${dl} / ${avgdl})))::float4`
  const m = `greatest(${TOP}, (d.df * ${TOP_FRAC})::int)`
  await admin.query(`SET maintenance_work_mem = '4GB'`)
  await admin.query(`SET work_mem = '1GB'`)
  await admin.query(`SET max_parallel_workers_per_gather = 8`)
  await timed('impact cut per common term (sample)', () =>
    admin.query(`
      DROP TABLE IF EXISTS unit_term_threshold, unit_term_top;
      CREATE TABLE unit_term_threshold AS
      SELECT tid, impact AS cut, n, m
      FROM (SELECT x.tid, ${impact('u.dl')} AS impact, ${m} AS m,
                   row_number() OVER (PARTITION BY x.tid ORDER BY ${impact('u.dl')} DESC) AS rn,
                   count(*) OVER (PARTITION BY x.tid) AS n
            FROM content_unit u TABLESAMPLE SYSTEM (${SAMPLE * 100}), unnest(u.terms, u.tfs) x(tid, tf)
            JOIN unit_term_df d ON d.tid = x.tid AND d.df > ${TOP_DF}) s
      WHERE rn = least(greatest(2, round(3 * m * ${SAMPLE})), n);
      ALTER TABLE unit_term_threshold ADD PRIMARY KEY (tid);`)
  )
  await timed('unit_term_top (full pass above the cut)', () =>
    admin.query(`
      CREATE TABLE unit_term_top AS
      SELECT tid AS term_id, id AS unit_id, resource_id, impact
      FROM (SELECT *, row_number() OVER (PARTITION BY tid ORDER BY impact DESC) AS rn
            FROM (SELECT *, row_number() OVER (PARTITION BY tid, resource_id ORDER BY impact DESC) AS rr
                  FROM (SELECT x.tid, u.id, u.resource_id, t.m, ${impact('u.dl')} AS impact
                        FROM content_unit u, unnest(u.terms, u.tfs) x(tid, tf)
                        JOIN unit_term_threshold t ON t.tid = x.tid
                        WHERE ${impact('u.dl')} >= t.cut) a) b
            WHERE rr <= ${PER_RESOURCE}) c
      WHERE rn <= m;
      CREATE INDEX unit_term_top_impact ON unit_term_top (term_id, impact DESC) INCLUDE (unit_id, resource_id);
      DROP TABLE IF EXISTS unit_term_floor;
      CREATE TABLE unit_term_floor AS
      SELECT term_id, min(impact) AS floor, count(*)::int AS kept FROM unit_term_top GROUP BY term_id;
      ALTER TABLE unit_term_floor ADD PRIMARY KEY (term_id);`)
  )
  await admin.query(`VACUUM ANALYZE unit_term_top`)
  await admin.query(`VACUUM ANALYZE unit_term_floor`)
  const { rows: short } = await admin.query(`
    SELECT count(*) FILTER (WHERE kept < m) AS terms_short_of_m, min(kept) AS min_kept,
           max(kept) AS max_kept, count(*) AS common_terms
    FROM unit_term_floor f JOIN unit_term_threshold t ON t.tid = f.term_id`)
  console.table(short)
}

const { rows } = await admin.query(`
  SELECT (SELECT reltuples::bigint FROM pg_class WHERE relname = 'content_unit') AS units,
         (SELECT avg(cardinality(terms))::int FROM content_unit TABLESAMPLE SYSTEM (1)) AS terms_per_unit,
         (SELECT avg(pg_column_size(terms) + pg_column_size(tfs))::int FROM content_unit TABLESAMPLE SYSTEM (1)) AS unit_row_bytes,
         pg_size_pretty(pg_table_size('content_unit')) AS unit_table,
         pg_size_pretty(pg_relation_size('content_unit_terms')) AS unit_gin,
         (SELECT avg(cardinality(term_set))::int FROM package_search TABLESAMPLE SYSTEM (5)) AS terms_per_package,
         (SELECT avg(pg_column_size(term_set))::int FROM package_search TABLESAMPLE SYSTEM (5)) AS package_row_bytes,
         pg_size_pretty(pg_table_size('package_search')) AS package_table,
         pg_size_pretty(pg_relation_size('package_search_term_set')) AS package_gin,
         (SELECT reltuples::bigint FROM pg_class WHERE relname = 'unit_term_top') AS top_rows,
         pg_size_pretty(pg_total_relation_size('unit_term_top')) AS top_table_and_index,
         (SELECT count(*) FROM unit_term_df) AS vocabulary,
         (SELECT avgdl::int FROM unit_stats) AS avgdl`)
console.table(rows)
await admin.end()
