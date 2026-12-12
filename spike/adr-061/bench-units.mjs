// Latency and recall of the three-layer shape (needs units.mjs).
//
// Paths, per query shape (C common, M mid, R rare, +org with an org filter):
//   count   — datasets holding every word: package_search.term_set @> q
//   facets  — count plus the five facets over the same matched set
//   rank    — candidates from unit_term_top (terms with rows there, the whole list or
//             the top --m), the GIN (terms without rows), and, when the estimated
//             number of units holding every word (n × Π df/n) is at most
//             --and-cap, the units holding every word (GIN); scored exactly
//             per unit with OR, AND checked on package_search, max per
//             package, top k
//   small   — when the matched datasets hold at most --small-units sections
//             by estimate (count × mean sections per dataset): every unit of
//             the matched datasets scored (the path a narrow filter takes)
//   adaptive — what a search would do: small when count allows, rank otherwise
// Every path runs twice per query: the first run is "cold" (whatever the cache
// holds), the second "warm". Recall@k is by package; quality is the mean score
// of the path's top k over the mean score of exact's top k (near-ties make
// recall harsh).
//   exact   — ground truth: every unit holding any word of a package holding
//             every word, scored the same way (generous timeout)
//   stage2  — the best units of the first --cands resources rank returned for
//             the same query (skipped when rank is skipped or returns none)
//   fused   — rank's top --window and a random vector's top --window over
//             resource_vec, joined by RRF
// Recall@k of rank against exact is by package.
//
// Every path that touches package_search runs with enable_seqscan off: the
// planner does not cost the detoasting of package_search.term_set and picks a
// seq scan for a common term, 100× slower than the GIN bitmap. The AND check
// of the candidates is a semi-join against that one bitmap scan, not a lookup
// per candidate (which detoasts the 40KB array each time).
//
//   node spike/adr-061/bench-units.mjs [--per-type 10] [--k 20] [--m 0] [--and-cap 50000]
//        [--small-units 30000] [--types C,CC,CCC,CM,CR,R,Corg,CCorg] [--window 200] [--cands 20]
//        [--timeout 30000] [--exact-timeout 300000] [--skip exact,fused]
import { writeFileSync } from 'node:fs'
import { arg, connect, percentile } from './lib.mjs'

const PER_TYPE = arg('per-type', 10)
const K = arg('k', 20)
const M = arg('m', 0)
const AND_CAP = arg('and-cap', 50_000)
const WINDOW = arg('window', 200)
const CANDS = arg('cands', 20)
const SMALL_UNITS = arg('small-units', 30_000)
const TYPES = arg('types', 'C,CC,CCC,CM,CR,R,Corg,CCorg').split(',')
const TIMEOUT_MS = arg('timeout', 30_000)
const EXACT_TIMEOUT_MS = arg('exact-timeout', 300_000)
const SKIP = new Set(String(arg('skip', '')).split(',').filter(Boolean))
const K1 = 1.2
const B = 0.75

let seed = arg('seed', 1)
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = (xs) => xs[Math.floor(rand() * xs.length)]

const c = await connect()
const {
  rows: [stats],
} = await c.query(`SELECT n, avgdl FROM unit_stats`)
const {
  rows: [{ topdf, packages }],
} = await c.query(
  `SELECT (SELECT min(df) FROM unit_term_df WHERE tid IN (SELECT term_id FROM unit_term_top)) AS topdf,
          (SELECT count(*) FROM package_search) AS packages`
)
const unitsPerPackage = stats.n / packages
async function band(lo, hi) {
  const { rows } = await c.query(
    `SELECT tid, df::float8 AS df FROM unit_term_df WHERE df >= $1::float8 AND df < $2::float8`,
    [lo * stats.n, hi * stats.n]
  )
  return rows
}
const bands = {
  C: await band(0.05, 0.4),
  M: await band(0.002, 0.02),
  R: await band(0.00002, 0.0002),
}
console.log(
  `units=${stats.n} avgdl=${stats.avgdl.toFixed(1)} top table from df>=${topdf}; terms: common=${bands.C.length} mid=${bands.M.length} rare=${bands.R.length}`
)

