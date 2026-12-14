/**
 * Synthetic data for keyword search on PostgreSQL, in the production tables
 * (ADR-061 stage 1; docs/specs/jp/phase-search-postgresql.md §8.4), for
 * bench-pg-search.ts to measure.
 *
 * The sections follow the spike's distribution (`spike/adr-061/units.mjs`):
 * terms Zipf over the vocabulary, half of a section's tokens from a
 * resource-local vocabulary, sections per resource exponential (mean
 * --units, at most 255), --len/2 to 1.5 × --len tokens each, two resources a
 * dataset. A term is named `t<id>`, so a query is its terms with spaces.
 * The metadata is thin: a title and notes drawn from the dataset's own terms,
 * a name and a description for each resource. Each resource has a random
 * embedding of --dimensions in the vector space `synthetic@<dimensions>`.
 *
 * Only into an empty database: it migrates it, refuses one that has datasets,
 * and writes its rows with the GIN indexes off (kept up row by row, they are
 * most of the time), then builds them as the migrations define them. The statistics and layer 3 come from the daily
 * job's own `refreshSearchStats`.
 *
 * Usage (from the repo root):
 *   pnpm --filter @kukan/api seed-synthetic-search --database-url <url>
 *     [--resources 150000] [--units 30] [--len 700] [--vocab 500000]
 *     [--local 0.5] [--local-vocab 1500] [--dimensions 1024] [--workers 8]
 */
import { parseArgs } from 'node:util'
import pg from 'pg'
import { closePool, createDb, runMigrations } from '@kukan/db'
import { CONTENT_UNIT_SOURCES } from '@kukan/shared'
import { ANALYZER_VERSION } from '@kukan/text-analysis'
import { refreshSearchStats } from '../src/services/search/pg-search-stats'
import { DATASET_FIELDS, RESOURCE_FIELDS } from '../src/services/search/pg-search-write'

const ORGS = 200
/** The tables written here whose GIN indexes are built after the rows */
const TABLES = ['package', 'resource', 'content_unit', 'package_search']

const { values } = parseArgs({
  options: {
    'database-url': { type: 'string' },
    resources: { type: 'string', default: '150000' },
    units: { type: 'string', default: '30' },
    len: { type: 'string', default: '700' },
    vocab: { type: 'string', default: '500000' },
    local: { type: 'string', default: '0.5' },
    'local-vocab': { type: 'string', default: '1500' },
    dimensions: { type: 'string', default: '1024' },
    workers: { type: 'string', default: '8' },
  },
})
const url = values['database-url']
if (!url) {
  console.error('--database-url is required: the empty database to fill (never the site’s own)')
  process.exit(1)
}
const RESOURCES = Number(values.resources)
const PACKAGES = Math.ceil(RESOURCES / 2)
const UNITS = Number(values.units)
const LEN = Number(values.len)
const VOCAB = Number(values.vocab)
const LOCAL = Number(values.local)
const LOCAL_VOCAB = Number(values['local-vocab'])
const DIMENSIONS = Number(values.dimensions)
const WORKERS = Number(values.workers)

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now()
  const result = await run()
  console.log(`${label}: ${((performance.now() - started) / 1000).toFixed(1)} s`)
  return result
}

/** Run `body` over [0, max) in steps, --workers at a time */
async function parallel(
  step: number,
  max: number,
  body: (lo: number, hi: number) => Promise<unknown>
): Promise<void> {
  let next = 0
  let done = 0
  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      for (;;) {
        const lo = next
        if (lo >= max) return
        next += step
        await body(lo, Math.min(lo + step, max))
        done += Math.min(step, max - lo)
        process.stdout.write(`\r  ${done.toLocaleString()} / ${max.toLocaleString()}   `)
      }
    })
  )
  process.stdout.write('\n')
}

// Ids from the row number, so each table finds its parent's without a lookup
const pkgId = (g: string) => `md5('p' || (${g}))::uuid`
const resId = (g: string) => `md5('r' || (${g}))::uuid`
const orgId = (g: string) => `md5('o' || (${g}))::uuid`

