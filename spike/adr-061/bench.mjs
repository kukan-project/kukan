// SQL BM25 latency by query shape, path and row layout (ADR-061 stage 1).
//
// Paths:
//   global — every AND match in the corpus, exact top k (path C when a rare
//            term is present; the "common words only" reference otherwise)
//   cap    — the first --cap AND matches in physical order (approximate)
//   stage2 — passages of --cands candidate resources holding any query term
//            (the second stage of resource-first retrieval)
//   hot    — tsvector only, when hot_posting exists (approximate)
// Layouts: tsv (tsvector per row) and ids (term dictionary + id/tf arrays).
// The ids top k is checked against the tsv top k; cap / hot report recall@k.
//
//   node spike/adr-061/bench.mjs [--per-type 10] [--k 10] [--cap 5000] [--cands 20]
//                                [--types C,CC,CCC,CM,CR,MR,RR,R,CCorg] [--timeout 30000]
import { writeFileSync } from 'node:fs'
import { arg, connect, percentile } from './lib.mjs'

const PER_TYPE = arg('per-type', 10)
const K = arg('k', 10)
const CAP = arg('cap', 5000)
const CANDS = arg('cands', 20)
const TYPES = arg('types', 'C,CC,CCC,CM,CR,MR,RR,R,CCorg').split(',')
const TIMEOUT_MS = arg('timeout', 30_000)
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
await c.query(`SET statement_timeout = ${TIMEOUT_MS}`)
const {
  rows: [stats],
} = await c.query(`SELECT n::float8 AS n, avgdl FROM corpus_stats`)
const {
  rows: [{ maxres }],
} = await c.query(`SELECT max(resource_id) AS maxres FROM passage`)
const exists = async (t) =>
  (await c.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [t])).rows[0].ok
const hasHot = await exists('hot_posting')
const hasIds = await exists('passage_ids')