function makeQuery(type) {
  const letters = type.replace('org', '').split('')
  const terms = []
  while (terms.length < letters.length) {
    const t = pick(bands[letters[terms.length]])
    if (!terms.some((x) => x.tid === t.tid)) terms.push(t)
  }
  return {
    type,
    andok: terms.reduce((est, t) => (est * t.df) / stats.n, stats.n) <= AND_CAP,
    tids: terms.map((t) => t.tid),
    idfs: terms.map((t) => Math.log(1 + (stats.n - t.df + 0.5) / (t.df + 0.5))),
    org: type.endsWith('org') ? Math.floor(rand() * 200) : null,
    vec: `[${Array.from({ length: 1024 }, () => (rand() - 0.5).toFixed(4)).join(',')}]`,
  }
}

// Named parameters, numbered per statement by bind(): tids, idfs, org (or null),
// cands (candidate resources, from rank), vec (query vector)
const norm = `${K1} * (1 - ${B} + ${B} * u.dl / ${stats.avgdl})`
const score = `(SELECT sum(q.idf * coalesce(u.tfs[array_position(u.terms, q.tid)], 0) * ${K1 + 1}
                        / (coalesce(u.tfs[array_position(u.terms, q.tid)], 0) + ${norm}))
               FROM unnest(:tids::int[], :idfs::float8[]) q(tid, idf))`
const pkgFilter = `p.term_set @> :tids::int[] AND (:org::int IS NULL OR p.org_id = :org)`
const matched = `SELECT p.package_id, p.org_id, p.license, p.groups, p.tags, p.formats FROM package_search p WHERE ${pkgFilter}`
const rankCte = (limit) => `
  m AS MATERIALIZED (SELECT package_id FROM package_search p WHERE ${pkgFilter}),
  cand AS (
    SELECT DISTINCT x.unit_id
    FROM unnest(:tids::int[]) t(tid)
    JOIN unit_term_df d ON d.tid = t.tid,
    LATERAL ((SELECT s.unit_id FROM unit_term_top s WHERE s.term_id = t.tid
              ${M ? `ORDER BY s.impact DESC LIMIT ${M}` : ''})
             UNION ALL
             (SELECT u.id FROM content_unit u
              WHERE NOT EXISTS (SELECT FROM unit_term_top s WHERE s.term_id = t.tid) AND u.terms @> ARRAY[t.tid])) x
    UNION
    SELECT u.id FROM content_unit u WHERE :andok::bool AND u.terms @> :tids::int[]),
  scored AS (
    SELECT u.package_id, u.resource_id, u.id AS unit_id, ${score} AS score
    FROM cand, LATERAL (SELECT * FROM content_unit u WHERE u.id = cand.unit_id OFFSET 0) u
    JOIN m ON m.package_id = u.package_id),
  ranked AS (
    SELECT DISTINCT ON (package_id) package_id, resource_id, unit_id, score
    FROM scored ORDER BY package_id, score DESC, unit_id),
  bm AS (SELECT *, row_number() OVER (ORDER BY score DESC, package_id) AS rk FROM ranked
         ORDER BY score DESC, package_id LIMIT ${limit})`
