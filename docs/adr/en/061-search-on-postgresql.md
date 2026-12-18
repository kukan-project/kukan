# ADR-061: Move search to PostgreSQL (run dataset and resource search alongside, measure, and retire OpenSearch if it passes)

## Status

**Proposed — measure pass/fail in stage 1 (dataset and resource search running alongside on PostgreSQL) before deciding on retirement** — 2026-10-05

Revised 2026-10-10: the passage index for document text (passages stored in a table and found across
everything by BM25 and embeddings) is no longer a premise. The relevant part of a document is found by
finding resources first, then looking inside their text (Decisions §4 and §5).

Revised 2026-12-11: words are now held in three tables with different jobs (a dataset's set of words, a
section's words with its place in the artifact, and the score-ordered top for frequent words), and the
unit of the text index changed from the whole document to a section bounded by headings (Decision §2).
A section row is itself the second stage's window, so scoring windows on the spot after the move is no
longer needed (Decision §4). Section embeddings are not built in the first move, but the row has a place
for them (Decision §5). A stage 0, measured on Aurora, precedes stage 1 (Stages and pass criteria).

2026-12-12: stage 0 passes with conditions, and the work moves on to stage 1 (Stage 0, verdict).

2026-12-13: revised to match stage 1's implementation spec (`docs/specs/en/phase-search-postgresql.md`):
how a section's address is held, where and when stage 1 writes (Stage 1), and how document length is
counted (Open issues).

2026-12-14: tabular sections changed from one per profile line to lines gathered into sections at line
breaks (Decision §2).

2026-12-17: stage 1 is put on hold. Attempts to make section search fast in SQL alone (precomputed score
bounds, per-term arrays, a two-stage narrowing) could not beat today's route on queries with frequent
words. The PostgreSQL extension pg_textsearch (a BM25 index with Block-Max WAND), on the other hand,
returned the top sections 10 to 40 times faster. With metadata and resources held as per-term contribution
tables and the three rankings merged by Fagin's TA, dataset ranking stayed identical to today's scoring
and ran 2 to 6 times faster (75,000 synthetic datasets). On the golden set the top 10 did not change.
pg_textsearch needs PostgreSQL 17 or later, and on Aurora it is available only in the version 19 preview.
Stage 1's implementation (`@kukan/text-analysis`, the search tables, `engine=postgres`) is therefore taken
out of develop and kept on the branch `archive/pg-search-sql`. When Aurora PostgreSQL 19 is generally
available, stage 1 is rebuilt on pg_textsearch. The analyser, layer 1 (a dataset's set of words) and the
scoring formula are expected to carry over; layers 2 and 3 (a section's words, and the score-ordered top
for frequent words) give way to pg_textsearch's index.

Keyword search moves from OpenSearch to PostgreSQL. Japanese morphological analysis is done in the
application. Words are replaced by IDs from a dictionary table and held as arrays of term IDs and term
frequencies, with a built-in GIN index. Ranking is BM25 written in SQL. Nothing depends on an extension
(PGroonga, BM25 extensions), so RDS, Aurora and Docker Compose run the same configuration. Once a BM25
index reaches general availability on managed PostgreSQL (Context §4), our own BM25 can be replaced by
it, so the term arrays stay a derived artifact that can be rebuilt from the originals.

The move **starts by running dataset and resource search on PostgreSQL alongside, and comparing it with
today's OpenSearch on the golden set**. If it passes, search switches over and OpenSearch is retired. If it
fails, OpenSearch stays for keyword search (see Stages and pass criteria).

Before stage 1, the analyser, the way words are stored and the scale were measured (Preliminary
measurements). The motive for the move is cost, the consistency machinery and operations, not freedom in
Japanese analysis: analysis can move into the application with OpenSearch kept (Options §A').

If accepted, this supersedes ADR-009 and replaces the OpenSearch-dependent parts of ADR-021 and ADR-025.

## Context

### 1. What OpenSearch does today

- Japanese analysis with kuromoji. Base forms, part-of-speech removal, prefix removal (`ja_prefix`),
  stopwords, request boilerplate (`ja_request_words`) and pronouns (`ja_pronoun`), applied differently on the index side and the
  query side
- A parent-child index (ADR-025). Datasets are parents; resource metadata and text chunks are children.
  Datasets are ranked by the maximum `has_child` score, and `inner_hits` returns up to 100 matched resources
- Highlights. Dataset and resource metadata are highlighted with the search; text is fetched lazily after display
- Facets. The format facet is counted from a children aggregation
- Text is indexed in 64KB chunks (ADR-021; lowered from the original 500KB)

Some of it already lives outside OpenSearch:

- Vectors are in pgvector (ADR-034, ADR-054). The fusion of BM25 and vectors (RRF) happens in the service
  layer and does not depend on the backend
- `PostgresSearchAdapter` always runs, for the dashboard and for vector search (ADR-013). It already has
  the filters, facets and visibility checks. Only the text matching is ILIKE + pg_trgm (ADR-009)

### 2. The cost of being outside

- **Fixed cost.** Depending on scale, a t3.small.search, an m6g.large.search, or two m6g.xlarge.search
  (Multi-AZ) run all the time. Compose needs a container with a 2GB heap
- **Consistency machinery.** Because the index is outside the database, the following were built and are maintained:
  - pending flags and a job that applies them in batches (`sync-search-docs`, `doc_sync_due_at`)
  - a sync lock and CAS for resource documents
  - rebuilding the index and swapping the alias when the analysis changes
    (`analysisStale` / `reanalyseIndex` / `pendingRepair`)
  - returning 503 when it is down
- **Deploy compatibility.** A mapping change either can be added to the live index or needs a rebuild, and
  every release has to check which

ADR-058 moved the job queue to PostgreSQL and removed SQS. Search is the last piece of infrastructure
that keeps state outside the database.

### 3. What RAG adds

There is a plan to let resident-facing RAG and external AI (MCP) retrieve the parts that support an
answer, with citations. Two of the things it needs are easier to build outside OpenSearch:

- **Filtering on extended metadata each site defines.** Document kind, comment or inspection periods,
  target neighbourhoods, and so on. On OpenSearch, the shared domain's mapping grows with every site's
  fields, and each change to a field means rebuilding the index
- **Query expansion at search time from a synonym and place-name dictionary.** A dictionary update must not
  require rebuilding the index. Search-time synonyms on AWS OpenSearch need custom packages to be
  distributed and reloaded, which does not suit per-site operation

In environments without AI (including closed networks) there are no vectors, so **keyword search quality
is RAG quality**.

Finding the relevant part of a document can itself be built without waiting for the move. It is enough to
find resources, pick the matching parts of their text, and cite them on the artifact (`text.ndjson.zst`,
with pages and headings) (Decision §4). Earlier, the first subject of the move was a passage index stored in
a table and searched across everything by BM25 and embeddings; that is no longer a premise (Decision §5).

### 4. Constraints on the PostgreSQL side

- **RDS and Aurora PostgreSQL 16 and 17 offer neither PGroonga nor any BM25 extension (pg_search,
  pg_textsearch, vchord_bm25).** pg_bigm is the only one aimed at Japanese (AWS extension list as of
  2026-12). pgvector is 0.8.2, so filtered HNSW (iterative scan) is available
- **A BM25 index is on its way to managed PostgreSQL.** The Aurora PostgreSQL 19 preview (2026-12-08,
  preview environment only) includes pg_textsearch, and Google's Cloud SQL and AlloyDB offer it in preview
  on PostgreSQL 17 and later. Azure has none. No general-availability date is known for any of them. This
  ADR's own BM25 (Decisions §2–§4) is a bridge until then, and the term arrays stay a derived artifact
  rebuilt from the originals (artifacts and metadata). Whether pg_textsearch accepts pre-segmented words is
  unconfirmed (Open issues)
- Built-in full-text search does not segment Japanese. The `to_tsvector` parser treats a run of
  Japanese without spaces as one word
- A `tsvector` is capped at 1MB, and positions stop at 16,383. A whole document or a large chunk put in
  as is comes close to the cap
- `ts_rank` / `ts_rank_cd` have no IDF. A word found in every document weighs the same as a rare one
- There is no way to take one word's term frequency (tf) out of a `tsvector`. Scoring BM25 means
  unpacking the `tsvector` on every row, which is slow (Preliminary measurements)
- `ts_headline` re-segments the text with its own parser, so its boundaries do not match words segmented
  in the application
- Counting df with `ts_stat` used up 16GB of memory at 5 million rows (Preliminary measurements)
- **There is no efficient way to take the BM25 top k.** Lucene uses block-max WAND to take only the top
  results even when hundreds of thousands match. A GIN index only answers whether a row contains the
  words, so ranking by BM25 means rescoring every candidate
- **Aurora reads are not the development machine's reads.** A page outside the buffer cache comes from
  storage over the network (milliseconds), and the cache size follows the ACU (1 ACU = 2GiB). The
  preliminary measurements are figures with the data in the container's 16GB and the host's page cache
  (62GB), so at a scale where the working set exceeds the ACU's buffer, the path that reads candidate rows
  from TOAST is exposed to this difference. Stage 0 measures on Aurora

### 5. Expected scale

Sites with hundreds of thousands of resources are expected. Assume half of 300,000 resources are
documents with text.

| What                                           | Rows                  | Size                   |
| ---------------------------------------------- | --------------------- | ---------------------- |
| Metadata (datasets and resources)              | hundreds of thousands | hundreds of MB         |
| Dataset word sets and GIN index (layer 1)      | about 75,000          | table 3.2GB, GIN 1.8GB |
| Section-level term-ID arrays and GIN (layer 2) | 3–6 million           | table 10GB, GIN 6.2GB  |
| Score-ordered table (layer 3)                  | about 40 million      | 3.6GB with its index   |
| Resource embeddings (ADR-054)                  | about 300,000         | under 1GB              |

Rows assume 150,000 documents with 20–40 sections each. Sizes are measured on synthetic data (150,000
resources, 75,000 datasets, 4.58 million sections); real words co-occur more and a row has fewer distinct
words, so real sizes are smaller (Preliminary measurements).

Metadata search is small for PostgreSQL even at this scale. The problem is **searches with only common
words** ("計画", "令和6年度", …). Even at document level 90% of resources match, and scoring every match
takes seconds (Preliminary measurements). Layer 1 counts which datasets match, layer 3 supplies the
candidate sections, and layer 2 scores only the candidates (Decisions §2 and §4).

Tabular files (CSV and so on) take a large part of today's text index. In the local index, 71% of the
text bytes were tabular, and 67% of the term dictionary was words made of digits only. Tables are indexed
by their table profile, not their contents (ADR-063).

## Options considered

### A) Keep OpenSearch

The current analysis and scoring carry over. In exchange, the extended-metadata mappings and synonym
distribution get built for OpenSearch, and the fixed cost and the consistency machinery in Context §2 remain.

Finding the relevant part of a document (Decision §4) can be built on either backend, so it does not weigh
in this comparison.

Before the revision, an option was also compared in which passages were OpenSearch documents holding both
text and vector. With no passage embeddings (Decision §5), it was dropped from the comparison.

### A') Move only the analysis into the application and keep OpenSearch — the fallback on failure

Words segmented by Lindera go into OpenSearch fields with the `whitespace` analyser. Swapping the
dictionary, user dictionaries and search-time synonym expansion (widening the query to an OR in the
application) all come with this form too. With no index-side analysis, highlighting moves into the
application, but so it does under D.

So freedom in Japanese analysis is not a reason to retire OpenSearch. The reasons are the fixed cost, the
consistency machinery in Context §2, and the operation of per-site FGAC (ADR-069) and mapping
compatibility. If stage 1 fails, this is the form to fall back to (If it fails).

### B) PGroonga

It has morphological analysis (TokenMecab), highlighting and query expansion (`pgroonga_query_expand`).
But it is not available on RDS or Aurora (the reason ADR-009 rejected it). Using it everywhere means
running PostgreSQL ourselves and rebuilding backup, PITR and failover (ADR-037). Using it on-premises
only leaves three search implementations: OpenSearch, PGroonga and ILIKE.

### C) Build on pg_bigm

It works on RDS and Aurora and is language-independent. But with no morphological boundaries it finds
partial matches across word boundaries at the cost of matches that mean nothing as words ("京都" inside
"東京都"). One-character searches cannot use the index, and it has no IDF. Compose would need a database
image with pg_bigm (why ADR-009 rejected it as a middle layer). It stays as a possible supplement for
partial matches (Open issues).

### D) Analyse in the application and search with term-ID arrays and our own BM25 — adopted (proposed)

No extension is needed, and every environment behaves the same; it even runs without pgvector (environments
without AI). With the analyser and dictionary (IPADIC) matched to today's kuromoji, the current analysis
rules carry over. IDF and highlighting have to be built by us, and their quality and speed decide whether
this works. That is why it goes in measured stages.

The three jobs OpenSearch does inside one query — filtering and aggregation (parent documents and doc
values), scoring (child documents and `score_mode: max`), and cutting off candidates (block-max WAND) —
are held in separate tables on PostgreSQL (Decision §2). Squeezing the three into one type (`tsvector`)
is part of why that form was slow.

The first idea was to put the segmented words into the built-in `tsvector`. The preliminary measurements
changed that to replacing words with IDs from a dictionary table and holding arrays of term IDs and
frequencies. What `tsvector` offers is its integration with built-in parsing, highlighting and phrase
search, and Japanese uses none of them once analysis moves to the application. What remains is its
weakness: taking a tf out means unpacking the value on every row (Decision §2).

## Decision (proposed)

### 1. Analysis happens in the application

- A Node morphological analyser segments both the indexed text and the query. During the move the
  dictionary is IPADIC, matching today's kuromoji. **Matching kuromoji is so that the golden-set comparison
  with today's OpenSearch, run alongside, does not mix a dictionary change with the storage change; it is
  not a decision to stay on kuromoji or IPADIC.** After the switch, the first improvement is a dictionary
  change (Open issues; Lindera swaps the dictionary alone)
- The rules carry over from today's analysis: base forms, part-of-speech removal, `ja_prefix`, and on the
  query side only `ja_pronoun`, `ja_stop` (metadata only) and `ja_request_words`. `ja_pronoun` was added to
  both engines after stage 1: it drops a question's pronouns, like the「どこ」of「どこにありますか」, by part of
  speech (`名詞-代名詞`), so that natural-sentence queries miss less
- **The analyser is Lindera (the wasm build).** In the preliminary measurements it matched today's
  kuromoji output at least as closely as kuromoji.js, and took half the memory after loading its
  dictionary. kuromoji.js has not been updated since 2017
- OpenSearch's search mode emits a compound together with its parts. Lindera reproduces this by merging
  its decompose and normal output (99.8% agreement). The remaining differences are that IPADIC lacks
  "令和" (added through a user dictionary) and how compounds are split (Open issues)
- The speed advantage holds for normal alone, which ran 3.6 times faster. The adopted decompose ∪ normal
  analyses twice and runs at 131,000 characters a second, about the same as kuromoji.js. Lindera is chosen
  for agreement, memory and maintenance, not speed
- The web task also loads the dictionary, for query analysis and highlighting (+165MB RSS)
- The wasm build is chosen because it has no native binary, so it is not hit by the worker image's
  `--no-optional` dropping platform binaries (which happened with DuckDB and sharp). It was confirmed to run
  on `node:24-alpine`. The `.wasm` with its dictionary is 17.7MB and loads in about 0.3 s
- In the worker, analysis for indexing runs in the heavy-work child process (ADR-059), so it does not
  weigh on the main process's memory
- Next.js standalone output can leave the `.wasm` behind. Name it in `serverExternalPackages` or
  `outputFileTracingIncludes`, and keep a test that analysis runs in the web image

### 2. Words are held in a dictionary table and three tables with different jobs

Words are replaced by IDs from a dictionary table and held as arrays of term IDs and frequencies, in
three tables with different jobs: the counterparts of OpenSearch's parent documents (filtering and
aggregation), child documents (scoring) and posting lists (candidates).

```sql
CREATE TABLE search_term (id int PRIMARY KEY, lexeme text NOT NULL UNIQUE);

-- Layer 1: one row per dataset. Decides which datasets match, counts and aggregates them
CREATE TABLE package_search (
  package_id uuid PRIMARY KEY,
  term_set int4[] NOT NULL,           -- union of term IDs across metadata, resources and text (no tf, ascending)
  meta_terms int4[] NOT NULL,         -- metadata term IDs with the field folded in (Decision §3)
  meta_tfs int2[] NOT NULL, meta_dl int2[] NOT NULL,
  org_id uuid, license_id text, groups text[], tags text[], formats text[],
  extras_pairs text[], vocab_meanings text[], area_roots text[], area_places text[],
  private bool NOT NULL, state text NOT NULL
);
CREATE INDEX ON package_search USING gin (term_set);

-- Layer 2: one row per index unit (section) of text. Scores, and returns the relevant part
CREATE TABLE content_unit (
  id bigint PRIMARY KEY,
  resource_id uuid NOT NULL, package_id uuid NOT NULL, version int NOT NULL,
  seq int NOT NULL,                   -- order within the document
  page_from int, page_to int, heading text, block_from int, block_to int,  -- place in the artifact
  dl int2 NOT NULL, terms int4[] NOT NULL, tfs int2[] NOT NULL,
  embedding halfvec                   -- NULL in the first move (Decision §5)
);
CREATE INDEX ON content_unit USING gin (terms);
CREATE INDEX ON content_unit (resource_id, seq);
CREATE INDEX ON content_unit (package_id);
-- keep the arrays in the row (compressed if they do not fit): one heap page per candidate read
ALTER TABLE content_unit ALTER COLUMN terms SET STORAGE MAIN, ALTER COLUMN tfs SET STORAGE MAIN;

-- Layer 3: frequent words only, each word's sections in score order. Supplies candidates
CREATE TABLE unit_term_top (
  term_id int NOT NULL, unit_id bigint NOT NULL, resource_id uuid NOT NULL,
  impact float4 NOT NULL              -- tf / (tf + k1 × (1 − b + b × dl / avgdl)): the score without idf
);
CREATE INDEX ON unit_term_top (term_id, impact DESC) INCLUDE (unit_id, resource_id);
```

**Layer 1 (a dataset's set of words and its facet columns).**

- Datasets holding every query word are found with `term_set @> <term IDs>`. The array `@>` is answered by
  the GIN index **without a recheck**, so the matching set comes out without reading the arrays from TOAST.
  The count is the number of matching rows; facets are counted in one pass over their facet columns. This
  is the closest form to OpenSearch's aggregation over doc values
- **Statements on this table run under `SET LOCAL enable_seqscan = off`.** The planner does not cost the
  reading of TOAST, so for a common word it picks a seq scan and expands every row's array, 100× slower
  (1.8 s on synthetic data; 17 ms as a GIN bitmap). JIT is off too: the disabled seq scan's cost (10^10)
  carries a statement past the JIT threshold, and the fused statement spent 0.8 s of 0.9 s compiling (stage 1's
  synthetic data)
- Relaxing the word count (`minWords`) counts each word's `@>` on the same table
- **No btree index on the facet columns.** For a search filtered by organisation the planner takes it and
  rechecks `term_set @>` on the heap, expanding the 42KB array per remaining row (1.2 s for 350 rows on
  Aurora with synthetic data; 20 ms by the GIN index alone). A filter-only listing without query words is
  served by a scan of the main heap (12MB on synthetic data). The filter values can also be put into
  `term_set` as pseudo-words (`org:<id>`) so that one GIN index answers everything
- It is one-to-one with OpenSearch's parent document (`DatasetDoc`), so what `bulkIndexPackages` assembles
  today is written to the row as it stands. Facet columns are denormalised here and updated in the same
  transaction as their source
- Resource metadata (name, description, summary, columns) gets columns of the same shape (term IDs, tf,
  per-field lengths) on the `resource` row. No separate table

**Layer 2 (a section's words and its place).**

- The unit of the text index is a section cut at heading boundaries, at most 4,000 characters and at
  least 400 (small sections are merged with their neighbours). Documents without headings are cut by page;
  text formats at line breaks. Tabular files are sectioned by their profile (ADR-063), not their contents:
  its lines (value lines and free-text sentences) are gathered into sections at line breaks, as text
  formats are. One section per line would give a table with tens of thousands of name values tens of
  thousands of sections (a document has 20–40), and sections of ten or so words would tend to rank above
  document sections under BM25's length normalisation
- In every format a section ends at a line break. A line is cut inside only where it alone exceeds the
  upper limit
- Three reasons for sections. BM25's length normalisation over a whole document sinks a word that occurs
  once in a long annual report (today's 64KB chunks catch it). Rows are small (about 2KB on synthetic data),
  so reading candidate rows is cheap even on Aurora. A row is the size of a citation, so **the row is
  itself the second stage's window** (Decision §4)
- Finer sections mean that requiring every word inside one section drops material whose words are spread
  across sections. So **AND is decided on layer 1, and scoring on layer 2 is OR (the sum of the matched
  words' scores)**. It reads "every word is somewhere in the dataset; rank by the best-matching section",
  close to today's `has_child` (`score_mode: max`) combined with `cross_fields` (`operator: and`). The
  metadata and resource scores count only where every word is in those fields, as today (in stage 1's
  evaluation, metadata scored on some of the words sank the searches for a table's values; the
  implementation spec §7.1). The words scored with OR leave out stop words: a word in nearly every section
  would make a match of every section holding it alone
- `terms` and `tfs` use `STORAGE MAIN`, keeping them in the row. Under the default (`EXTENDED`) a row of
  about 2KB goes to TOAST, and reading one candidate touches four pages, heap and TOAST (on synthetic data
  heap 6.3GB + TOAST 3.9GB; with `MAIN`, 9.8GB + 0). Reading candidate rows is this shape's main cost, so
  the pages are kept few
- A row carries its place on the artifact (`text.ndjson.zst`): pages, heading and block range. Since a
  section can end inside a block, the block range is held as pairs of block position and character position
  within the block (implementation spec §4.4). The text
  itself is not held in the database: the Interpret artifact is the source for documents, the version's
  file for text formats. Stage 2 replaces today's 64KB chunks with this table
- Positions are not kept: neither BM25 nor AND needs them. A phrase search with `"..."` takes candidates by
  AND of its words in the first stage, and is checked against the section's text in the second (normalised
  with NFKC, ignoring spaces between Japanese characters). A resource with no section containing the
  phrase is dropped from the results
- The `embedding` column is unused in the first move. When section embeddings are decided on (Decision
  §5), they go here without another table

**Layer 3 (the score-ordered table).**

- Only words with df above a threshold keep their top sections in score order, 1,000 or 1% of the word's
  df, whichever is more, **with a cap per resource (about 3)**. With sections as the unit, one
  glossary-like document could fill a word's top and starve the dataset candidates. Rare words take all
  their matches through layer 2's GIN index
- Layer 3's rows alone are not enough as candidates. Each word's top leans to different sections, and a
  section that is top for none of the words but high for all together is lost (recall@20 of 0.35 for two
  words on synthetic data; Preliminary measurements). So **the sections holding every query word** are
  added as candidates through layer 2's GIN index (`terms @> <query words>`). Their number is estimated
  from the product of the dfs (n × Π df/n), and they are left out only above a cap (50,000 sections on
  synthetic data). Only searches made solely of words present in over a tenth of all sections exceed it,
  and there the order is approximate (recall@20 0.82; the top 20's scores sum to 0.99 of the exact order's)
- **On the candidates path, every section of the top 100 datasets by their metadata and resource scores is
  also scored.** Layer 3 is ordered by section score, so it need not hold sections of the datasets that rank
  high by dataset score (the weighted sum of metadata, resource and section). For one common term, tens of
  datasets tie on the metadata score at the top, and their order is set by the section score; but only a few
  of them have sections among the candidates, and the rest get a section score of 0 (on the synthetic data,
  ties of 50–85 datasets, 1–5 of them with candidate sections, recall@20 0.38). Scoring the top 100 fully gave
  1.00, at p50 233 → 272 ms and p95 369 → 376 ms locally; recall and time for two and three terms, and for
  a common term with a mid one (CM), barely changed (on 20 CM queries the top 20 stayed the same, at
  +0–60 ms each). It is not exact: it misses a dataset below the 100th that a section score lifts into the
  top 20. The exact form, which bounds the fully scored datasets by the sections' upper bound, was rejected:
  for two and three terms it widened to nearly every match and took 5–30 s
- AND and the filters are checked on the candidates by building the matching set once from layer 1's GIN
  index (`WITH m AS MATERIALIZED`) and semi-joining the candidates to it. Looking a candidate's dataset
  up in layer 1 expands the 42KB array from TOAST per candidate (140,000 pages for 10,000 candidates on
  synthetic data; 1,500 pages for the set built once)
- Words below the threshold match at most that many rows, so scoring all of them from layer 2's arrays
  fits. The threshold is decided in stage 0 (5,000 in the preliminary measurements on synthetic data)

**Common.**

- Document-level dl exceeds int2; a section's fits. tf stays int2, capped at 32,767. BM25's tf term
  saturates with k1, so the cap barely changes the score
- New words are added to the dictionary with `INSERT … ON CONFLICT DO NOTHING` after sorting them
  (unsorted, concurrent inserts wait on each other). An ID never changes once assigned
- Array elements cannot carry foreign keys, so words leave the dictionary only in a full rebuild
- The built-in GIN operator class is enough: intarray's `gin__int_ops` had the same size and speed.
  `fastupdate` is turned off: the worker writes in batches, so the pending list gains nothing, and its
  clean-up would land on search latency
- One site is one database (ADR-041), so the dictionary and df are per site as they stand
- All three tables are derived artifacts rebuilt from the originals (artifacts and metadata). When a BM25
  index reaches managed PostgreSQL (Context §4), layer 2's arrays and layer 3 can be replaced by it

Holding words as `tsvector` was rejected on the preliminary measurements. On real data a row was 3.3 times
larger and scoring common words was about 25 times slower. Keeping the `tsvector` out of TOAST made it less than
10% faster: the difference comes from unpacking the `tsvector` to find a word. One row per whole document (the
2026-10-10 revision) gave way to sections on two counts: length normalisation and row size.

### 3. Ranking is BM25 written in SQL, matched to Lucene's computation

- The formula follows Lucene's BM25: idf is `ln(1 + (N − df + 0.5) / (df + 0.5))`, and the tf part is
  `tf / (tf + k1 × (1 − b + b × dl / avgdl))`
- df is counted in periodic batches (`unnest` with `GROUP BY`; not `ts_stat`). A few new documents barely
  move IDF. Lucene too counts deleted documents in df until segments are merged
- Metadata keeps df and average length per field. Today's `cross_fields` raises each word's df to the
  maximum across fields before computing idf, and takes the field with the highest score as that word's
  score. This is reproduced in SQL. The field is folded into the term ID (`term ID × 8 + field number`),
  with a single GIN index
- The reproduction is checked by taking per-word, per-field breakdowns from today's OpenSearch `_explain`
  and comparing them with the SQL values. Lucene stores document length as a one-byte norm, so the dl in
  `_explain` is the rounded value; the comparison either reproduces the same rounding in SQL or allows for
  the difference
- **Scoring every match to take the top is not used for searches with only common words.** Even at
  document level a common word matches 90% of resources, and scoring them all took 5–9 s. Scoring only the
  first matches drops recall to 0.09 and is not usable either. Layer 3's score-ordered table takes these
  searches (Decision §4)
- **A search takes layer 1's count first, then chooses its path.** When few datasets match (a filter by
  organisation or extended metadata), every section of those datasets is scored from layer 2. When many match, candidates come from layer 3. Layer 3 holds the top across
  everything, so after a filter it can leave almost no candidates (on synthetic data, candidates gave
  recall@20 of 0.40–0.63 for searches filtered by organisation; scoring everything gives 1.00). A search
  holding a rare word is also faster scoring everything when few datasets match. The path is chosen from
  layer 1's count, never from the words. The threshold is not the count itself but **the count times the
  average number of sections (an estimate of the sections to read)**: up to 30,000 sections, every match is
  scored; above that, candidates are (a search matching 1,700 datasets scored 50,000 sections and took 16 s
  on 2 ACU). On the candidate path, the section lookup is pinned to the primary key (the planner could
  choose a plan that joins from the matching datasets' side, 6–10 s cold on Aurora). `LATERAL` alone does
  not pin it: PostgreSQL 16 flattens `LATERAL (SELECT * FROM t WHERE ...)` into an ordinary join, giving
  the same plan as a plain `JOIN` (checked locally on PostgreSQL 16). `OFFSET 0` in the subquery stops the
  flattening. **The scored candidates are materialised once, then semi-joined to the matching set.** Joined
  per candidate, the planner badly underestimated the matching set (from layer 1's GIN condition: 323 rows
  for 29,538) and chose to read the whole set for each candidate. The time grew with matches × candidates,
  and a CM query on the synthetic data (30,000 matches, 7,000 candidate sections) took 16.8 s (0.36 s
  materialised; CM's p95 went from 9.0 s to 570 ms)

### 4. The relevant part of a document is found by finding resources, then looking inside their text

Search runs in two stages. The first finds resources; the second takes the relevant parts from the
candidates' text.

**First stage: find resources.** The candidates are the union of:

- metadata BM25 (layer 1's `meta_terms` and the `resource` columns)
- resource embeddings (ADR-054)
- BM25 over the text's sections (layer 2). A dataset's score is the maximum over its sections

Section BM25 cannot score every match for common words. Each word's top sections are read from layer 3
(Decision §2) and the sections holding every query word are added through layer 2's GIN index as
candidates; rare words take all their matches through layer 2's GIN index. Only
the candidate sections are scored exactly from layer 2's arrays, AND (Decision §2) and the filters are
checked on layer 1, and each dataset takes its maximum.

- In the document-level preliminary measurements every query shape stayed within 200 ms at p95, with
  recall@20 of 0.96 or more against exact scoring. With sections, candidates drawn per word more easily
  miss a section that is top for none of the words but high for all together. The synthetic figures are in
  Preliminary measurements (the three-layer shape): with candidates from each word's top alone, recall@20
  fell to 0.24–0.35 for two or three words; adding the sections holding every word brought it to
  0.82–1.00. The cost is the reading of the candidate sections' rows and grows with their number
- When a resource is added or its version replaced, its rows for frequent words are computed with the
  current avgdl and added in the same transaction as the source data; deletion removes them. This keeps a
  new resource from staying out of the candidates until the next rebuild (Decision §6). A word may hold
  more than 1,000 rows in between
- Deletions and version swaps remove rows, so a word can fall below its target (max(1,000, 1% of df)). A
  word whose df newly crosses 5,000 has no layer 3 rows yet. A periodic job rebuilds only these two kinds
  of word from layer 2 (words below their target, and words over the threshold with no rows). Every other
  word is only trimmed to its target
- **When many words need rebuilding, the worker builds them reading layer 2 once.** Built in SQL, each
  group of words reads nearly all of layer 2 and re-sorts its section-word pairs (about 1.8 billion for
  150,000 synthetic resources). After a full rebuild nearly every frequent word needs it, and a statement of
  1,000 words took 36 minutes, about 23 hours expected for 37,000 words. A prototype in which the worker
  reads layer 2 once in resource order, holding each resource's top 3 and each word's top in heaps over
  typed arrays, scored in 134 s (reading via `COPY ... (FORMAT binary)` included), took about 15 minutes
  with the writes, and peaked at 565 MB RSS (with the 350 MB of heaps held as one group). Its rows matched
  the SQL's, apart from sections that swap places on equal scores. Capping the heaps and splitting the words
  into groups, one read per group, fits it in a small worker (1,024 MB): implemented, with the heaps in 3 groups of 128 MB, it took 23 minutes with
  the statistics' recount and peaked at 641 MB RSS. The daily refill, with few words
  and so few sections to read, stays in SQL (implementation spec §6.2)
- Reading once leaves time between the start of the read and the write, so it does not fit in one snapshot
  as the SQL's single statement does. The write replaces only the rows of the sections read, and keeps
  those of sections not read (written during the read, or by a run still writing when it began). The
  sections read are kept as a bit per ID: an ID is taken before its run commits, so the ID's size cannot
  tell them apart. A section removed meanwhile falls out as the write joins layer 2
- At search time, only words with layer 3 rows are treated as frequent. A word without rows is looked up
  in full through layer 2's GIN, like a rare word. Such a word has usually only just crossed a df of
  5,000, so about 5,000 sections are read, near the threshold and the same cost as a rare word there. df
  is computed periodically, though, so when a bulk import takes a word from 4,000 sections to 30,000, more
  sections may be read until the refill. Nothing is missed, and after the refill the word is back on the
  layer 3 path. A
  word below its target still has rows, so it stays on the layer 3 path with slightly fewer candidates
  until the rebuild
- Recomputing scores for a changed avgdl updates every row, so it is done only when avgdl has moved by a
  few per cent or more
- Candidates starving under a filter is handled by choosing the path from layer 1's count (Decision §3).
  Filtering by visibility keeps layer 3, since almost all resources are public

Without AI there are no resource embeddings, so only metadata BM25 and section BM25 remain.

With the vector leg in the same database, the fusion (RRF) is one statement: the BM25 top N and the vector
top N as CTEs, joined with `FULL OUTER JOIN` under the RRF formula, then joined to layer 1's rows. With a
single candidate set, the filters (visibility, organisation, extended metadata, vocabulary, area) apply
once, and "a vector hit that fails the filter" or "one leg stale because the index lags" cannot happen
by construction. Facets are counted exactly over the fused set. Today's fusion window (50) reflects the
round trip to OpenSearch and the `mget`; in one database a window of 200 costs about the same. With both
scores in SQL, fusions other than rank fusion (a linear blend of scores, re-ranking BM25 candidates by
cosine) can be compared on the same evaluation harness.

**Second stage: take the relevant parts from the text.** From the candidates' text, the matching parts are
picked as windows (about 1,000–2,000 characters). Windows are not stored in a table.

How they are returned is the same on either backend:

- For a document (PDF, Office), a window is taken on its artifact (`text.ndjson.zst`) along heading and
  page boundaries. For a text format, it is taken on the version's file along line breaks
- Results are capped per resource and returned with their neighbouring windows within a character budget.
  Every window carries its citation (document name, page, heading, URL, version)
- Visibility is filtered in the first stage. Before the move the index lags behind writes, so candidates
  are checked again against visibility in the database, and text made private is not returned. An artifact
  is fixed by its version, so once a version is replaced the old version's text is not returned

How the parts are picked differs before and after the move.

**Before the move (OpenSearch): picked by the highlighter.** Text chunks are indexed with
`index_options: 'offsets'`, so the inverted index holds each word's character positions. Today's text
highlights on the search results page use them to cut fragments without re-analysing the chunk.

- The candidates' text chunks are queried with the search words, and highlight fragments are taken in
  score order, with `fragment_size` set to the window size and `number_of_fragments` to a few. Fragments are
  scored by the BM25-style formula of Lucene's unified highlighter
- Each fragment's string is found in the artifact (or the version's file for a text format) and widened
  into a window along heading and page boundaries. Chunks are built from the artifact's block lines in
  order, so the block (page, heading) a fragment sits in can be determined
- Both the index and the query go through kuromoji, so base forms and the rest are absorbed as in today's
  search. The text is not re-analysed, so the cost hardly grows with the document's size
- Chunk (64KB) boundaries fall at line breaks. A part that straddles a boundary is joined when widened into a window

It can be built with the first stage still on today's OpenSearch, so it goes in ahead of the move.

**After the move (PostgreSQL): the section row is the window.** The candidates' sections are read from
layer 2 (`resource_id = ANY(candidates) AND terms && query`) and scored with the first stage's formula,
giving the top sections. The row's place opens the artifact, and the section's text is returned. The text
is not re-analysed, so there is no analysis cost; how much of the artifact is read depends on where the
section sits (below).

- df and avgdl are the statistics over all sections (layer 2), so the first and second stages give the
  same score
- The artifact is read as a zstd stream from the start, so later sections cost more to reach. Compressed
  sizes on real data are 4 KB at p50, 106 KB at p99 and 6.5 MB at most. The second stage in the prior
  measurements timed only the SQL, not the artifact read. Stage 1 measures returning a late section of a
  long PDF; if it exceeds 500 ms, the artifact is written as one zstd frame per block and layer 2 rows hold
  the byte offset
- Text highlights on the search results page are added in the application by segmenting only the displayed
  section's text with the same analyser (Lindera). At query time only the query and the displayed sections
  are analysed
- The path considered in the 2026-10-10 revision, cutting and analysing windows on the spot (seconds for a
  300-page document), is no longer needed

Tabular files (CSV and so on) do not have their contents cut into windows. They are indexed through a
"table profile": column names, the values of categorical columns, the ranges of numeric columns, and the
text of free-text columns (ADR-063). In the second stage, the free-text sentences in the profile's artifact
are each treated as one window, citing the row number (ADR-063 Decision §8). Row contents are read
with `query_resource` (ADR-032).

Layer 2's term IDs and layer 3 also serve word-based similar-resource search:
take the 20–30 words with the highest tf × idf in the source resource and run section BM25 on their
OR (the counterpart of OpenSearch's `more_like_this`). It works without AI, can show the shared words as
the reason, and finds the same material in another year or version. It can be fused by RRF with embedding
similarity (ADR-034 open issue 6).

### 5. Section embeddings are not built in the first move

Embeddings stay per resource (ADR-054) for the move. Section embeddings (`content_unit.embedding`) are
decided after it, on the part-level evaluation. Building them then takes a worker job that fills the
column, an HNSW index, and one query adding the vector leg to the second stage: no table rebuild and no
reprocessing of artifacts.

They are left out of the first move because the move passes or fails on the keyword side, and embeddings
are another variable. They also add memory and usage cost, so the dimension is better chosen on a
database that has settled on the keyword side.

Why section embeddings are expected to pay: the 2026-10-10 revision left them out because "an external
LLM can rephrase and search again", but that is a workaround paid in round trips and tokens on every
query, unavailable without AI, and the first try of MCP's `search_passages` is the experience.

- Today's resource embedding is made from the summary (the first part), so later pages are not in the
  vector space. The keyword side holds the whole text; only the vector side sees the beginning
- A vector's value is catching paraphrase with no shared words, which is exactly what happens between a
  resident's question and an administrative document
- With an embedding on the section row, the second stage becomes "section BM25 × section cosine under
  RRF", and the citation (page, heading) comes from the row's place

Size becomes a question of dimension, not of whether. At the scale in Context §5 (4.5 million sections),
halfvec 1024 is about 9GB, 20GB-class with HNSW; 256 dimensions (a model that can shorten by Matryoshka)
is 2.3GB, around 5GB with HNSW, which fits 8 ACU. A medium site (500,000 sections) fits 1024 dimensions in
about 2GB. Embedding usage at 1,000 tokens a section is around 500 dollars once at large scale and 50 at
medium. Only documents (tables use the ADR-063 profile) and only sites with AI configured.

- Check that filtered searches do not lose results (pgvector 0.8's iterative scan is available on RDS and Aurora)
- Binary quantisation (the `bit` type with Hamming distance) to take candidates, re-ranked at full
  precision, is measured if fewer dimensions are not enough

### 6. Search columns are written in the same transaction as their source

Visibility changes, deletions and version replacements reach the search columns at once. After
retirement, the consistency machinery in Context §2 goes.

What goes is the machinery for the delay between a write and the index. The following remains or is new:

- **Periodic statistics.** df, avgdl and the scores in the score-ordered table (Decisions §3 and §4). A
  delay only moves rankings slightly; it never shows what should be hidden
- **Switching dictionary versions.** The reanalysis below, the counterpart of today's `reanalyseIndex` and
  alias switch

Compared with OpenSearch, what goes is the pending flags and the batch job that applies them, the sync
lock and CAS, and the 503 when the engine is down. Consequences (cost) and the comparison with A on
failure count this net.

Reanalysis remains. Analysis runs in the application (Lindera), so a change of rules or dictionary is not
a recomputation inside the database: the worker reads the text (artifacts and version files) and the
metadata, analyses them again and rewrites the term IDs. The measured speed was about 310,000 characters a
second on one thread (analysis and loading) with normal alone, about 6 hours at the scale in Context §5.
The adopted decompose ∪ normal analyses at 131,000 characters a second, so one thread would take over 14
hours. Running in parallel brings it within a night.

- Each row records the dictionary version it was analysed with. Queries are analysed with the version
  currently in force
- A dictionary change raises the version, and the worker reanalyses rows in place. No new tables are built
  alongside and switched when complete: a dictionary changes once a year if that, what misses while versions
  are mixed is only words whose segmentation changed, and a rerun recovers it, so holding the tables twice
  is not worth its complexity
- A user-dictionary change ("令和", place names and so on) reanalyses only the documents containing the
  changed words

### 7. Extended metadata and dictionaries are built on PostgreSQL only

Filtering on extended metadata and query expansion from the synonym and place-name dictionary are not
built on OpenSearch. If stage 1 fails and OpenSearch stays, the filters are combined as candidate
narrowing on the database side.

### 8. The database takes the load

- Rate limits on MCP and the public search API are a precondition for retirement
- Search queries carry a `statement_timeout`. At some scales, search moves to a reader
- Reading artifacts in the second stage and analysing displayed sections for highlights use the web
  task's CPU and memory. The number of sections one search reads is capped
- Search code runs in the web process (Hono inside Next.js). On Lambda Web Functions (ADR-068), the
  memory that holds the analyser's dictionary (+165MB) is set explicitly, and the wasm load (0.3 s) on a
  cold start is accepted
- Where Aurora is billed as standard (per I/O), stage 0 counts the I/Os a search makes and works out the
  net against I/O-Optimized

## Stages and pass criteria

### Stage 0: measure the three-layer shape on Aurora

The preliminary measurements ran on the development machine with the data in the host's page cache
(Preliminary measurements). On Aurora
the buffer cache follows the ACU, and a page outside it is read over the network (Context §4). This
difference is what could change the verdict, so before implementing, the synthetic data (150,000
resources, `spike/adr-061/units.mjs`) is loaded into a temporary Aurora Serverless v2 cluster (0.5–8 ACU)
and measured. The cluster is deleted afterwards.

- At 2 ACU (medium's ceiling) and 8 ACU (large's ceiling), cold (just after scaling down) and warm p95 for
  each path: count, facets, scoring from candidates, the second stage, and fusion
- I/O counts under standard billing, and the net against I/O-Optimized
- The time of a full rebuild (GIN, df, layer 3)
- Lindera's wasm started on a Lambda Web Function (memory set) and on ECS at scale small (512MB): cold
  start and RSS

The bar is the same as stage 1 (p95 within 500 ms on the paths used, recall@20 of 0.9 or more, a rebuild
within a night). If it does not pass at 8 ACU, the move switches to A' (Options), taking only the freedom
in Japanese analysis.

**Result (2026-12-12, 150,000 resources, 8 ACU; Preliminary measurements, On Aurora).** Warm, the paths
meet the bar except two or three common words together (p95 0.5–0.9 s); recall and the rebuild time meet
it. Cold takes 1–10 s and does not. Aurora reads a page synchronously in 0.3–0.5 ms, so the speed of the
paths that read candidate sections' rows is decided by whether the working set sits in the buffer cache,
and the synthetic data's 24GB does not fit 8 ACU. Setting PostgreSQL against OpenSearch on cost at large
needs the working set of real data (smaller than synthetic) and an index on the vector side (HNSW).
On 2 ACU (medium) loaded with medium-sized data (30,000 resources, 5GB), warm stays within the bar except
scoring from candidates for C (p95 960 ms) and scoring every match for CM (1.1 s), and cold takes 1–6 s.
2 ACU is bounded by CPU (about one vCPU) rather than I/O, and four parallel clients run nearly in series.
With the same 5GB on 8 ACU, cold and warm no longer differ and every path stays within p95 500 ms except
scoring from candidates for C (561 ms) and fusion (681 ms). **Whether the working set fits the buffer cache
of an affordable ACU decides the outcome.** Estimated from real data, 150,000 resources come to about 10GB,
40% of the synthetic data, which nearly fits 8 ACU (next paragraph).

**Starting the analyzer (2026-12-12, local Docker, `spike/adr-061/coldstart.mjs`).** In a fresh process,
loading Lindera's wasm, building the dictionary and finishing the first analysis took 0.27 s without a CPU
limit, 1.2 s at 0.25 vCPU (ECS small) and 0.55 s at 0.5 vCPU (medium), almost all of it building the
dictionary. RSS grows by the dictionary, +140MB (47MB to 187MB), whatever the CPU limit. Analysing 800
characters takes 1 ms. Small's web (512MB) can already exceed its limit on one heavy query, so carrying the
dictionary means giving web 1024MB. The 1.2 s is paid once when a task starts; built before the health check, it never reaches a search. A
Lambda Web Function environment has 2 vCPUs and 2GB (measured for ADR-068), so memory is ample. Building the
dictionary is single-threaded, so creating an environment should gain 0.3–0.5 s (one arm64 core; an
estimate). The build starts in the background at startup, and pages without a search do not wait for it.
It is measured in stage 1 together with Next.js's own start.

**Sizes on real data (2026-12-12, `spike/adr-061/real-units.mjs`).** The text artifacts of two open-data catalogues
(9,714 resources, 300 million characters, mostly Excel sheets and PDFs) were cut into
sections by the Decision §2 rule and built into layers 1 and 2 with the same analysis. Per resource,
against the synthetic data:

| Per resource               | Real | Synthetic |
| -------------------------- | ---- | --------- |
| Sections                   | 11.1 | 30.5      |
| Distinct words per section | 254  | 397       |
| Layer 2 table              | 16KB | 69KB      |
| Layer 2 GIN                | 20KB | 45KB      |
| Layer 1 (table and GIN)    | 16KB | 35KB      |

Scaled to 150,000 resources: layer 2's table 2.4GB, its GIN 3.0GB, layer 1 2.4GB, layer 3 about 1.3GB if it
follows the number of sections, and the vectors' table and HNSW index 0.8GB (measured on the synthetic
150,000; the top 200 take 25 ms, against 0.3 s scanning everything), **about 10GB in all, 40% of the
synthetic 24GB**. That nearly fits 8 ACU (16GB of memory, about three quarters of it shared buffers); 10 ACU
leaves room. The data holds 1.9 million distinct words, most of them numbers from tables; leaving numbers
out of the words would shrink the GIN index and layer 1 further. Resources without documents (CSV and
the like) do not enter layer 2, so counting all 150,000 as documents overestimates; a site of long PDFs,
on the other hand, has more sections per resource.

**Verdict (2026-12-12): a pass with conditions; stage 1 goes ahead.** No switch to A'. Of the bar, recall
(1.00 except 0.82 for two common words) and the rebuild time (99 minutes for 150,000 resources) are met.
p95 500 ms is met, when the working set fits the buffer cache, by every path except scoring from candidates
for a one-word search (561 ms) and fusion (681 ms); when it does not fit, cold misses it. Estimated from
real data, the working set is 40% of the synthetic one and nearly fits 8 ACU even at 150,000 documents. The
work goes ahead on the premise that stage 1's pass criteria (Stage 1) confirm the following:

- On real data from an environment with thick text, the working set fits the planned ACU (or the
  instance's memory)
- On real data, searches of several common words reach recall@20 of 0.9 or more
- Scoring from candidates for a one-word search and fusion stay within p95 500 ms on real data with an
  HNSW index on the vectors

If any of these turns out not to hold, whether to switch to A' (analysis moved to the application,
OpenSearch kept) is decided again at that point

### Stage 1: run dataset and resource search on PostgreSQL alongside

The search columns and tables start being written, only on sites chosen for measurement (the environment
variable `PG_SEARCH_PARALLEL`): written on every site, they would first fill small databases without much
text. Metadata is written at the same moment as today's search document sync; writing in the same
transaction as the source (§Decision 6) comes in stage 2, when the sync machinery goes. Writing with the
sync keeps the moment visibility takes effect the same as OpenSearch's, so the parallel comparison is
fair (implementation spec §5.1). Responses to
users stay on OpenSearch; the PostgreSQL search is called only from evaluation and measurement. The
baseline is today's OpenSearch itself, so no separate index is built for the comparison.

The pass criteria are:

- **Quality.** The golden set's overall must be within 3 points of today's OpenSearch, measured **with and
  without AI**
- **Quality of parts.** On `pnpm eval:passages` (part-level evaluation: whether the right part is among
  the top k), today's setup (OpenSearch first stage and highlighter) is compared with the PostgreSQL setup
  (first stage and section rows), and must also be within 3 points. First-stage misses (how often
  the resource holding the right part is among the candidates) are recorded separately. Misses are recorded as first-stage misses, second-stage
  ranking, or mismatched words, as input for revisiting Decision §5
- **Metadata scores.** Brought close to today's OpenSearch by comparison with `_explain` (Decision §3).
  Text scores move from 64KB chunks to sections, so they do not match; whether the difference is
  acceptable is judged on the golden set
- **Speed.** Every path actually used must be within 500 ms at p95. Dataset search is measured with counts
  and facets included. Measure on real data from an environment with thick text and on synthetic data
  (150,000 resources). The approximate top path (layer 3) must reach recall@20 of 0.9 or more against
  exact scoring; if it falls short, the count per word is raised. Passage search is timed up to returning
  the text read from the artifact, with the first stage's results as candidates and including a late
  section of a long PDF (Decision §4; stage 0's stage 2 drew its candidates at random). For scoring from
  candidates, take `EXPLAIN` under the CM conditions and check that the section lookup is an Index Scan on
  the primary key (Decision §3; the Aurora rerun in the prior measurements predates `OFFSET 0` and used a
  different set of queries)
- **Counts and facets.** Today's OpenSearch aggregates facets over every match. Layer 1 counts them
  (Decision §2). A common word matches 90% of datasets, so the speed is checked on synthetic data
  (Preliminary measurements). If it does not fit, the count is cut off at 10,000 as OpenSearch does (the
  `relation: gte` handling already exists)
- **Re-measuring on real data.** The paths in Decisions §2–§4, and values such as the top 1,000, the
  threshold and the count at which the path switches, are estimates from synthetic data. Real words
  co-occur, and a section's distinct words differ (Preliminary measurements). Re-measure each path and
  layer 3's recall on real data from an environment with thick text
- **Section boundaries.** Look at the size distribution of sections on real data — documents without
  headings, documents with too many, free text in tables — and set the upper and lower bounds
- **Rebuild.** A full rebuild (analysis, GIN index, df, layer 3) must finish overnight (8 hours)
- Measure how database size and memory grow, and work out the net cost per scale

### Stage 2: switch over and retire OpenSearch

Responses to users switch to the PostgreSQL search, and the following go:

- the OpenSearch adapter
- the CDK domain and the Compose service
- the consistency jobs and pending flags
- `SEARCH_TYPE`

With no environment difference left, the search adapter boundary is also removed, following ADR-005.

### If it fails

The expected main causes of failure are two:

- keyword search quality without AI
- the speed of searches with only common words, and of counting hits and facets

Both touch PostgreSQL's weakest points, and failure is treated as a quite possible outcome. In that case
OpenSearch stays for keyword search, with only the analysis moved into the application (A'). Extended
metadata and dictionaries are built on the database side as in Decision §7, and the second stage (the
relevant parts of documents) keeps its pre-move form (the OpenSearch highlighter). When a BM25 index reaches
general availability on RDS and Aurora (Context §4), this is evaluated again.

The verdict covers every scale at once. Keeping OpenSearch only for large sites would leave two search
implementations, against ADR-005, so it is not an option.

## Preliminary measurements

The analyser, the way words are stored and the scale were measured under the pre-revision premise of
passages stored in a table. The harness is in `spike/adr-061/`. This section is the record of the figures;
raw results are not committed.

The analyser, word storage and first-stage (document-level) figures are the grounds for the current
decisions. The figures for searching passages across everything are kept as the grounds for rejecting
that path.

The environment was a dedicated PostgreSQL 16 container (16GB memory, `shared_buffers` 4GB) on a
development machine (WSL2, 62GB memory), with one query at a time. The disk is WSL2's virtual disk,
backed by a SATA HDD. Warm figures are with the data in the container's buffers or the host's page cache;
cold figures are the HDD's. These are not figures for RDS / Aurora storage or for heavy concurrent
access.

### Analyser

276 passages of 1,500 characters were cut from the text in the local index and compared with OpenSearch's
`kuromoji_analyzer` output as multisets of words.

| Analyser                   | Recall | Precision | Speed (chars/s) | RSS after loading the dictionary |
| -------------------------- | -----: | --------: | --------------: | -------------------------------: |
| kuromoji.js (normal only)  |  0.991 |     0.996 |         116,000 |                           +330MB |
| Lindera normal             |  0.991 |     0.996 |         417,000 |                           +165MB |
| Lindera decompose ∪ normal |  0.998 |     0.995 |         131,000 |                           +165MB |

### Storing words (real data)

All text in the local index (233 million characters, 426 resources) was cut into 155,841 passages of
1,500 characters. A search for one common word (median 26,745 matching rows) scored every match and took
the top 10.

| Layout                           | Per row | Search columns |  GIN | p50 / p95       | Per scored row |
| -------------------------------- | ------: | -------------: | ---: | --------------- | -------------: |
| `tsvector`                       |  2,327B |          346MB | 79MB | 1,014 / 1,250ms |         36.5µs |
| `tsvector` (`STORAGE PLAIN`)     |       — |          381MB | 86MB | 950 / 1,175ms   |         33.1µs |
| Term-ID and tf arrays            |    710B |          106MB | 74MB | 41 / 50ms       |          1.5µs |
| Term-ID and tf arrays (intarray) |       — |              — | 74MB | 41 / 52ms       |          1.5µs |

The top 10 matched across layouts. The dictionary held 510,000 words, 67% of them digits only (from
tabular text). Analysis and loading ran at about 310,000 characters a second on one thread.

### Searching passages across everything (5 million synthetic rows, rejected)

Words follow a Zipf distribution (500,000 words), with 200–600 words per passage.

| Item                 | `tsvector`                  | Term-ID and tf arrays  |
| -------------------- | --------------------------- | ---------------------- |
| Table (heap + TOAST) | 23GB                        | 8.3GB                  |
| GIN                  | 4.2GB (built in 1,803 s)    | 5.7GB (built in 771 s) |
| Counting df          | `ts_stat` ran out of memory | 222 s                  |

Search p50 / p95 (10 queries per shape). C is a common word (df 5–40%), M mid-frequency (0.2–2%), R rare
(0.002–0.02%). The two right-hand columns score only 20 candidate resources (about 600 passages).

| Shape | Global, `tsvector` | Global, term IDs | Within candidates, `tsvector` | Within candidates, term IDs |
| ----- | ------------------ | ---------------- | ----------------------------- | --------------------------- |
| C     | all timed out      | 17.8s / timeout  | 91 / 99ms                     | 13 / 21ms                   |
| CC    | 12.9s / timeout    | 3.1s / 12.7s     | 88 / 124ms                    | 19 / 22ms                   |
| CCC   | 1.5s / 8.0s        | 378ms / 1.9s     | 91 / 105ms                    | 22 / 23ms                   |
| CM    | 898ms / 2.5s       | 215 / 579ms      | 75 / 92ms                     | 19 / 21ms                   |
| CR    | 22 / 38ms          | 10 / 17ms        | 80 / 99ms                     | 18 / 20ms                   |
| R     | 132 / 162ms        | 32 / 42ms        | 73 / 95ms                     | 3 / 5ms                     |

The timeout was 30 s. Scoring only the first 5,000 matches reached recall@10 of 0.09 for CC.

Scoring within candidates was over stored words. After the move, the second stage in Decision §4 scores
layer 2's rows as they stand, so these figures apply directly.

### First stage (synthetic data, 166,700 resources)

The 5 million passages were grouped 30 to a resource, each with document-level term IDs and frequencies.
A resource averaged 6,111 distinct words and 25.8KB a row (2,470 words and 11KB on real data). The table was
4.3GB and the GIN index 3.7GB.

| Shape | Matching resources (median) | Arrays, score every match | Score-ordered table, top 1,000 per word | recall@20 |
| ----- | --------------------------: | ------------------------- | --------------------------------------- | --------: |
| C     |                     147,665 | 5.4s / 5.5s               | 41 / 189ms                              |      1.00 |
| CC    |                     156,897 | 7.2s / 7.4s               | 99 / 120ms                              |      1.00 |
| CCC   |                     119,360 | 8.8s / 9.2s               | 171 / 184ms                             |      0.96 |
| CM    |                      21,985 | 1.2s / 2.9s               | 78 / 90ms                               |      1.00 |
| CR    |                         709 | 62 / 78ms                 | 38 / 73ms                               |      1.00 |

Built for every word and every row, the score-ordered table had 1.02 billion rows (42GB table, 30GB index).
This path reads only each word's top 1,000, and rare words are served by the GIN index on the arrays, so
only words with df above 1,000 keep their top 1,000: about 150 million rows (15%) on synthetic data. With the
top 200 per word, recall@20 for CCC was 0.62.

This document-level form gave way to the section-level three-layer shape on two counts, length
normalisation and row size (Decision §2).

### The three-layer shape (synthetic data, 150,000 resources, 2026-12)

`units.mjs` generates section-level synthetic data directly: 150,000 resources (two per dataset, 75,000
datasets), 30 sections per resource on average, 700 words per section (397 distinct), a vocabulary of
500,000, half of the words drawn from a resource-local vocabulary. `bench-units.mjs` takes p50 / p95 per
path and dataset-level recall@20 against exact scoring (every section of a matching dataset that holds any
query word, scored). The query shapes are those of the first stage (C: words in 5–40% of sections, M:
0.2–2%, R: 0.002–0.02%; org filters by one of 200 organisations). Ten of each, k = 20.

| Table                    | Rows                                            | Size                                                       |
| ------------------------ | ----------------------------------------------- | ---------------------------------------------------------- |
| Layer 1 `package_search` | 75,000                                          | table 3.2GB (10,000 distinct words, 42KB a row), GIN 1.8GB |
| Layer 2 `content_unit`   | 4.58 million                                    | table 10GB (2.1KB a row), GIN 6.2GB                        |
| Layer 3 `unit_term_top`  | 40.3 million (37,000 words with df above 5,000) | 3.6GB with its index                                       |

Building took 123 s for the sections, 1,150 s for layer 2's GIN, 149 s for df, 594 s for layer 1 and 320 s
for layer 3 (HDD). On Aurora Serverless v2 (8 ACU ceiling, loaded from a t4g.medium EC2 instance) it took
740 s for the sections, 2,011 s for the GIN, 445 s for df, 1,039 s for layer 1 and 1,680 s for layer 3,
99 minutes in all.

The first shape (layer 3 holding each word's top 1,000; candidates from layer 3 and rare words' GIN only)
showed three problems.

- Layer 1's count took 2–7 s for a common word. The planner chose a seq scan and expanded the 75,000 rows'
  arrays from TOAST (1,837 ms in `EXPLAIN`; 17 ms as a GIN bitmap with `enable_seqscan = off`). The
  planner does not cost the reading of TOAST
- With several common words, recall@20 of the candidates from layer 3 fell (C 1.00, CC 0.35, CCC 0.24,
  CM 0.77). Each word's top leans to different sections (for CC, the two words' top 1% shared one section),
  so a section high for all words together is missing. The document-level first stage had 1.00 because a
  document's tf is the sum over its sections, which correlates the words
- Scoring everything when a filter leaves few matches took 1.2–1.8 s (HDD; 20,000 sections of 300 matching
  datasets), while for a search holding a rare word the candidate path was faster (0.1–0.2 s, recall 1.00)

The revised shape (layer 1 under `enable_seqscan = off`, no btree on the facet columns; layer 3 holding
1,000 or 1% of df per word, whichever is more; the sections holding every query word added as candidates
through the GIN index, up to an estimate of 50,000; AND on the candidates by one layer-1 set and a
semi-join; layer 2's arrays under `STORAGE MAIN`; the path chosen by the count alone) gave the following.
Each path ran the same query twice in a row: the first is "cold" (whatever the cache held), the second
"warm". "Path" is the path chosen after the count (candidates, or scoring every match) and its time;
recall and the score ratio are that path's. The score ratio is the sum of the top 20's scores over the
exact order's.

| Shape | Matches (median) | Count     | Facets      | Candidates, cold | Candidates, warm | Every match, cold | Every match, warm | Exact        | Stage 2   | Fused        | Path, cold              | Path, warm  | recall@20 | Score ratio |
| ----- | ---------------: | --------- | ----------- | ---------------- | ---------------- | ----------------- | ----------------- | ------------ | --------- | ------------ | ----------------------- | ----------- | --------: | ----------: |
| C     |           68,388 | 13 / 16ms | 168 / 176ms | 168 / 483ms      | 38 / 97ms        |                   |                   | 10.5 / 21.1s | 48 / 70ms | 666ms / 3.0s | candidates 177 / 496ms  | 45 / 104ms  |      1.00 |        1.00 |
| CC    |           62,434 | 15 / 16ms | 152 / 167ms | 1.1 / 2.3s       | 467 / 966ms      |                   |                   | 25.4 / 30.3s | 11 / 21ms | 1.1 / 2.6s   | candidates 1.1 / 2.3s   | 475 / 973ms |      0.82 |        0.99 |
| CCC   |           57,892 | 15 / 19ms | 142 / 158ms | 653ms / 1.3s     | 275 / 474ms      |                   |                   | 33.4 / 38.6s | 14 / 17ms | 950ms / 1.5s | candidates 667ms / 1.3s | 284 / 482ms |      1.00 |        1.00 |
| CM    |            8,373 | 10 / 12ms | 23 / 49ms   | 389ms / 4.7s     | 80 / 552ms       |                   |                   | 11.7 / 15.5s | 17 / 71ms | 890ms / 4.1s | candidates 396ms / 4.7s | 84 / 555ms  |      1.00 |        1.00 |
| CR    |              322 | 8 / 9ms   | 2 / 3ms     | 185 / 368ms      | 33 / 51ms        | 502 / 979ms       | 119 / 180ms       | 1.6 / 1.9s   | 35 / 74ms | 606 / 636ms  | every match 509 / 986ms | 120 / 181ms |      1.00 |        1.00 |
| R     |              413 | 6 / 11ms  | 2 / 4ms     | 525 / 874ms      | 49 / 66ms        | 94 / 136ms        | 94 / 143ms        | 1.6 / 1.7s   | 4 / 9ms   | 600 / 622ms  | every match 96 / 147ms  | 94 / 144ms  |      1.00 |        1.00 |
| Corg  |              347 | 13 / 14ms | 7 / 9ms     | 113 / 308ms      | 17 / 37ms        | 370 / 397ms       | 67 / 84ms         | 1.0 / 1.2s   | 43 / 63ms | 291 / 309ms  | every match 384 / 410ms | 74 / 91ms   |      1.00 |           — |
| CCorg |              320 | 15 / 17ms | 10 / 10ms   | 238ms / 1.4s     | 58 / 161ms       | 257 / 286ms       | 104 / 118ms       | 1.1 / 1.5s   | 13 / 16ms | 352 / 663ms  | every match 273 / 299ms | 113 / 127ms |      1.00 |           — |

- Count and facets stayed within 200 ms even with 60,000 matches. Stage 2 stayed within 100 ms, but only as
  a reference: its candidate resources were drawn at random from all resources, so the org-filtered and
  rare-word shapes timed empty results with no match (the same holds for every stage 2 column in the table above and the tables
  below). Stage 1 measures it again with the first stage's results as candidates; the harness was fixed
  afterwards to take the first stage's (scoring from candidates) top resources
- recall@20 from candidates is 1.00 except CC's 0.82. The organisation-filtered shapes give 0.40–0.63
  from candidates and take scoring every match (recall 1.00). CC's loss comes from the pairs (4 of 10)
  whose sections holding both words were estimated at 170,000–230,000 and left out by the cap; their score
  ratio is 0.99. Many sections score nearly alike, and swaps in that order lower recall
- Scoring from candidates took p50 0.1–1.1 s and p95 0.4–4.7 s cold on the HDD, and p50 33–467 ms and p95
  51–966 ms warm. With AND checked by a layer-1 lookup per candidate and layer 2's arrays in TOAST, cold
  p50 was 0.4–4.6 s (`EXPLAIN` of a CM query with 10,000 candidates: 270,000 pages → 130,000 → 40,000).
  What remains is the random reads of the candidate sections' rows and the reading of the common words'
  GIN posting lists, which depend on how the page cache holds. OpenSearch scores on the posting lists;
  this shape reads a section's row (2KB, one page) per candidate. That is the shape's main cost, so the
  verdict on p95 500 ms is taken from Aurora's figures (stage 0)
- Fusion (scoring from candidates and a random vector's top 200 in one statement by RRF) took 0.3–1.1 s,
  and 0.6–1.1 s even warm. The vector side scans all 150,000 halfvec(1024) rows (as ADR-054 does today)

### On Aurora (stage 0, 150,000 resources, 8 ACU, 2026-12)

The same synthetic data was loaded into a temporary Aurora PostgreSQL 16.15 Serverless v2 cluster (0.5–8
ACU; 7.6–8.0 ACU during the runs) and `bench-units.mjs` was run from an EC2 instance (t4g.medium) in the
default VPC (`aurora.sh`, `ec2-run.sh`). Standard billing, `track_io_timing` on. Each path ran the same
query twice in a row: the first is "cold" (whatever the buffer cache held; the words differ per query, so
most of it is reads), the second "warm". Exact scoring takes minutes per query and was skipped; recall is
read from the local figures.

| Shape | Count (cold) | Facets      | Candidates, cold | Candidates, warm | Every match, cold | Every match, warm | Stage 2, cold | Fused         | Path, cold             | Path, warm  |
| ----- | ------------ | ----------- | ---------------- | ---------------- | ----------------- | ----------------- | ------------- | ------------- | ---------------------- | ----------- |
| C     | 23 / 88ms    | 244 / 256ms | 2.8 / 8.2s       | 46 / 114ms       |                   |                   | 148 / 224ms   | 753ms / 17.8s | candidates 2.8 / 8.3s  | 57 / 125ms  |
| CC    | 36 / 43ms    | 214 / 240ms | 5.8 / 7.9s       | 515 / 923ms      |                   |                   | 78 / 84ms     | 1.2 / 1.6s    | candidates 5.9 / 7.9s  | 530 / 935ms |
| CCC   | 50 / 63ms    | 201 / 224ms | 7.4 / 9.9s       | 357 / 542ms      |                   |                   | 76 / 81ms     | 1.0 / 1.2s    | candidates 7.5 / 9.9s  | 369 / 554ms |
| CM    | 22 / 27ms    | 33 / 67ms   | 3.1 / 8.1s       | 87 / 151ms       |                   |                   | 76 / 106ms    | 795 / 863ms   | candidates 3.1 / 8.1s  | 94 / 156ms  |
| CR    | 16 / 18ms    | 6 / 7ms     | 1.2 / 3.9s       | 27 / 49ms        | 3.6 / 4.5s        | 146 / 223ms       | 69 / 85ms     | 736 / 752ms   | every match 3.6 / 4.5s | 149 / 226ms |
| R     | 4 / 6ms      | 5 / 7ms     | 2.4 / 4.9s       | 33 / 62ms        | 95 / 150ms        | 94 / 149ms        | 23 / 32ms     | 746 / 762ms   | every match 98 / 152ms | 97 / 152ms  |
| Corg  | 21 / 24ms    | 12 / 13ms   | 893ms / 4.5s     | 25 / 44ms        | 2.3 / 2.6s        | 69 / 93ms         | 148 / 240ms   | 70 / 91ms     | every match 2.3 / 2.7s | 79 / 104ms  |
| CCorg | 35 / 42ms    | 13 / 14ms   | 3.3 / 5.7s       | 54 / 126ms       | 2.6 / 2.8s        | 125 / 155ms       | 69 / 116ms    | 101 / 173ms   | every match 2.6 / 2.9s | 136 / 166ms |

- **Warm, every path stays within p95 500 ms except CC (p95 923 ms) and CCC (542 ms).** Count, facets and
  stage 2 stay within 260 ms even cold (stage 2 is a reference value from random candidates; see above)
- **Cold takes 1–10 s**, short of the bar. By `EXPLAIN`'s I/O timings, a page read from Aurora storage
  takes 0.3–0.5 ms, and an index scan reads one page at a time, synchronously (PostgreSQL 16 on Aurora).
  A CM query with 10,000 candidates read 6,000 pages in 2.0 s; scoring every match for 300 datasets read
  5,400 pages in 2.5 s. CloudWatch showed a buffer cache hit ratio of 92–99% and 1,000–4,000 read IOPS
- The tables total about 24GB (layer 1 5GB, layer 2's table and GIN 16GB, layer 3 3.6GB), which does
  not fit 8 ACU (16GB of memory, about three quarters of it shared buffers). Holding it takes 16 ACU
  (about 1,760 dollars a month in Tokyo), more than OpenSearch's m6g.xlarge (240 dollars). **16 ACU is for
  the memory (32GB), not the CPU** (CPU is the limit only on 2 ACU). Serverless v2 bundles CPU and memory
  (1 ACU = 2GB), so memory cannot be added alone, and scaling down shrinks the buffer cache, so the capacity
  stays up for the hours that must stay warm. There are three ways to pay less. (1) The synthetic words are
  independent, so the GIN index and the arrays are larger than on real data (a real row holds 40% as many
  distinct words; Word storage); on real data the working set is smaller and is expected to fit 8 ACU.
  (2) A provisioned r-class instance, cheaper per GB of memory (a 32GB r7g.xlarge should be a third to a
  quarter of 16 ACU; prices to be checked). 4 vCPUs are enough. (3) Optimized Reads' tiered cache (r6gd,
  r6id, r8gd: pages evicted from the buffer cache go to local NVMe, up to five times the instance memory),
  which serves the 24GB faster than synchronous storage reads without holding it in memory
- Fusion's 0.7–1.2 s is the vector side scanning all 150,000 halfvec(1024) rows (as ADR-054 does today);
  at this scale the vector side needs an index (HNSW) too. Fusion filtered by organisation took 70–170 ms
- A full rebuild took 99 minutes (The three-layer shape)

### Measured on Aurora (stage 0, 30,000 resources, 2 ACU and 8 ACU, 2026-12)

Medium's ceiling (2 ACU, 4GB of memory) was loaded with medium-sized synthetic data (30,000 resources,
920,000 sections, about 5GB of tables and indexes). The same cluster was pinned to 2 ACU (Min = Max); the
procedure is the one used for 150,000 resources. A full rebuild took about 3.6 hours (load 525 s, GIN
661 s, df 176 s, layer 1 974 s, layer 3 10,539 s, its sort spilling to temp), slower than building 150,000
resources on 8 ACU (99 minutes). That fits a night, but a rebuild on 2 ACU should build layer 3 one word at
a time.

| Shape | Count     | Facets    | Candidates, cold | Candidates, warm | Every match, cold | Every match, warm | Stage 2, cold | Fused        |
| ----- | --------- | --------- | ---------------- | ---------------- | ----------------- | ----------------- | ------------- | ------------ |
| C     | 6 / 44ms  | 62 / 74ms | 1.5 / 5.9s       | 17 / 960ms       |                   |                   | 106 / 174ms   | 197ms / 1.0s |
| CC    | 9 / 31ms  | 45 / 58ms | 2.1 / 2.7s       | 255 / 471ms      |                   |                   | 97 / 139ms    | 417 / 611ms  |
| CCC   | 12 / 29ms | 42 / 48ms | 2.4 / 3.1s       | 110 / 145ms      |                   |                   | 102 / 113ms   | 286 / 339ms  |
| CM    | 4 / 7ms   | 9 / 33ms  | 679ms / 10.6s    | 68 / 350ms       | 8.8 / 15.9s       | 881ms / 1.1s      | 54 / 86ms     | 323 / 435ms  |
| CR    | 4 / 7ms   | 4 / 5ms   | 163 / 269ms      | 9 / 11ms         | 129 / 221ms       | 34 / 91ms         | 32 / 60ms     | 169 / 191ms  |
| R     | 3 / 44ms  | 4 / 4ms   | 126 / 188ms      | 8 / 13ms         | 5 / 7ms           | 5 / 7ms           | 18 / 23ms     | 163 / 220ms  |
| Corg  | 6 / 8ms   | 5 / 6ms   | 126 / 617ms      | 12 / 120ms       | 89 / 132ms        | 17 / 19ms         | 49 / 79ms     | 16 / 91ms    |
| CCorg | 11 / 50ms | 5 / 6ms   | 307 / 518ms      | 34 / 64ms        | 27 / 68ms         | 26 / 77ms         | 27 / 73ms     | 48 / 83ms    |

- **Warm, every path stays within p95 500 ms except scoring from candidates for C (p95 960 ms; one common
  word swells the candidates to the cap) and scoring every match for CM (1.1 s).** Cold, scoring from
  candidates takes 1–6 s and scoring every match for CM 16 s
- The working set is nearly all resident (CloudWatch buffer cache hit ratio 99.4–100%, read IOPS 0 to a
  few dozen as a 5-minute average), but **a page read takes 1–2.4 ms** (slower than 0.3–0.5 ms on 8 ACU),
  so the few hundred pages that remain cost 1–3 s. 2 ACU is bounded by CPU (about one vCPU) rather than
  I/O, and even warm takes two to three times 8 ACU
- Two things were fixed from the 2 ACU runs. (1) On scoring from candidates for CM, the planner chose a plan
  joining from the matching datasets' side (`content_unit_package`, 1,259 loops) and took 10.6 s. The
  section lookup was rewritten with `LATERAL`; rerun, scoring from candidates took p95 2.6 s cold and
  419 ms warm (a different set of queries; locally 937 ms / 95 ms). It later turned out that PostgreSQL 16
  flattens a `LATERAL` without `OFFSET 0` into an ordinary join, so the gain cannot be credited to the
  rewrite; pinning the primary-key lookup needs `OFFSET 0` (Decision §3, to be checked in stage 1). (2) Choosing the path by the
  count alone picks scoring every match for a CM query matching 1,679 datasets (50,000 sections, 16 s).
  **Every match is scored only when the count times the average number of sections is at most 30,000**;
  above that, candidates are scored (Decision §3)
- **Four clients in parallel** (the same shapes from four connections at once, warm p95): scoring from
  candidates for CM 0.9–1.5 s (419 ms with one connection), CR 85–97 ms (9 ms), Corg 67–402 ms (93 ms),
  fusion 0.3–1.9 s. 2 ACU has about one CPU, so concurrent searches run nearly in series. A medium where
  searches overlap should plan on 4 ACU
- **I/O count (standard billing, CloudWatch `VolumeReadIOPs`)**: about 22 million for rebuilding 30,000
  resources (about 5 dollars in Tokyo), 20,000–140,000 per hour of benchmarking (under 0.05 dollars). With
  the working set resident, search I/O does not enter the comparison with I/O-Optimized, and a nightly
  rebuild's I/O is negligible too

With the same 30,000 resources, the cluster was raised to 8 ACU (the 5GB of tables and indexes fully in the
buffer cache: a stand-in for a large whose real working set is resident). Cold and warm no longer differ;
p50 / p95 follow.

| Shape | Count   | Facets    | Candidates  | Every match | Stage 2   | Fused       | Path                   |
| ----- | ------- | --------- | ----------- | ----------- | --------- | ----------- | ---------------------- |
| C     | 4 / 5ms | 47 / 52ms | 16 / 561ms  |             | 17 / 82ms | 147 / 681ms | candidates 21 / 564ms  |
| CC    | 4 / 4ms | 43 / 50ms | 184 / 310ms |             | 19 / 29ms | 314 / 441ms | candidates 188 / 314ms |
| CCC   | 4 / 4ms | 41 / 45ms | 80 / 117ms  |             | 7 / 9ms   | 214 / 244ms | candidates 84 / 121ms  |
| CM    | 3 / 3ms | 11 / 17ms | 68 / 193ms  |             | 15 / 25ms | 198 / 323ms | candidates 71 / 196ms  |
| CR    | 4 / 7ms | 4 / 4ms   | 11 / 14ms   | 28 / 41ms   | 8 / 30ms  | 142 / 189ms | every match 32 / 44ms  |
| R     | 3 / 5ms | 4 / 4ms   | 13 / 20ms   | 4 / 7ms     | 2 / 2ms   | 138 / 143ms | every match 8 / 9ms    |
| Corg  | 4 / 4ms | 5 / 5ms   | 8 / 70ms    | 16 / 19ms   | 8 / 20ms  | 16 / 81ms   | every match 20 / 23ms  |
| CCorg | 4 / 4ms | 5 / 5ms   | 28 / 54ms   | 25 / 33ms   | 4 / 21ms  | 38 / 64ms   | every match 29 / 37ms  |

- **With the working set resident, every path stays within p95 500 ms except scoring from candidates for C
  (p95 561 ms) and fusion (681 ms)**; C is the CPU time of a one-word search whose candidates swell to the
  cap (50,000 sections). Lowering the cap to 20,000 should bring it in, but the trade against recall is
  measured locally on 150,000 resources (Open questions)
- Two to three times faster than 2 ACU warm: the difference is CPU (2 ACU is about one vCPU), not I/O

## Consequences

- **Cost.** The OpenSearch domain's fixed cost goes away (Tokyo, on-demand as of 2026-12: t3.small.search
  41 dollars a month, t3.medium.search 82, m6g.large.search 120, m6g.xlarge.search 240 per node, plus EBS).
  The database has to grow instead (Aurora Serverless v2 is 110 dollars per ACU-month). Stage 0's
  measurements give the following; two things decide it, whether the search working set fits the buffer
  cache and the CPU to serve concurrent searches
  - small (RDS db.t4g.micro, 1GB of memory): no growth while the index is tens of MB. Once several sites
    share it and hold about 10,000 documents (a working set of about 0.7GB), the micro no longer holds it and
    db.t4g.medium (4GB, about 74 dollars) is needed; dropping the OpenSearch domain still leaves the net
    lower. The same 4GB on Aurora Serverless v2 pinned at 2 ACU costs about 220 dollars, and lowering its
    minimum shrinks the buffer cache into cold reads. An Aurora instance (db.t4g.medium) costs about the same
    as RDS but needs a third database type in the infra
  - medium: the working set is a few GB at most, and CPU sets the ceiling (2 ACU is about one vCPU, and
    concurrent searches run nearly in series). 2–4 ACU on Aurora, or about db.m7g.large on RDS (2 vCPUs,
    8GB, about 171 dollars)
  - large (150,000 documents): the working set is about 10GB, estimated from real data. 8–10 ACU on Aurora,
    or db.r7g.xlarge on RDS (32GB, about 420 dollars), roughly even with large's OpenSearch today (two
    m6g.xlarge, about 480 dollars plus EBS)

  What certainly shrinks is operational complexity (Context §2, ADR-069, the CDK domain and the FGAC custom
  resource, Compose). The RDS and Aurora instance prices are third-party tallies, to be checked against the
  official price list before deciding

- **Consistency machinery.** The machinery for the delay between a write and the index goes. Periodic
  statistics and dictionary version switches remain (Decision §6). Layer 3 adds work to every write (about a
  thousand inserts per ingested document). The only remaining write flag is `embedding_due_at` (AI calls
  stay asynchronous)
- **Multi-site.** Sites sharing a database affect each other through search load. This is the same as
  today's shared OpenSearch domain. Whether a site with hundreds of thousands of resources can have its own
  database is left open
- **Migrating existing environments.** The search columns and tables can be rebuilt from the database and
  the originals (a full reprocess). Removing the domain is announced in release notes and done in the
  retirement release
- **Compose.** The OpenSearch container goes, and the memory requirement drops
- **Web memory and CPU.** The analyser's dictionary (+165MB RSS) is loaded in the web task for query
  analysis and for highlighting displayed sections. Whether it fits scale small (512MB) and Lambda Web
  Functions is checked in stage 0 (Decision §8)
- **Fit with what comes next.** Query expansion from place-name and synonym dictionaries, site-defined
  extended metadata, spatial extent, popularity order and mapping to standard data models are all
  database-side attributes. As long as OpenSearch stays, every new attribute is one more thing to sync
- **Admin screens.** The index browser (index stats, document browsing, chunk lists) is rebuilt

## Open issues

- The analyser's remaining differences: "令和" (Lindera's wasm build cannot read a user dictionary file)
  and katakana joined by "・". The words overlaid by decompose ∪ normal are now not counted in the document
  length (Lucene's search mode overlays the whole compound with a position increment of 0 and
  `discountOverlaps` leaves it out; implementation spec §3)
- How compounds are split. Lindera's decompose splits less than kuromoji's search mode: "厚生労働省" becomes
  厚生 / 労働省, and "日本経済新聞" and katakana compounds stay whole, where kuromoji emits the parts
  alongside every one of them. It barely shows in agreement counted by words, but a search for a part
  ("労働", "経済") stops matching. Stage 1 measures the effect on part-word searches with the golden set,
  and brings the splitting closer to kuromoji if needed
- One-character words and partial matches across morphological boundaries: use pg_bigm as a supplement, or keep ILIKE
- Analysis improvements: NFKC normalisation of full-width letters and digits, English stemming and
  stopwords, and keeping symbol-joined words such as `COVID-19` as one term as well. Each changes today's
  kuromoji behaviour, so the port reproduces the current rules and the improvements go in separately,
  measured on the golden set
- How dictionary versions are switched in detail (Decision §6): holding term IDs per version as columns or
  tables, the unit of the switch, and query analysis during it
- Changing the dictionary (the first improvement after the switch). IPADIC dates from 2007 and lacks newer words and place names. The candidates are
  UniDic, which Lindera can switch to with the dictionary alone, and Sudachi, whose dictionary is still
  maintained. Sudachi gives three split granularities and a normalised form that evens out spelling
  variants, which suits search, but its Node implementations are immature (the wasm build stopped in 2021).
  The migration reproduces today's results with IPADIC (Decision §1); a dictionary change is decided after
  the switch, measured on the golden set. Taking in a maintained dictionary regularly is a real advantage
  for keeping search quality over time, and the main reason to move analysis into the application
- When to update df
- The rule for section boundaries: documents without headings, documents with too many, and free text in
  tables (ADR-063 Decision §8); the upper and lower bounds
- Tuning the candidate caps: layer 3's count per word (1% of df, at least 1,000), the cap per resource (3),
  and the cap on sections holding every query word (50,000). Lowering the last to 20,000 (locally, 150,000
  resources, exact scoring) took that candidate source away from CC (0 of 10 queries; 6 of 10 at 50,000),
  and recall@20 fell from 0.82 to 0.50 (score ratio 0.97) while CC's warm p95 went from 966 ms to 141 ms.
  CCC and CM stayed at recall 1.00. C (one word) never uses this source, so it did not change. **The cap
  stays at 50,000.** Whether two-common-word searches need more is decided from how real words co-occur,
  which fattens layer 3's candidates. Raising the cap was measured too (stage 1's scoring, without fully
  scoring the top 100): CC's recall@20 was 0.85 at 50,000 sections and 1.00 at 200,000 and above, but the
  time grows almost in proportion to the sections holding every term (about 27 ms per 1,000), and p50 / p95
  went from 540 ms / 1.6 s to 1.7 / 5.5 s. CCC's estimates were all under 20,000 sections, so it did not change
- The section-count threshold at which the path switches (30,000, Decision §3)
- Windows before the move: the rule for widening highlight fragments (sentence boundaries) to heading and
  page boundaries
- Section embeddings (Decision §5): the dimension, and more part-level evaluation queries
- The conditions for moving to managed PostgreSQL's BM25 index (pg_textsearch): whether it accepts
  pre-segmented words, when it is generally available, and on which of RDS, Aurora, Cloud SQL and AlloyDB
- Prefix search. What `tsquery`'s `:*` does becomes two steps: look up `lexeme LIKE '…%'` in the
  dictionary to collect term IDs, then match them. Autocomplete needs its own design
- Handing over the table profile (ADR-063 Decision §8). Column names go into a metadata field, categorical
  values into layer 1's word set, and the value lines and free-text sentences into layer 2's sections
- The CKAN-compatible API's `q` (still treated as keywords; unchanged)
- Cost estimates per scale
- Whether large sites get their own database (ADR-041)

## Related ADRs

- ADR-005: Adapters only where environments differ
- ADR-009: Japanese full-text search with OpenSearch + ILIKE fallback (superseded if accepted)
- ADR-013: Separation of search and DB filtering
- ADR-021: Resource content full-text search
- ADR-025: OpenSearch parent-child index
- ADR-032: MCP data query
- ADR-034: Metadata vector search
- ADR-037: Scale-linked backup strategy
- ADR-041: Multi-site deploy
- ADR-046: Settling the original, separately from interpreting it (the Interpret stage)
- ADR-053: AI-generated resource summaries
- ADR-054: The embedding unit is the resource
- ADR-058: Job queue on PostgreSQL
- ADR-063: Index tabular files by their table profile
- ADR-068: Running the web app on Lambda Web Functions
- ADR-069: Site isolation on OpenSearch through FGAC (no longer needed after retirement)

## References

- H. Mühleisen, T. Samar, J. Lin, A. de Vries, "Old Dogs Are Great at New Tricks: Column Stores for IR Prototyping",
  SIGIR 2014 (<https://ir.cwi.nl/pub/22570>). Holds the term dictionary and per-term postings as tables, writes BM25
  in SQL, and matches purpose-built engines in quality and speed on a column store. It backs decision 2, but it
  assumes column storage and compression; the same tables in row-oriented PostgreSQL pay a per-row overhead
- C. Kamphuis et al., "Which BM25 Do You Mean? A Large-Scale Reproducibility Study of Scoring Variants", ECIR 2020
  (<https://cs.uwaterloo.ca/~jimmylin/publications/Kamphuis_etal_ECIR2020_preprint.pdf>). How BM25 differs between
  implementations; the reference when stage 1 compares scores with today's OpenSearch
- OpenSource Connections, "BM25F in Lucene with BlendedTermQuery"
  (<https://opensourceconnections.com/blog/2016/10/19/bm25f-in-lucene/>). What `cross_fields` does: it raises each
  field's df to the maximum across fields before computing IDF. The specification for moving metadata search in stage 1
- ParadeDB, "Implementing BM25 in PostgreSQL" (<https://www.paradedb.com/learn/search-in-postgresql/bm25>).
  Judges BM25 built from `tsvector` and `ts_stat` slow and no more than a proof of concept
- Tiger Data, "pg_textsearch 1.0" (<https://www.tigerdata.com/blog/pg-textsearch-bm25-full-text-search-postgres>).
  An extension holding a term dictionary, postings in blocks of 128 and block-max WAND on PostgreSQL pages.
  Not available on RDS / Aurora PostgreSQL 16 and 17
- AWS, "Amazon Aurora PostgreSQL 19 in the RDS Database Preview Environment"
  (<https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-aurora-postgresql-19-rds-database-preview/>,
  2026-12-08). A preview that includes pg_textsearch; preview environment only, not for production
- Google Cloud, "Native BM25 search in AlloyDB and Cloud SQL"
  (<https://cloud.google.com/blog/products/databases/native-bm25-search-in-alloydb-and-cloud-sql>).
  pg_textsearch in preview (PostgreSQL 17 and later)
- VectorChord-BM25 (<https://github.com/tensorchord/VectorChord-bm25>). An extension with a type of term-id and
  frequency pairs and a dedicated index. Not available on RDS / Aurora
