// Analyzer choice for ADR-061 decision 1: which Node analyzer reproduces the
// terms OpenSearch's kuromoji_analyzer indexes today? Passages are cut from the
// local index's extracted text; each candidate applies the same filter chain
// (baseform, part-of-speech stoptags, ja_prefix, lowercase) and is compared to
// `_analyze` as a bag of terms.
//
//   node spike/adr-061/analyzer.mjs [--samples 300] [--chars 1500] [--seed 1]
//   node spike/adr-061/analyzer.mjs --mem kuromoji|lindera   (one dictionary, RSS after load)
import { execFileSync } from 'node:child_process'
import { filterTerms, loadKuromoji, loadLindera } from './analysis.mjs'
import { arg } from './lib.mjs'
const OS = process.env.SPIKE_OPENSEARCH_URL ?? 'http://127.0.0.1:9200'
const INDEX = 'kukan-search'

if (process.argv.includes('--mem')) {
  const which = arg('mem', 'kuromoji')
  const before = process.memoryUsage().rss
  const tok = which === 'kuromoji' ? await loadKuromoji() : loadLindera('normal')
  tok('東京都の人口統計を調べた')
  globalThis.gc?.()
  const m = process.memoryUsage()
  console.log(
    JSON.stringify({
      which,
      rssMB: Math.round(m.rss / 2 ** 20),
      deltaMB: Math.round((m.rss - before) / 2 ** 20),
      heapMB: Math.round(m.heapUsed / 2 ** 20),
      externalMB: Math.round((m.external + m.arrayBuffers) / 2 ** 20),
    })
  )
  process.exit(0)
}

const SAMPLES = arg('samples', 300)
const CHARS = arg('chars', 1500)
let seed = arg('seed', 1)
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31
  return seed / 2 ** 31
}

async function os(path, body) {
  const r = await fetch(`${OS}/${INDEX}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
  return r.json()
}

const hits = (
  await os('_search', {
    size: SAMPLES,
    _source: ['extractedText', 'resourceId'],
    query: {
      function_score: {
        query: { term: { join_field: 'content' } },
        random_score: { seed: arg('seed', 1), field: '_seq_no' },
      },
    },
  })
).hits.hits
const passages = []
for (const h of hits) {
  const text = (h._source.extractedText ?? '').replace(/\s+/g, ' ').trim()
  if (text.length < 300) continue
  const start = Math.floor(rand() * Math.max(1, text.length - CHARS))
  passages.push(text.slice(start, start + CHARS))
}
console.log(`${passages.length} passages of up to ${CHARS} chars from ${hits.length} chunks`)

const reference = []
for (const text of passages) {
  const { tokens } = await os('_analyze', { analyzer: 'kuromoji_analyzer', text })
  reference.push(tokens.map((t) => t.token))
}

const bag = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map())
function compare(name, analyse) {
  let overlap = 0
  let refTotal = 0
  let candTotal = 0
  let exact = 0
  const refOnly = new Map()
  const candOnly = new Map()
  const t = performance.now()
  const outputs = passages.map(analyse)
  const ms = performance.now() - t
  outputs.forEach((cand, i) => {
    const r = bag(reference[i])
    const c = bag(cand)
    let o = 0
    for (const [term, n] of r) o += Math.min(n, c.get(term) ?? 0)
    for (const [term, n] of r)
      if ((c.get(term) ?? 0) < n)
        refOnly.set(term, (refOnly.get(term) ?? 0) + n - (c.get(term) ?? 0))
    for (const [term, n] of c)
      if ((r.get(term) ?? 0) < n)
        candOnly.set(term, (candOnly.get(term) ?? 0) + n - (r.get(term) ?? 0))
    overlap += o
    refTotal += reference[i].length
    candTotal += cand.length
    if (o === reference[i].length && o === cand.length) exact++
  })
  const top = (m) =>
    [...m]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([k, v]) => `${k}×${v}`)
      .join(' ')
  const chars = passages.reduce((a, p) => a + p.length, 0)
  return {
    summary: {
      analyzer: name,
      recall: (overlap / refTotal).toFixed(3),
      precision: (overlap / candTotal).toFixed(3),
      'exact passages': `${exact}/${passages.length}`,
      'chars/s': Math.round(chars / (ms / 1000)).toLocaleString(),
    },
    diff: `${name}\n  missing: ${top(refOnly)}\n  extra:   ${top(candOnly)}`,
  }
}

const kuro = await loadKuromoji()
const normal = loadLindera('normal')
const decompose = loadLindera('decompose')
const filtered = (tok) => (text) => filterTerms(tok(text))
// OpenSearch's search mode keeps the compound next to its parts
// (discard_compound_token: false); emulate it as decompose ∪ normal.
const both = (text) => {
  const d = filterTerms(decompose(text))
  const n = filterTerms(normal(text))
  const extra = bag(n)
  for (const [term, k] of bag(d)) extra.set(term, Math.max(0, (extra.get(term) ?? 0) - k))
  return [...d, ...[...extra].flatMap(([term, k]) => Array(k).fill(term))]
}
const rows = [
  compare('kuromoji.js (normal only)', filtered(kuro)),
  compare('lindera normal', filtered(normal)),
  compare('lindera decompose', filtered(decompose)),
  compare('lindera decompose ∪ normal', both),
]
console.table(rows.map((r) => r.summary))
for (const r of rows) console.log(r.diff)

for (const which of ['kuromoji', 'lindera']) {
  const out = execFileSync(process.execPath, [
    '--expose-gc',
    new URL(import.meta.url).pathname,
    '--mem',
    which,
  ])
  console.log(out.toString().trim())
}