async function main() {
  const pool = new pg.Pool({ connectionString: url, max: WORKERS })
  // Checked before migrating: a mistyped URL must not migrate a site's database either
  const {
    rows: [{ migrated }],
  } = await pool.query<{ migrated: boolean }>(
    `SELECT to_regclass('public.package') IS NOT NULL AS migrated`
  )
  const n = migrated
    ? (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM package')).rows[0].n
    : 0
  if (n > 0) {
    console.error(`The database has ${n} datasets: this fills an empty one only`)
    process.exit(1)
  }
  await timed('migrate', () => runMigrations(url!))

  // The GIN indexes, as the migrations made them, dropped now and built after the rows
  const { rows: indexes } = await pool.query<{ name: string; def: string }>(
    `SELECT indexname AS name, indexdef AS def FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = ANY($1) AND indexdef LIKE '% USING gin %'`,
    [TABLES]
  )
  for (const { name } of indexes) await pool.query(`DROP INDEX "${name}"`)

  await timed('vocabulary and organizations', async () => {
    await pool.query(
      `INSERT INTO search_term (id, lexeme) OVERRIDING SYSTEM VALUE
       SELECT g, 't' || g FROM generate_series(1, $1::int) g`,
      [VOCAB]
    )
    await pool.query(`SELECT setval(pg_get_serial_sequence('search_term', 'id'), $1)`, [VOCAB])
    await pool.query(
      `INSERT INTO organization (id, name, title)
       SELECT ${orgId('g')}, 'org-' || g, 'Organization ' || g FROM generate_series(0, $1::int - 1) g`,
      [ORGS]
    )
  })

  await timed(`${PACKAGES.toLocaleString()} datasets`, () =>
    parallel(5_000, PACKAGES, (lo, hi) =>
      pool.query(
        `INSERT INTO package (id, name, title, owner_org, state, private)
         SELECT ${pkgId('g')}, 'p-' || g, 'Dataset ' || g, ${orgId(`g % ${ORGS}`)}, 'active', false
         FROM generate_series($1::int, $2::int - 1) g`,
        [lo, hi]
      )
    )
  )

  // A resource's name and description: three and ten terms drawn as the sections' are
  await timed(`${RESOURCES.toLocaleString()} resources, their metadata and embeddings`, () =>
    parallel(1_000, RESOURCES, (lo, hi) =>
      pool.query(
        `INSERT INTO resource (id, package_id, name, format, state, embedding, embedding_model,
           search_terms, search_tfs, search_dl, search_analyzer_version)
         SELECT ${resId('g')}, ${pkgId('g / 2')}, 'r-' || g, 'PDF', 'active', v.a::vector,
           'synthetic@' || $3::int, m.terms, array_fill(1::int2, ARRAY[cardinality(m.terms)]),
           ARRAY[3, 10, 0, 0, 0]::int2[], ${ANALYZER_VERSION}
         FROM generate_series($1::int, $2::int - 1) g,
         LATERAL (SELECT array_agg(random() - 0.5) AS a
                  FROM generate_series(1, $3::int + least(g, 0))) v,
         LATERAL (SELECT array_agg(DISTINCT (1 + floor(power($4::float8 - 1, random())))::int * 8
                    + CASE WHEN i <= 3 THEN ${RESOURCE_FIELDS.name} ELSE ${RESOURCE_FIELDS.description} END) AS terms
                  FROM generate_series(1, 13 + least(g, 0)) i) m`,
        [lo, hi, DIMENSIONS, VOCAB]
      )
    )
  )

  // As units.mjs: every volatile expression refers to an outer column, so it
  // is drawn per row, not once per statement
  await timed('sections', () =>
    parallel(100, RESOURCES, (lo, hi) =>
      pool.query(
        `INSERT INTO content_unit (resource_id, package_id, version, seq, source,
           line_from, char_from, line_to, char_to, dl, terms, tfs, analyzer_version)
         SELECT ${resId('r.g')}, ${pkgId('r.g / 2')}, 1, s.seq, ${CONTENT_UNIT_SOURCES.document},
           s.seq, 0, s.seq, 1, t.dl, t.terms, t.tfs, ${ANALYZER_VERSION}
         FROM (SELECT g,
                 least(255, greatest(1, ceil(-ln(random() + least(g, 0) + 1e-12) * $3)))::int AS n,
                 ARRAY(SELECT 1 + floor(power($4::float8, random() + least(g, 0)))::int
                       FROM generate_series(1, $5)) AS lv
               FROM generate_series($1::int, $2::int - 1) g) r,
         LATERAL generate_series(0, r.n - 1) s(seq),
         LATERAL (
           SELECT sum(tf)::int AS dl, array_agg(tid ORDER BY tid) AS terms,
             array_agg(tf::int2 ORDER BY tid) AS tfs
           FROM (SELECT tid, count(*) AS tf
                 FROM (SELECT CASE WHEN random() < $6
                         THEN r.lv[1 + floor(power($5::float8, random()))::int]
                         ELSE 1 + floor(power($4::float8 - 1, random()))::int END AS tid
                       FROM generate_series(1, $7 / 2 + floor(random() * $7)::int + least(s.seq, 0))) x
                 GROUP BY tid) y) t`,
        [lo, hi, UNITS, VOCAB, LOCAL_VOCAB, LOCAL, LEN]
      )
    )
  )

  // Layer 1: every term the dataset's sections and resources hold, and a
  // title and notes of eight and twenty of them, drawn by a hash rather than
  // by id, which would give every dataset the commonest; facet columns spread
  // as the spike's
  await timed('layer 1', () =>
    parallel(1_000, PACKAGES, (lo, hi) =>
      pool.query(
        `INSERT INTO package_search (package_id, term_set, meta_terms, meta_tfs, meta_dl, tags,
           name, organization, owner_org_id, license_id, groups, extras_pairs, formats,
           resource_extras_pairs, vocab_meanings, area_roots, area_places, private, state,
           created, updated, analyzer_version)
         SELECT ${pkgId('g')}, ts.terms, m.terms, array_fill(1::int2, ARRAY[cardinality(m.terms)]),
           ARRAY[8, 0, 20, 0]::int2[],
           ARRAY(SELECT 'tag' || ((g * 13 + i * 101) % 5000) FROM generate_series(1, g % 9) i),
           'p-' || g, 'org-' || (g % ${ORGS}), ${orgId(`g % ${ORGS}`)}, 'license-' || (g % 10),
           ARRAY(SELECT 'group-' || ((g * 7 + i) % 50) FROM generate_series(1, g % 4) i),
           '{}', ARRAY['PDF'], '{}', '{}', '{}', '{}', false, 'active', now(), now(),
           ${ANALYZER_VERSION}
         FROM generate_series($1::int, $2::int - 1) g,
         LATERAL (SELECT array_agg(DISTINCT t ORDER BY t) AS terms FROM (
                    SELECT unnest(cu.terms) t FROM content_unit cu WHERE cu.package_id = ${pkgId('g')}
                    UNION ALL
                    SELECT k >> 3 FROM resource r, unnest(r.search_terms) k
                    WHERE r.package_id = ${pkgId('g')}) u) ts,
         LATERAL (SELECT array_agg(t * 8 + CASE WHEN i <= 8 THEN ${DATASET_FIELDS.title}
                   ELSE ${DATASET_FIELDS.notes} END) AS terms
                  FROM (SELECT t, row_number() OVER (ORDER BY md5(t || g::text)) AS i
                        FROM unnest(ts.terms) t) x WHERE i <= 28) m
         WHERE ts.terms IS NOT NULL`,
        [lo, hi]
      )
    )
  )

  await timed(`${indexes.length} indexes`, async () => {
    for (const { def } of indexes) await pool.query(def)
  })
  // Without workers: theirs is shared memory, 64 MB in a Docker container
  await timed('analyze', () => pool.query(`VACUUM (ANALYZE, PARALLEL 0)`))
  await pool.end()

  const db = createDb(url!)
  const stats = await timed('statistics and layer 3', () => refreshSearchStats(db))
  console.log(stats)
  await closePool()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