const SQL = {
  count: `SELECT count(*)::int AS n FROM package_search p WHERE ${pkgFilter}`,
  facets: `WITH m AS (${matched})
    SELECT 'total' AS facet, NULL::text AS key, count(*)::int AS n FROM m
    UNION ALL (SELECT 'org', org_id::text, count(*)::int FROM m GROUP BY org_id ORDER BY 3 DESC LIMIT 200)
    UNION ALL (SELECT 'license', license::text, count(*)::int FROM m GROUP BY license ORDER BY 3 DESC LIMIT 200)
    UNION ALL (SELECT 'group', g::text, count(*)::int FROM m, unnest(groups) g GROUP BY g ORDER BY 3 DESC LIMIT 200)
    UNION ALL (SELECT 'tag', t::text, count(*)::int FROM m, unnest(tags) t GROUP BY t ORDER BY 3 DESC LIMIT 200)
    UNION ALL (SELECT 'format', f, count(*)::int FROM m, unnest(formats) f GROUP BY f ORDER BY 3 DESC LIMIT 200)`,
  rank: `WITH ${rankCte(K)} SELECT package_id, resource_id, score FROM bm ORDER BY rk`,
  small: `WITH m AS MATERIALIZED (SELECT package_id FROM package_search p WHERE ${pkgFilter}),
    scored AS (
      SELECT u.package_id, u.id AS unit_id, ${score} AS score
      FROM content_unit u JOIN m ON m.package_id = u.package_id
      WHERE u.terms && :tids::int[])
    SELECT package_id, max(score) AS score FROM scored GROUP BY package_id
    ORDER BY score DESC, package_id LIMIT ${K}`,
  exact: `WITH scored AS (
      SELECT u.package_id, u.id AS unit_id, ${score} AS score
      FROM content_unit u
      WHERE u.terms && :tids::int[]
        AND EXISTS (SELECT 1 FROM package_search p WHERE p.package_id = u.package_id AND ${pkgFilter}))
    SELECT package_id, max(score) AS score FROM scored GROUP BY package_id
    ORDER BY score DESC, package_id LIMIT ${K}`,
  stage2: `SELECT u.id, u.resource_id, u.seq, ${score} AS score FROM content_unit u
    WHERE u.resource_id = ANY(:cands::int[]) AND u.terms && :tids::int[] AND (:org::int IS NULL OR u.org_id = :org)
    ORDER BY score DESC, u.id LIMIT 5`,
  fused: `WITH ${rankCte(WINDOW)},
    vc AS (SELECT package_id, row_number() OVER (ORDER BY dist, package_id) AS rk, 1 - dist AS sim
           FROM (SELECT DISTINCT ON (v.package_id) v.package_id, v.embedding <=> :vec::halfvec AS dist
                 FROM resource_vec v
                 WHERE EXISTS (SELECT 1 FROM package_search p WHERE p.package_id = v.package_id AND (:org::int IS NULL OR p.org_id = :org))
                 ORDER BY v.package_id, dist) d
           ORDER BY dist, package_id LIMIT ${WINDOW})
    SELECT coalesce(bm.package_id, vc.package_id) AS package_id,
           coalesce(1.0 / (10 + bm.rk), 0) + 2 * coalesce(1.0 / (10 + vc.rk), 0) AS rrf
    FROM bm FULL OUTER JOIN vc USING (package_id)
    ORDER BY rrf DESC, package_id LIMIT ${K}`,
}

/** Number a statement's named parameters in order of first use. */
function bind(sql) {
  const names = []
  const text = sql.replace(/:(tids|idfs|org|cands|vec|andok)\b/g, (_, name) => {
    if (!names.includes(name)) names.push(name)
    return `$${names.indexOf(name) + 1}`
  })
  return { text, names }
}
const BOUND = Object.fromEntries(Object.entries(SQL).map(([k, v]) => [k, bind(v)]))

