// Impact-ordered lists for frequent terms only. The idf-free part of BM25 —
// tf (k1 + 1) / (tf + k1 (1 - b + b dl / avgdl)) — is fixed per (term, passage),
// so each frequent term keeps its top passages, and a query of common words
// reads those lists instead of scoring every match. Rare terms need no list:
// their GIN posting list is already short.
//
//   node spike/adr-061/build-hot.mjs [--df 0.01] [--top 2000]
import { arg, connect, timed } from './lib.mjs'

const DF = arg('df', 0.01)
const TOP = arg('top', 2000)
const K1 = 1.2
const B = 0.75

const c = await connect()
await c.query(`SET work_mem = '1GB'`)
await c.query(`DROP TABLE IF EXISTS hot_posting`)
await timed(`hot postings (df >= ${DF}, top ${TOP})`, () =>
  c.query(`
    CREATE TABLE hot_posting AS
    WITH hot AS (
      SELECT lexeme FROM term_df, corpus_stats WHERE df >= ${DF} * n
    ), scored AS (
      SELECT u.lexeme, p.id,
             array_length(u.positions, 1) * ${K1 + 1}
               / (array_length(u.positions, 1) + ${K1} * (1 - ${B} + ${B} * p.dl / s.avgdl)) AS impact
      FROM passage p CROSS JOIN corpus_stats s, unnest(p.tsv) u
      WHERE u.lexeme IN (SELECT lexeme FROM hot)
    ), ranked AS (
      SELECT lexeme, id, impact,
             row_number() OVER (PARTITION BY lexeme ORDER BY impact DESC, id) AS rn
      FROM scored
    )
    SELECT lexeme, impact::float4 AS impact, id FROM ranked WHERE rn <= ${TOP};
    ALTER TABLE hot_posting ADD PRIMARY KEY (lexeme, impact, id);
    ANALYZE hot_posting;
  `)
)
const { rows } = await c.query(`
  SELECT count(DISTINCT lexeme) AS hot_terms, count(*) AS postings,
         pg_size_pretty(pg_total_relation_size('hot_posting')) AS size
  FROM hot_posting`)
console.table(rows)
await c.end()
