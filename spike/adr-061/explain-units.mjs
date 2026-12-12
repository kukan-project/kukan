// EXPLAIN (ANALYZE, BUFFERS) of the count, the candidate path (rank) and the
// every-match path (small) of bench-units.mjs, run twice per shape (cold, then warm), to
// see where the time goes: shared reads, I/O time (needs track_io_timing),
// and the nodes that read the most.
//
//   node spike/adr-061/explain-units.mjs [--types C,CM,R,CR,Corg] [--seed 1] [--and-cap 50000]
import { arg, connect } from './lib.mjs'

const TYPES = arg('types', 'C,CM,R,CR,Corg').split(',')
const K = 20
const AND_CAP = arg('and-cap', 50_000)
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
const band = async (lo, hi) =>
  (
    await c.query(
      `SELECT tid, df::float8 AS df FROM unit_term_df WHERE df >= $1::float8 AND df < $2::float8`,
      [lo * stats.n, hi * stats.n]
    )
  ).rows
const bands = {
  C: await band(0.05, 0.4),
  M: await band(0.002, 0.02),
  R: await band(0.00002, 0.0002),
}

const norm = `${K1} * (1 - ${B} + ${B} * u.dl / ${stats.avgdl})`
const score = `(SELECT sum(q.idf * coalesce(u.tfs[array_position(u.terms, q.tid)], 0) * ${K1 + 1}
                        / (coalesce(u.tfs[array_position(u.terms, q.tid)], 0) + ${norm}))
               FROM unnest($1::int[], $2::float8[]) q(tid, idf))`
const pkgFilter = `p.term_set @> $1::int[] AND ($3::int IS NULL OR p.org_id = $3)`
const rank = `WITH m AS MATERIALIZED (SELECT package_id FROM package_search p WHERE ${pkgFilter}),
  cand AS (
    SELECT DISTINCT x.unit_id
    FROM unnest($1::int[]) t(tid)
    JOIN unit_term_df d ON d.tid = t.tid,
    LATERAL ((SELECT s.unit_id FROM unit_term_top s WHERE s.term_id = t.tid)
             UNION ALL
             (SELECT u.id FROM content_unit u
              WHERE NOT EXISTS (SELECT FROM unit_term_top s WHERE s.term_id = t.tid) AND u.terms @> ARRAY[t.tid])) x
    UNION
    SELECT u.id FROM content_unit u WHERE $4::bool AND u.terms @> $1::int[]),
  scored AS (
    SELECT u.package_id, u.resource_id, u.id AS unit_id, ${score} AS score
    FROM cand, LATERAL (SELECT * FROM content_unit u WHERE u.id = cand.unit_id OFFSET 0) u
    JOIN m ON m.package_id = u.package_id),
  ranked AS (SELECT DISTINCT ON (package_id) package_id, resource_id, unit_id, score
             FROM scored ORDER BY package_id, score DESC, unit_id)
  SELECT * FROM ranked ORDER BY score DESC, package_id LIMIT ${K}`
const small = `WITH m AS MATERIALIZED (SELECT package_id FROM package_search p WHERE ${pkgFilter}),
    scored AS (
      SELECT u.package_id, u.id AS unit_id, ${score} AS score
      FROM content_unit u JOIN m ON m.package_id = u.package_id
      WHERE u.terms && $1::int[])
    SELECT package_id, max(score) AS score FROM scored GROUP BY package_id
    ORDER BY score DESC, package_id LIMIT ${K}`

const summary = (plan) => {
  const lines = plan.map((r) => r['QUERY PLAN'])
  const top = lines.filter(
    (l) =>
      /^(Limit|Sort|Aggregate|Unique)/.test(l) || /Execution Time|I\/O Timings|^  Buffers/.test(l)
  )
  // the scans that read the most pages (a node's Buffers line is cumulative,
  // so only leaf scans are attributed)
  const nodes = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(
      /^(\s*)(?:->\s+)?((?:Index Only|Index|Bitmap Index|Bitmap Heap|Seq|Function|CTE) Scan.*?)\s+\(cost/
    )
    if (!m) continue
    for (let j = i + 1; j < lines.length && j < i + 8; j++) {
      if (/->/.test(lines[j]) || lines[j].search(/\S/) <= m[1].length) break
      const b = lines[j].match(/Buffers: shared (?:hit=(\d+))?\s*(?:read=(\d+))?/)
      if (b) {
        const loops = lines[i].match(/loops=(\d+)/)?.[1] ?? 1
        nodes.push({
          node: `${m[2].slice(0, 70)} loops=${loops}`,
          hit: +(b[1] ?? 0),
          read: +(b[2] ?? 0),
        })
        break
      }
    }
  }
  return { top, reads: nodes.sort((a, b) => b.read + b.hit - a.read - a.hit).slice(0, 5) }
}

await c.query(`SET statement_timeout = 120000`)
await c.query(`SET enable_seqscan = off`)
for (const type of TYPES) {
  const letters = type.replace('org', '').split('')
  const terms = []
  while (terms.length < letters.length) {
    const t = pick(bands[letters[terms.length]])
    if (!terms.some((x) => x.tid === t.tid)) terms.push(t)
  }
  const q = {
    tids: terms.map((t) => t.tid),
    idfs: terms.map((t) => Math.log(1 + (stats.n - t.df + 0.5) / (t.df + 0.5))),
    org: type.endsWith('org') ? Math.floor(rand() * 200) : null,
    andok: terms.reduce((est, t) => (est * t.df) / stats.n, stats.n) <= AND_CAP,
  }
  console.log(`\n=== ${type} dfs=${terms.map((t) => t.df).join('/')} org=${q.org} andok=${q.andok}`)
  for (const [name, sql, params] of [
    [
      'count',
      `SELECT count(*)::int AS n FROM package_search p WHERE ${pkgFilter.replaceAll('$3', '$2')}`,
      [q.tids, q.org],
    ],
    ['rank', rank, [q.tids, q.idfs, q.org, q.andok]],
    ...(type.endsWith('org') ? [['small', small, [q.tids, q.idfs, q.org]]] : []),
  ]) {
    for (const pass of ['cold', 'warm']) {
      try {
        const { rows } = await c.query(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) ${sql}`, params)
        const s = summary(rows)
        console.log(`--- ${name} ${pass}`)
        console.log(s.top.join('\n'))
        for (const n of s.reads) console.log(`  read=${n.read} hit=${n.hit}  ${n.node}`)
      } catch (e) {
        console.log(`--- ${name} ${pass}: ${e.message}`)
      }
    }
  }
}
await c.end()