async function band(lo, hi) {
  const { rows } = await c.query(
    `SELECT t.lexeme, t.df::float8 AS df${hasIds ? ', d.id AS tid' : ''}
     FROM term_df t ${hasIds ? 'JOIN term d USING (lexeme)' : ''}
     WHERE t.df >= $1::float8 AND t.df < $2::float8`,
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
  `n=${stats.n} avgdl=${stats.avgdl.toFixed(1)} terms: common=${bands.C.length} mid=${bands.M.length} rare=${bands.R.length} hot=${hasHot} ids=${hasIds}`
)

function makeQuery(type) {
  const letters = type.replace('org', '').split('')
  const terms = []
  while (terms.length < letters.length) {
    const t = pick(bands[letters[terms.length]])
    if (!terms.some((x) => x.lexeme === t.lexeme)) terms.push(t)
  }
  return {
    type,
    lexemes: terms.map((t) => t.lexeme),
    tids: terms.map((t) => t.tid),
    idfs: terms.map((t) => Math.log(1 + (stats.n - t.df + 0.5) / (t.df + 0.5))),
    org: type.endsWith('org') ? Math.floor(rand() * 200) : null,
    cands: Array.from({ length: CANDS }, () => Math.floor(rand() * (maxres + 1))),
  }
}

const norm = `${K1} * (1 - ${B} + ${B} * p.dl / ${stats.avgdl})`
// $1 terms (text[] for tsv, int[] for ids), $2 idfs, $3 org, $4 candidate resources
const L = {
  tsv: {
    table: 'passage',
    score: `(SELECT sum(q.idf * t.tf * ${K1 + 1} / (t.tf + ${norm}))
             FROM (SELECT u.lexeme, array_length(u.positions, 1) AS tf FROM unnest(p.tsv) u) t
             JOIN unnest($1::text[], $2::float8[]) q(lexeme, idf) USING (lexeme))`,
    all: `p.tsv @@ array_to_string($1::text[], ' & ')::tsquery`,
    any: `p.tsv @@ array_to_string($1::text[], ' | ')::tsquery`,
  },
  ids: {
    table: 'passage_ids',
    score: `(SELECT sum(q.idf * coalesce(p.tfs[array_position(p.terms, q.tid)], 0) * ${K1 + 1}
                        / (coalesce(p.tfs[array_position(p.terms, q.tid)], 0) + ${norm}))
             FROM unnest($1::int[], $2::float8[]) q(tid, idf))`,
    all: `p.terms @> $1::int[]`,
    any: `p.terms && $1::int[]`,
  },
}
const org = `($3::int IS NULL OR p.org_id = $3)`
function sql(path, l) {
  const { table, score, all, any } = L[l]
  const top = `ORDER BY score DESC, p.id LIMIT ${K}`
  switch (path) {
    case 'global':
      return `SELECT p.id, ${score} AS score FROM ${table} p WHERE ${all} AND ${org} AND $4::int[] IS NOT NULL ${top}`
    case 'cap':
      return `SELECT p.id, ${score} AS score
              FROM (SELECT * FROM ${table} p WHERE ${all} AND ${org} AND $4::int[] IS NOT NULL LIMIT ${CAP}) p ${top}`
    case 'stage2':
      return `SELECT p.id, ${score} AS score FROM ${table} p
              WHERE p.resource_id = ANY($4::int[]) AND ${any} AND ${org} ${top}`
    case 'hot':
      return `SELECT p.id, ${score} AS score FROM ${table} p
              WHERE p.id IN (SELECT id FROM hot_posting WHERE lexeme = ANY($1::text[]))
                AND ${all} AND ${org} AND $4::int[] IS NOT NULL ${top}`
  }
}

async function run(path, l, q) {
  const terms = l === 'ids' ? q.tids : q.lexemes
  const t = performance.now()
  try {
    const { rows } = await c.query(sql(path, l), [terms, q.idfs, q.org, q.cands])
    return { ms: performance.now() - t, rows }
  } catch (e) {
    if (e.code === '57014') return { ms: Infinity, rows: null }
    throw e
  }
}

const recall = (got, want) =>
  !got || !want
    ? undefined
    : want.length
      ? got.filter((r) => want.some((w) => w.id === r.id)).length / want.length
      : 1
const same = (a, b) =>
  !a || !b ? undefined : a.map((r) => r.id).join() === b.map((r) => r.id).join() ? 1 : 0

const runs = [
  ['global', 'tsv'],
  ['global', 'ids'],
  ['cap', 'tsv'],
  ['cap', 'ids'],
  ['stage2', 'tsv'],
  ['stage2', 'ids'],
  ...(hasHot ? [['hot', 'tsv']] : []),
].filter(([, l]) => l === 'tsv' || hasIds)

const results = []
for (const type of TYPES) {
  for (let i = 0; i < PER_TYPE; i++) {
    const q = makeQuery(type)
    const r = { type, lexemes: q.lexemes }
    const out = {}
    for (const [path, l] of runs) {
      out[`${path}.${l}`] = await run(path, l, q)
      r[`${path}.${l}`] = out[`${path}.${l}`].ms
    }
    r['ids = tsv (global)'] = same(out['global.ids']?.rows, out['global.tsv']?.rows)
    r['ids = tsv (stage2)'] = same(out['stage2.ids']?.rows, out['stage2.tsv']?.rows)
    r['cap recall'] = recall(out['cap.tsv'].rows, out['global.tsv'].rows)
    if (hasHot) r['hot recall'] = recall(out['hot.tsv'].rows, out['global.tsv'].rows)
    results.push(r)
    process.stdout.write('.')
  }
  process.stdout.write(` ${type}\n`)
}

const fmt = (ms) =>
  ms === Infinity ? 'timeout' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
const mean = (xs) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : '-')
console.table(
  TYPES.map((type) => {
    const rs = results.filter((r) => r.type === type)
    const col = (k) => rs.map((r) => r[k]).filter((v) => v !== undefined)
    const row = { type }
    for (const [path, l] of runs) {
      const xs = col(`${path}.${l}`)
      row[`${path}.${l}`] = `${fmt(percentile(xs, 50))} / ${fmt(percentile(xs, 95))}`
    }
    for (const k of ['ids = tsv (global)', 'ids = tsv (stage2)', 'cap recall', 'hot recall'])
      if (col(k).length) row[k] = mean(col(k))
    return row
  })
)
console.log('cells: p50 / p95')
writeFileSync(
  new URL(`./results-bench-${Date.now()}.json`, import.meta.url),
  JSON.stringify({ stats, results }, null, 2)
)
await c.end()