const NO_SEQSCAN = new Set(['count', 'facets', 'rank', 'small', 'fused'])
async function run(path, q, timeout = TIMEOUT_MS) {
  await c.query(`SET statement_timeout = ${timeout}`)
  await c.query(`SET enable_seqscan = ${NO_SEQSCAN.has(path) ? 'off' : 'on'}`)
  const t = performance.now()
  try {
    const { text, names } = BOUND[path]
    const { rows } = await c.query(
      text,
      names.map((n) => q[n])
    )
    return { ms: performance.now() - t, rows }
  } catch (e) {
    if (e.code === '57014') return { ms: Infinity, rows: null }
    if (e.position)
      console.error(
        `${path} near: …${BOUND[path].text.slice(Math.max(0, e.position - 80), e.position + 40)}…`
      )
    throw e
  }
}
const recall = (got, want) =>
  !got || !want
    ? undefined
    : want.length
      ? got.filter((g) => want.some((w) => w.package_id === g.package_id)).length / want.length
      : 1
const quality = (got, want) =>
  !got || !want || !want.length
    ? undefined
    : got.reduce((a, g) => a + Number(g.score), 0) / want.reduce((a, w) => a + Number(w.score), 0)
const fmt = (ms) =>
  ms === Infinity ? 'timeout' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
const mean = (xs) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : '-')

const paths = ['count', 'facets', 'rank', 'small', 'exact', 'stage2', 'fused'].filter(
  (p) => !SKIP.has(p)
)
const results = []
for (const type of TYPES) {
  for (let i = 0; i < PER_TYPE; i++) {
    const q = makeQuery(type)
    const r = { type, tids: q.tids, org: q.org }
    const out = {}
    for (const path of paths) {
      if (path === 'small' && (out.count?.rows?.[0]?.n ?? Infinity) * unitsPerPackage > SMALL_UNITS)
        continue
      if (path === 'stage2') {
        q.cands = (out.rank?.rows ?? []).slice(0, CANDS).map((row) => row.resource_id)
        if (!q.cands.length) continue
      }
      out[path] = await run(path, q, path === 'exact' ? EXACT_TIMEOUT_MS : TIMEOUT_MS)
      r[path] = out[path].ms
      if (path !== 'exact') r[`${path} warm`] = (await run(path, q, TIMEOUT_MS)).ms
    }
    r.matches = out.count?.rows?.[0]?.n
    r['rank recall'] = recall(out.rank?.rows, out.exact?.rows)
    r['rank quality'] = quality(out.rank?.rows, out.exact?.rows)
    r['small recall'] = recall(out.small?.rows, out.exact?.rows)
    r.andok = q.andok
    // What a search would do: count first, then by the terms and the count
    const adaptive = out.small ?? out.rank
    if (adaptive && out.count) {
      r.adaptive = out.count.ms + adaptive.ms
      r['adaptive warm'] = r['count warm'] + r[`${out.small ? 'small' : 'rank'} warm`]
      r['adaptive recall'] = recall(adaptive.rows, out.exact?.rows)
    }
    results.push(r)
    process.stdout.write('.')
  }
  process.stdout.write(` ${type}\n`)
}

console.table(
  TYPES.map((type) => {
    const rs = results.filter((r) => r.type === type)
    const col = (k) => rs.map((r) => r[k]).filter((v) => v !== undefined && v !== null)
    const row = { type, 'matches (median)': percentile(col('matches'), 50) }
    for (const p of [...paths, 'adaptive'])
      if (col(p).length) {
        row[p] = `${fmt(percentile(col(p), 50))} / ${fmt(percentile(col(p), 95))}`
        if (col(`${p} warm`).length)
          row[`${p} warm`] =
            `${fmt(percentile(col(`${p} warm`), 50))} / ${fmt(percentile(col(`${p} warm`), 95))}`
      }
    row[`rank recall@${K}`] = mean(col('rank recall'))
    row['rank quality'] = mean(col('rank quality'))
    row['and-cap used'] = `${col('andok').filter(Boolean).length}/${rs.length}`
    row[`adaptive recall@${K}`] = mean(col('adaptive recall'))
    return row
  })
)
console.log('cells: p50 / p95')
writeFileSync(
  new URL(`./results-units-${Date.now()}.json`, import.meta.url),
  JSON.stringify({ stats, topdf, results }, null, 2)
)
await c.end()
