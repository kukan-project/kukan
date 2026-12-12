// Real passages for the size and layout measurements: every content chunk in
// the local index, cut into --chars passages, analysed with Lindera (normal)
// and the kuromoji_analyzer filter chain, stored as tsvector with positions.
//
//   SPIKE_DATABASE_URL=.../spike_real node spike/adr-061/real.mjs [--chars 1500]
import { filterTerms, loadLindera } from './analysis.mjs'
import { arg, connect, timed } from './lib.mjs'

const OS = process.env.SPIKE_OPENSEARCH_URL ?? 'http://127.0.0.1:9200'
const CHARS = arg('chars', 1500)
const tokenize = loadLindera('normal')

const quote = (lex) => `'${lex.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
/** Terms → tsvector literal; positions capped as PostgreSQL caps them. */
function toTsvector(terms) {
  const at = new Map()
  terms.forEach((t, i) => {
    const ps = at.get(t) ?? at.set(t, []).get(t)
    if (ps.length < 255) ps.push(Math.min(i + 1, 16383))
  })
  return [...at].map(([t, ps]) => `${quote(t)}:${ps.join(',')}`).join(' ')
}

const c = await connect()
await c.query(`
  DROP TABLE IF EXISTS passage, term_df, corpus_stats, hot_posting, term, passage_ids;
  CREATE TABLE passage (
    id bigint PRIMARY KEY,
    resource_id int NOT NULL,
    org_id int NOT NULL,
    dl int NOT NULL,
    body text NOT NULL,
    tsv tsvector NOT NULL
  );`)

const resources = new Map()
let id = 0
let chars = 0
async function* chunks() {
  let res = await fetch(`${OS}/kukan-search/_search?scroll=2m`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      size: 50,
      _source: ['extractedText', 'resourceId'],
      query: { term: { join_field: 'content' } },
    }),
  }).then((r) => r.json())
  while (res.hits.hits.length) {
    yield* res.hits.hits
    res = await fetch(`${OS}/_search/scroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scroll: '2m', scroll_id: res._scroll_id }),
    }).then((r) => r.json())
  }
}

await timed('analyse and load', async () => {
  for await (const h of chunks()) {
    // NUL is not valid in a PostgreSQL text value.
    const text = (h._source.extractedText ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim()
    const rid =
      resources.get(h._source.resourceId) ??
      resources.set(h._source.resourceId, resources.size).get(h._source.resourceId)
    const ids = []
    const dls = []
    const bodies = []
    const tsvs = []
    for (let i = 0; i < text.length;) {
      // Never cut between the halves of a surrogate pair.
      let end = Math.min(i + CHARS, text.length)
      if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end++
      const body = text.slice(i, end).toWellFormed() // lone surrogates in the source too
      i = end
      const terms = filterTerms(tokenize(body))
      if (!terms.length) continue
      ids.push(id++)
      dls.push(terms.length)
      bodies.push(body)
      tsvs.push(toTsvector(terms))
      chars += body.length
    }
    if (!ids.length) continue
    await c.query(
      `INSERT INTO passage (id, resource_id, org_id, dl, body, tsv)
       SELECT i, $2, $2 % 200, d, b, t::tsvector
       FROM unnest($1::bigint[], $3::int[], $4::text[], $5::text[]) AS x(i, d, b, t)`,
      [ids, rid, dls, bodies, tsvs]
    )
    process.stdout.write(`\r  ${id.toLocaleString()} passages, ${resources.size} resources   `)
  }
  process.stdout.write('\n')
})
console.log(`${id} passages, ${(chars / 1e6).toFixed(1)}M chars`)

await timed('GIN index', () => c.query(`CREATE INDEX passage_tsv ON passage USING gin (tsv)`))
await timed('analyze', () => c.query(`VACUUM ANALYZE passage`))
await timed('df table', () =>
  c.query(`
    CREATE TABLE term_df AS SELECT u.lexeme, count(*)::int AS df FROM passage p, unnest(p.tsv) u GROUP BY u.lexeme;
    ALTER TABLE term_df ADD PRIMARY KEY (lexeme);
    CREATE TABLE corpus_stats AS SELECT count(*)::bigint AS n, avg(dl)::float8 AS avgdl FROM passage;`)
)
await c.end()
