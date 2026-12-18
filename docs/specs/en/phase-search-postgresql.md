> **Note**: This is a machine-translated version of the original Japanese implementation spec for reference purposes. The authoritative version is [`jp/phase-search-postgresql.md`](../jp/phase-search-postgresql.md).

# Phase Search-PostgreSQL: Moving Search to PostgreSQL — Implementation Spec

> **Goal**: Run dataset and resource search, and the search for passages in documents, in parallel on
> PostgreSQL's three tables, and compare them with today's OpenSearch on the golden sets (stage 1). If
> they pass, switch over and retire OpenSearch (stage 2). **In stage 1, users are still answered by
> OpenSearch; PostgreSQL search is called only by evaluation and measurement.** ADR-061 is
> authoritative for design decisions.

> **On hold (2026-12-17)**: stage 1's implementation has been taken out of develop and kept on the branch
> `archive/pg-search-sql`. It will be rebuilt on pg_textsearch once Aurora PostgreSQL 19 is generally
> available (ADR-061 status, 2026-12-17). What follows describes the implementation as it was before.

This spec covers stage 1. Sections for stage 2 are added after stage 1 is judged.

## 0. What this spec decides

ADR-061 decides the shape of the tables, the paths, the scoring formula and the pass criteria of
stage 1. This spec holds only what has to agree across PRs once that is split into packages and PRs.
Initial values of thresholds and column details close within one PR, so they go in the PR description
and tests.

| Question                                    | Answer                                                                                                     | Section |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------- |
| Which sites write in stage 1                | Only sites with the environment variable `PG_SEARCH_PARALLEL`. Off by default                              | §2      |
| Where the analyser lives                    | A new package, `@kukan/text-analysis`, used by both web and worker                                         | §3      |
| The three uses of analysis                  | Index, metadata query, content query — matching today's three kuromoji analyzers                           | §3      |
| Which terms count toward document length    | Only decompose's terms; compounds overlaid from normal are not counted (Lucene's `discountOverlaps`)       | §3      |
| Recording the analyser version              | `analyzer_version` per row. Query terms are analysed with the version in force                             | §3      |
| How metadata terms are written              | Inside today's search document sync (`syncMarkedPackageDocs` / `syncMarkedDocs`), analysed in that process | §5.1    |
| How content sections are written            | In the Index step; analysed in the heavy child process (ADR-059)                                           | §5.2    |
| The rule for gathering `term_set` and kin   | Take the layer-1 row `FOR UPDATE` first, then gather in a separate statement                               | §4.3    |
| Deleting a dataset                          | Where the dataset is deleted from OpenSearch, its layer 1–3 rows are deleted too                           | §5.3    |
| A section's address                         | A pair: position of the indexed line and character position within that line                               | §4.4    |
| Field numbers and tags                      | Matching today's `cross_fields` fields. Tags are not analysed; one tag is one term                         | §4.2    |
| Terms for layer 1's AND and relaxation      | The terms of the metadata query analysis                                                                   | §7.1    |
| Where statistics (df, avgdl) live           | Two tables, recounted by a periodic job. Refilling and trimming layer 3 is the same job                    | §6      |
| Rebuilding existing data                    | A job for everything, queued by an administrator; progress and completion on the admin search index page   | §6.3    |
| Entry point for search (stage 1)            | `engine=postgres` on `/api/v1/packages` and `/api/v1/passages`, sysadmin only                              | §8.1    |
| Variables held equal, and those that change | Fusion window and others stay at today's values. The AND unit and the index unit change (ADR decisions)    | §7.1    |
| What the second stage covers                | As today, only resources with a document artifact                                                          | §7.4    |
| HNSW index on vectors                       | Created only for measurement, by the measurement procedure. Whether to keep one is decided in stage 2      | §8.4    |
| How speed is measured                       | Time measured inside the API, carried in the response, collected by the evaluation harness                 | §8      |
| Highlights (search result pages)            | Content snippets in stage 1 (to see what the comparison matched); metadata highlights in stage 2           | §7.3    |
| Recording the verdict                       | Figures and verdict go in ADR-061 as "the verdict of stage 1"                                              | §10     |

## 1. Premises

- **Stage 0 passed conditionally.** The conditions to check in stage 1 are in ADR-061's stage 0 verdict
  and §Stage 1. The paths and table shapes measured with `spike/adr-061/bench-units.mjs` are carried over
  to the production tables
- **ADR-058**: jobs go through `@kukan/queue`; periodic work is the worker's `startCronJob`
- **ADR-059**: heavy work runs in the worker's child process. A request passes files and returns files or
  JSON. The child does not connect to the DB. There is one per worker, and requests run one at a time
- **ADR-046**: interpretation artifacts (`text.ndjson.zst`, `profile.ndjson.zst`) are made
  deterministically from a version
- **ADR-054**: a resource's embedding is `resource.embedding` (a `vector` of no fixed dimension, no HNSW
  index)
- **ADR-063**: tabular files are indexed by their table profile. Free-text sentences are one line each of
  the profile artifact
- Today's search lives in `packages/adapters/search` (`OpenSearchAdapter`, `PostgresSearchAdapter`) and
  `packages/api/src/services/search` (`hybridSearch`, `runPassageSearch`, `search-index.ts`).
  `PostgresSearchAdapter`'s keyword match is ILIKE; stage 1 leaves it alone

## 2. Steps and PRs

Stage 1's writes use DB size, worker CPU and memory (the analyser's dictionary). Put on every site, they
would first fill small DBs without much text (demo's t4g.micro, for instance). So **only sites with the
environment variable `PG_SEARCH_PARALLEL=true` write, and only they accept `engine=postgres`.** The
default is `false`; such sites keep the tables empty (the migrations reach every site). In infra, a field
is added to the site settings in `infra/config/environments.ts` and passed to web and worker. Stage 2
flips the default and removes the variable.

| PR  | Contents                                                                                                     | Visible to users    |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------- |
| 1   | `@kukan/text-analysis` (§3). Moves the `ja_request_words` list to `@kukan/shared`                            | No                  |
| 2   | Tables and migrations (§4), adding terms to the dictionary, `PG_SEARCH_PARALLEL` (env and infra)             | No                  |
| 3   | Writing metadata terms (§5.1), deleting datasets (§5.3)                                                      | No                  |
| 4   | Writing content sections (§5.2); heavy kind `analyse-units`; resource deletion, version replacement, layer 3 | No                  |
| 5   | Periodic job for statistics and layer 3, the job that rebuilds everything, the parallel index status (§6)    | Sysadmin admin page |
| 6   | First-stage search (§7) and `engine=postgres` (§8.1); a test that analysis runs in the web image             | No                  |
| 7   | Second stage (§7.4) and `engine=postgres` on `/api/v1/passages`                                              | No                  |
| 8   | Side-by-side comparison in the evaluation harnesses, matching `_explain`, synthetic measurement (§8.2–8.4)   | No                  |
| 9   | Refilling layer 3 by reading layer 2 once (§6.2)                                                             | No                  |

They stack 1 → 2 → 3 and 4 (independent of each other) → 5 → 6 → 7. Of PR 8, matching `_explain` comes
after 6 and the rest after 7. 9 comes after 5. Measurement (§9) follows 8 and 9, on an environment with
plenty of text.

### 2.1 How it is released

The stages divide a decision, not each site's releases.

- **Stage 1 is a measurement that decides pass or fail.** PRs 1–8 go out in ordinary releases. A site
  without the flag sees no change. The flag is set on one measuring environment with plenty of text and on
  no other site. Skipping the measurement to go to stage 2 would leave nowhere to return to if quality or
  speed fell short, and nothing to choose the retreat (ADR-061's A') on
- **Stage 2 is one release for each site.** Deploy the new version, queue the rebuild (§6.3) from the
  admin screens, and it is done once filled. By default the site switches to PostgreSQL on deploy and
  answers with incomplete search until the rebuild finishes (as content indexing already fills in after
  the pipeline; tens of minutes for a small site). For large sites, a switch to keep answering from
  OpenSearch until filled remains; it is the stage-1 flag again

## 3. Analyser (`@kukan/text-analysis`)

A new package at `packages/text-analysis`. Its only dependencies are `lindera-wasm-ipadic-nodejs` and
`@kukan/shared`; it touches neither the DB nor storage.

```typescript
export type AnalyzerRole = 'index' | 'metadata-query' | 'content-query'

export interface Analysis {
  /** Terms: decompose's terms, overlaid with the terms only normal emits (a multiset) */
  terms: string[]
  /** Document length: the number of decompose's terms (overlaid terms not counted) */
  length: number
}

export const ANALYZER_VERSION: number // raised when the rules or dictionary change

export function createAnalyzer(): Promise<(text: string, role: AnalyzerRole) => Analysis>
```

- **The three roles match today's three OpenSearch analyzers** (`KUROMOJI_ANALYSIS` in `opensearch.ts`).
  `index` is `kuromoji_analyzer` (base forms, part-of-speech removal, `ja_prefix`, lowercasing);
  `metadata-query` adds `ja_pronoun`, `ja_stop` and `ja_request_words`; `content-query` adds `ja_pronoun`
  and `ja_request_words` only. `ja_pronoun` drops words whose part of speech is `名詞-代名詞` (「どれ」「どこ」
  「これ」「誰」 and the like) on the query side only. A question's pronoun is not a word the text has to hold,
  and the index terms do not change, so `ANALYZER_VERSION` stays as it is.
  The part-of-speech list is Lucene's default `stoptags.txt`; `ja_stop` copies Lucene's `stopwords.txt`
  (Apache License 2.0, source noted at the top of the file). The `ja_request_words` list moves to
  `@kukan/shared`, which the OpenSearch settings also read
- **decompose ∪ normal** (ADR-061 §Decision 1). Document length is the number of decompose's terms.
  Lucene's search mode emits the whole compound over its parts with a position increment of 0 and does
  not count it toward document length (`discountOverlaps` by default). The terms overlaid from normal are
  those whole compounds. This settles the first item of ADR-061 §Open issues
- **`ANALYZER_VERSION`** is recorded on every row holding terms made by analysis. Re-analysis after
  raising the version is the rebuild of §6.3. While versions are mixed, only terms whose split changed
  miss (ADR-061 §Decision 6)
- One analyser per process, built when first needed and reused (building the dictionary takes
  0.3–1.2 s, RSS +140MB). Sites without `PG_SEARCH_PARALLEL` never build it
- Tests take the local OpenSearch's `_analyze` output as expected values. Known differences
  (「令和」, katakana compounds; ADR-061 §Open issues) are pinned as differences, so a change on either
  side shows. Lindera's wasm build cannot read files, so adding 「令和」 by a user dictionary
  (`setUserDictionary`) is not available. Stage 1 measures with the difference in place

## 4. Tables

The tables of ADR-061 §Decision 2 in production form. Only the differences from the ADR's SQL are
written here.

### 4.1 Dictionary and statistics

```sql
CREATE TABLE search_term (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, lexeme text NOT NULL UNIQUE);

-- df per field. field is the statistics number of §4.2
CREATE TABLE search_term_df (term_id int NOT NULL, field int2 NOT NULL, df int NOT NULL,
                             PRIMARY KEY (field, term_id));
-- Row count and mean length per field
CREATE TABLE search_field_stats (field int2 PRIMARY KEY, n int NOT NULL, avgdl float4 NOT NULL,
                                 scored_avgdl float4, updated timestamptz NOT NULL);
```

- Terms are added by looking them up first, then sorting the missing ones into
  `INSERT … ON CONFLICT DO NOTHING`, then reading the IDs back (ADR-061 §Decision 2). Offering known
  terms to the INSERT would draw a sequence value for each conflict too, using up hundreds of millions
  of int4 IDs per full rebuild. One function in `@kukan/db` (`termIds`); every write goes through it
- Terms are added before, and outside, the writing transaction. Added inside it, a new term's row
  would make other writers adding the same term wait until the commit. A term left unused does no harm
- No term is removed from the dictionary. A writer may hold an ID it has not written yet, so removing a
  term judged unused would let an ID that points nowhere be written. A term nothing uses any more drops
  out of `search_term_df` and matches nothing; what remains is its row and index entries
- Terms over 255 characters are dropped, in writes and in searches alike. A long unbroken run of
  letters or digits becomes one term, and over 2,704 bytes it does not fit the dictionary's unique
  index, so that resource's write would fail every time
- The int2 columns (tf and the per-field lengths) are capped at 32,767. `notes` and the text have no
  length limit
- A query term not in the dictionary is treated as matching nothing (0 results under AND; a "missing
  word" under word-count relaxation). Searches never add terms to the dictionary
- `search_term_df` and `search_field_stats` are rebuilt by the periodic job of §6, not on each write

### 4.2 Field numbers

These follow today's `cross_fields` fields and boosts (`packageMatch` and `resourceMatch` in
`opensearch.ts`). They are embedded in term IDs as `term ID × 8 + field number` (ADR-061 §Decision 3).
Datasets and resources hold separate arrays, so each numbers from 0. The df and statistics tables use
separate numbers so they do not overlap.

| Target           | Field number (in array) | Statistics number | Field       | Boost |
| ---------------- | ----------------------: | ----------------: | ----------- | ----: |
| Dataset          |                       0 |                 0 | title       |     3 |
|                  |                       1 |                 1 | name        |     2 |
|                  |                       2 |                 2 | notes       |     1 |
|                  |                       3 |                 3 | tags        |     1 |
| Resource         |                       0 |                 8 | name        |     3 |
|                  |                       1 |                 9 | description |     2 |
|                  |                       2 |                10 | section     |     1 |
|                  |                       3 |                11 | summary     |     1 |
|                  |                       4 |                12 | columns     |     2 |
| Content sections |                       — |                15 | —           |     — |

- Boosts are code constants, not table data. Changing today's values waits until stage 1's comparison is
  done
- **Tags are not analysed.** Today's OpenSearch `tags` is a `keyword` field; within `cross_fields` it
  forms a group apart from the other fields and matches only when the whole query equals a tag. So each
  tag becomes one term, the string as is, in field 3. Search looks up the whole query (trimmed) as one
  term and, on a match, adds to the dataset leg's score. How it adds is matched to today's scores by the
  `_explain` comparison of §8.3. Tag terms are not put in `term_set`; they are looked up in layer 1's
  `tags` column (with a GIN index). A dataset with a tag equal to the whole query matches even without the
  other words (§7.1; today's OpenSearch matches on the tags group alone too)

### 4.3 Layer 1, `package_search`, and the resource columns

- Rows exist only for datasets that today get a parent document in OpenSearch (the same condition as
  `buildDatasetDocs`)
- Filter and facet columns cover every field today's `buildFilterClauses` uses. To the ADR's columns add
  `organization` (the organization's name; today's filters and facets work by name), `creator_user_id`,
  `updated`, `created`, `name` (for sorting) and `resource_extras_pairs` (the `extras` of any resource).
  `groups` is held by name too. `formats`, `vocab_meanings`, `area_roots` and `area_places` mean "some
  resource holds it", as today's `has_child` does, and are the union of the resources' values
- `term_set` is the union (term IDs without field numbers, ascending; no tag terms) of the dataset's
  metadata, all its resources' metadata and all its sections' terms
- **`term_set` and the resource-union columns are gathered again for that dataset in SQL on every write.
  To gather, first take the layer-1 row with `SELECT … FOR UPDATE`, then gather and write in a separate
  statement.** With a single `UPDATE … SET term_set = (SELECT …)`, when another resource of the same
  dataset is written concurrently (routine during a rebuild), the side that waited for the row lock
  evaluates its subquery on the old snapshot and the other side's terms are lost. When the row does not
  exist yet (before the dataset's metadata is written), nothing is gathered; the metadata write gathers
  the sections' terms present at the time it creates the row
- A resource's metadata terms are columns added to `resource` (`search_terms int4[]`,
  `search_tfs int2[]`, `search_dl int2[]` (length per field), `search_analyzer_version int2`)

### 4.4 Layer 2, `content_unit`

Add the following to the ADR's SQL.

```sql
  source int2 NOT NULL,        -- 0: document artifact, 1: table profile, 2: text format, 3: ZIP listing
  line_from int NOT NULL, char_from int NOT NULL,   -- start of the address: which character of which indexed line
  line_to int NOT NULL, char_to int NOT NULL,       -- end of the address (exclusive)
  analyzer_version int2 NOT NULL
```

- **An address is a pair of "position of the indexed line" and "character position within that line".**
  For documents (source 0) it is the position of a block in `text.ndjson.zst` (line number, counting from
  0 after the header). Blocks have no ID; their identity is their position. Sections are cut at 4,000
  characters, so they can end inside one block (a page, for instance), and a line position alone is not
  enough. These four columns replace the ADR's `block_from` / `block_to`
- For sources 1–3, lines are those today's Index step sends to OpenSearch (`profileLines`, HTML lines
  with tags stripped, the head of an unprofiled table, the ZIP listing). They do not correspond to the
  lines of the version file. Reading them, the lines are made again by the Index step's own functions
  (`@kukan/shared/content-lines-node`; §7.3). Stage 1's second stage returns documents only (§7.4), so it
  does not use these addresses
- `page_from` / `page_to` / `heading` stay as in the ADR, for citations
- The artifact's key is not stored. Reading uses `resource_pipeline`'s key as today. The Index step
  always rewrites the sections when it writes content chunks, and when it does not (nothing interpreted
  in that run) the key does not change either
- `version` is `resource_version.version`. `resource_id` has a foreign key to `resource`
  (`ON DELETE CASCADE`); so does `unit_term_top`
- The `embedding` column is created but not written in stage 1 (ADR-061 §Decision 5)

### 4.5 Layer 3, `unit_term_top`

As in the ADR's SQL. The per-resource cap (3), the per-term target (max(1,000, 1% of df)) and the df
threshold for having layer-3 rows (5,000) are constants in `@kukan/shared`, read by both search and the
periodic job.

## 5. Writes

### 5.1 Metadata (datasets and resources)

**Written inside today's search document sync.** After `syncMarkedPackageDocs` and `syncMarkedDocs`
(`search-index.ts`) build the documents they write to OpenSearch, terms are made from the same documents,
and `package_search` and the resource columns are written. Both are called from the worker's
`sync-search-docs` job and from API routes (`writeMarkedPackageDoc`, `writeMarkedResourceDocs`), and both
go as far as clearing the marks. Since either caller writes, PostgreSQL is updated at the same moment as
OpenSearch.

- **Analysis runs in the calling process** (web for the API, the worker's main process for the job).
  Metadata is short; analysis takes milliseconds. Passing it to the heavy child would mean waiting, while
  holding the sync's advisory lock, behind the interpretation of a large document queued ahead (and the
  lock wait when making a dataset private would time out)
- The analyser's dictionary (+140MB) sits in web and the worker's main process on `PG_SEARCH_PARALLEL`
  sites. ADR-061 §Decision 1's "the worker analyses in the child process" is limited to content analysis
  (§5.2)
- ADR-061 §Decision 6's "written in the same transaction as the source data" comes in at stage 2, when the
  sync machinery goes. In stage 1, writing at the same moment as the sync keeps the conditions of the
  parallel comparison (when visibility takes effect) equal
- **A failed write does not stop the sync.** The writes run in a savepoint inside the sync's transaction;
  a failure is logged and only the savepoint rolls back (an analyser that will not build means nothing is
  written, and the sync goes on). A write made for the stage-1 comparison must not keep the marks of the
  documents OpenSearch took from clearing. What was missed, the rebuild (§6.3) puts right
- The dataset's and resources' terms are made from the very documents sent to OpenSearch (`DatasetDoc`,
  `ResourceDoc`). The union columns of the resources' values are gathered from what the same
  `buildResourceDoc` makes
- Gathering again reads every resource's terms and every section's terms of the dataset. Editing one
  resource of a dataset with many still reads them all, inside a web request holding the sync's lock.
  How heavy that is gets measured in stage 1 (§9); if it matters, an incremental form is considered.
  The analysis is synchronous too: 200 resources (one batch) with long abstracts hold the web's event
  loop for about 1.7 s (publishing or restoring a large dataset)

### 5.2 Content sections

**Written in the Index step.** In the same run in which `indexDocument`, `indexTableProfile`,
`indexTextStream` and `indexManifest` send chunks to OpenSearch, the same lines are passed to the heavy
child process and the returned sections are written. One kind is added to the child, `analyse-units`:
its input is a file of lines (for documents the artifact itself, otherwise the lines the Index step
assembled), its output the sections (address, page, heading, terms with tf, length) as JSON lines. The
child returns terms as strings; replacing them with term IDs and writing to the DB is done by the
worker's main process.

After the sections' terms are added to the dictionary and turned into IDs (§4.1), one transaction does
the following.

1. Delete that resource's `content_unit` and `unit_term_top` rows
2. Insert the sections into `content_unit`
3. For the sections' terms that have layer-3 rows, compute scores with the current avgdl from
   `search_field_stats` and insert into `unit_term_top` within the per-resource cap (ADR-061 §Decision 4)
4. Gather that dataset's `term_set` again under the rule of §4.3

Sections follow the rule of ADR-061 §Decision 2. A boundary is where the innermost heading, the page or
the sheet changes; a section under 400 characters joins the next; one over 4,000 characters is cut at a
line break. A line is cut inside only where it alone exceeds 4,000 characters (when the next line does not
fit after a short section, the section ends rather than the line being split). A table profile, a text
format and a ZIP listing gather the lines the content index takes by the same rule (with line breaks as
the only boundaries). The upper and lower bounds are decided in stage 1 from the distribution (§9).

- A document section's `page_from` / `page_to` is the page, slide or sheet number (whichever the block's
  `loc` holds). `heading` is the heading path joined with `>` (a space on each side), taken from the
  section's first block (the same form as MCP's `get_document_outline`)
- A last section under 400 characters joins the one before it (unless together they exceed 4,000)
- A section with no terms at all (a line of symbols, say) is not written
- A section's lines are those the content chunks hold (a line over 64 KB keeps only its head, as in the
  chunk). Building sections from whole lines would put words into PostgreSQL that OpenSearch never got
  from a single-line huge JSON, skewing the comparison
- Sections are written only when the run knows the content's version (`resource_version.version`). When
  it does not (a run whose version creation failed, say), the previous sections stay deleted by
  `deleteContent`
- A document's artifact is fetched once into a temporary file, and both the OpenSearch chunks and the
  sections are read from it
- A write failure is logged and the Index step goes on, as in §5.1 (a run that lost its resource stops,
  as today's writes do)

Deletion happens where `deleteContent` is called today (deleting a resource, replacing or purging a
version, discarding a retraction, deleting the content index), under the same conditions: layer-2 and
layer-3 rows are deleted and `term_set` is gathered again. Rather than at each call site, the search
adapter's `deleteContent` is wrapped: right after the OpenSearch chunks are deleted, one transaction
deletes the rows and gathers again (the same in the API and the worker). No analysis is needed. A failure
is logged, and the chunks' deletion still succeeds.

### 5.3 Deleting a dataset

Today's sync deletes a deleted dataset from OpenSearch with its children through `deletePackage`, without
going through `deleteContent`. In the same places (the sync's `remove` rows and the clean-up in
`rebuildMetadataIndex`), the `package_search` row and the `content_unit` and `unit_term_top` rows of all
the dataset's resources are deleted. When a dataset is restored, its sections are rewritten by the route
that re-runs the pipeline (`rebuildPackageSearch`), as today. Purging a resource removes its rows through
the foreign keys of §4.4.

## 6. Statistics, layer 3, rebuilds

### 6.1 Statistics

A periodic job `refresh-search-stats` (worker cron, daily at 18:23 UTC, the small hours in East Asia)
does the following.

- Rebuild `search_term_df` and `search_field_stats` (`unnest` and `GROUP BY`; ADR-061 §Decision 3). Only
  what a search reads is counted: the datasets in layer 1, their live resources, and those resources'
  sections (as `term_set` is gathered). The rows are replaced by delete and insert rather than TRUNCATE,
  so searches' reads are not held, under an advisory lock so that two runs do not overlap. A field's row
  count and mean length count only the rows that have it (a dataset with empty `notes` is not in `notes`'
  n, as with Lucene's docCount). A field with no length (no dataset has `notes`, say) gets no row, since a
  score divides by the mean length
- Recompute layer-3 scores only when the sections' avgdl moved 5% or more from its value when layer 3 was
  last scored (`scored_avgdl`; ADR-061 §Decision 4). Compared with the day before, a slow daily drift would
  never trigger it. Layer 3 holds sections only, so only their avgdl matters

The cron is not registered on sites without `PG_SEARCH_PARALLEL`.

### 6.2 Refilling and trimming layer 3

Continuing in the same job, only the two kinds of term in ADR-061 §Decision 4 are rebuilt from layer 2:
terms below target, and terms whose df crossed the threshold but have no rows. Other terms are only
trimmed to the target count.

- The way they are rebuilt is chosen by the sections it would read (the sum of the terms' dfs). Up to 5% of
  the sections, in SQL; past it, by reading layer 2 once (ADR-061 §Decision 4). On 150,000 synthetic
  resources SQL scored about 2,100 sections a second and a read of layer 2 took about 140 s, so they cross
  near 6%. The daily refill has few terms; after a full rebuild, nearly every common term (37,000 on the
  synthetic data). A site whose section IDs span more than 2^30 is refilled in SQL: the heaps and the
  write's marks cannot hold the IDs
- **In SQL**: 1,000 terms at a time, deleting and inserting their rows in one statement. One statement uses
  one snapshot, so its rows do not overlap those of a run writing sections at the same time. A statement of
  1,000 common terms reads nearly all of layer 2 (36 minutes a statement on 150,000 synthetic resources,
  about 23 hours expected for 37,000 terms)
- **Reading once**: the worker reads layer 2 in resource order in COPY's binary format
  (`COPY (SELECT ...) TO STDOUT (FORMAT binary)`), reading `id`, `resource_id`, `dl`, `terms` and `tfs`,
  and scores the terms being rebuilt in each section. It holds each term's top 3 in the resource in small
  arrays and, when the resource changes, moves them into the term's min-heap of its top (the target count).
  The heaps are typed arrays, 8 bytes a slot (the score as `float32`, and the section's ID as a `uint32`
  offset from the smallest ID when the read began). `resource_id` is not held; it is looked up in layer 2
  at the write. COPY is read and written with `pg-copy-streams` (node-pg's `binary: true` garbled values
  in queries with parameters, and could not be used)
- Reading once caps the heap slots held at a time at 16 million (128MB)
  and splits the terms into groups within it, reading layer 2 once per group: 3 reads for the 43 million
  slots of 150,000 synthetic resources. It runs in the worker's parent process inside `heavySection`, so as
  not to run beside an interpretation in the heavy process; a small worker (1,024MB) holds the parent
  (about 250MB), these heaps and the reading, and an idle heavy process (up to 400MB, `HEAVY_RESTART_MB`)
- Reading once writes, per group, the computed rows (term, section ID, score) into a temporary table by
  COPY and, in one transaction, deletes the group's terms' rows of the sections it read and inserts the
  temporary table's rows joined to layer 2 for their `resource_id`. The sections read are kept as a set of
  one bit per section ID, not judged by the ID's size: an ID is taken before its run commits, so a section
  of a run still writing when the read began was not read even with an ID under the largest. Rows of
  sections not read stay, and those of sections removed fall out at the join. Rows past a target are
  brought back by the trim that follows
- On a failure mid-read or mid-write the connection is discarded, not rolled back: on a connection left
  mid-COPY the ROLLBACK never answers, and `heavySection` stays held
- Refilling and trimming take the same advisory lock as the recount: two jobs refilling one term would
  duplicate its rows
- With the cap of 3 per resource, a term concentrated in few resources never reaches its target and is
  rebuilt every time. The cost is fetching its sections through GIN and ordering them, which fits a
  nightly job. Nothing remembers such terms

### 6.3 Rebuilding everything

A job `rebuild-search-terms` (queued by an administrator) does §5.2 for every resource and §5.1 for
every dataset. It is used the first time a site starts stage 1, and when `ANALYZER_VERSION` is raised.

- It is split into child jobs per resource (`rebuild-search-units`). Artifacts are not reinterpreted; of
  the Index step, only the section writes run (OpenSearch is not touched). At the end, §6.1 and §6.2 run
  once
- A child takes the Index step's own path with only the content chunks' writes and deletes taken out. It
  uses the interpretation the row keeps (what an `indexOnly` run reads); a resource with none kept is
  recorded as failed (reprocessing it fixes that). The kept interpretation now includes the schema, so a
  JSON table is indexed as a table (`indexOnly` runs too; until now they re-indexed a JSON table as text)
- A child takes the resource's claim, so that it cannot write a run's sections back from an older
  interpretation. If the claim is held it requeues itself with a delay and counts nothing
- Children do not regather their dataset's `term_set`: that would read the dataset's every section again
  once per resource. Every dataset is gathered once before §6.1 at the end
- The parent job writes the metadata (§5.1) first: the PostgreSQL half of `reindex-metadata`'s dataset and
  resource writes
- Content analysis runs in one heavy child per worker, one request at a time, so parallelism is the
  number of worker tasks. On ADR-061 §Decision 6's estimate (over 14 hours for 150k resources on one
  thread), fitting in a night takes 2–3 workers. The worker count is raised only for the rebuild; §9
  measures the speed per task and estimates the time for 150k resources
- The parent job fails when the PostgreSQL search tables cannot be written (the analyser cannot be read, or
  `PG_SEARCH_PARALLEL` was removed). Ending quietly would leave the rebuild "preparing" with no children
- A card for the parallel index's status is added to the admin search index page
  (`dashboard/admin/search`), with the button that queues the rebuild (sysadmin only, `PG_SEARCH_PARALLEL`
  sites only). It shows the datasets in layer 1 against those to index, the resources with sections against
  those with content, datasets and resources with an old `analyzer_version` (sections are not counted: that would read all of
  layer 2), rebuild child jobs waiting, when statistics
  were last recounted, and the dictionary's size and highest ID (metadata terms put `term ID × 8 + field`
  in an int4, so the limit is about 270 million). When the counts agree and no jobs wait, the rebuild is done. The card rereads its status only
  while a rebuild is running. Writes after
  `PG_SEARCH_PARALLEL` is set (§5.1, §5.2) pick up only what something touches, so queue it once right after
  setting it (§9)
- **A rebuild records its own end.** Comparing counts alone cannot tell "still running" from "finished but
  some did not go in" when some resources failed or have content but no sections (extracted text that is
  only whitespace, for instance). So for the last rebuild, the time it was queued, the time it finished,
  its child jobs (done, failed, remaining) and the failed resources (dataset and resource names, reason) are
  recorded and shown on the card. Each child advances the counts when it finishes or fails; the last one
  queues §6.1 and §6.2, and when they finish the finish time is written. A finish time means it is done;
  failed resources are reprocessed one by one. The count comparison is for progress, and for checking
  nothing is missing after a rebuild
- The record is kept in `search_rebuild` (the last one only) and `search_rebuild_failure`. The total is
  written before the children are queued; written after, the last child could arrive before it. Queuing a
  rebuild before the previous one ends removes the previous record, and its children write sections but
  count nothing. A shortage of memory is left to the queue's retries and counted as a failure only on the
  last attempt. A child that goes dead because its worker died is never counted, and no finish time
  appears; that is rare, and queuing the rebuild again fixes it

Whether a rebuild fits in one night (8 hours) is one of stage 1's pass criteria (§9).

## 7. Search

Lives in `packages/api/src/services/search/pg/`. It does not implement `SearchAdapter`. Stage 2 removes
the search adapter boundary (ADR-061 §Stage 2), so it is built as service functions.

### 7.1 First-stage flow

1. Analyse the query with `metadata-query`, and turn it into term IDs with the dictionary
2. Count the matching datasets on layer 1, in a transaction with `SET LOCAL enable_seqscan = off` and
   `jit = off` (the cost of the disabled seq scan carries a statement past the JIT threshold, and the fused
   statement spent 0.8 s of 0.9 s compiling, on §8.4's synthetic data).
   **The AND (`term_set @>`) uses the `metadata-query` terms.** Today's OpenSearch accepts a match on any
   leg, and its dataset leg does not require stop words, so this must not be narrower. A match is
   `term_set @> terms` OR `tags @> ARRAY[the whole query]` (§4.2). A dataset matched by a tag counts as
   holding every word under word-count relaxation
3. Choose the path by count × mean sections (ADR-061 §Decision 3): score everything, or score candidates
   from layer 3. On the candidates path, also score every section of the top 100 datasets
   (`FULLY_SCORED_TOP_DATASETS`) by the sum of their metadata and resource scores (step 4's score without
   the sections), and take the best section over them and the candidates (ADR-061 §Decision 2). They are
   ordered as the datasets are ranked (ties by newest update, then by ID descending). The sections are
   read by `package_id` through a `LATERAL` with `OFFSET 0`, as the candidates are (without it the planner
   chose to read the whole GIN, and took 6.7 s on the synthetic data)
4. A dataset's score is the weighted sum of its metadata score, the maximum of its resources' scores and
   the maximum of its sections' scores. Weights are today's (resources 0.4, content 0.15). Metadata and
   sections are both scored with the `metadata-query` terms (sections are scored with OR, so keeping stop
   words such as 「する」「いる」, in nearly every section, made sections holding only those a content match.
   Today's `content-query` keeps stop words because its chunks need every term, where they do little harm). **The metadata and
   resource scores count only where every term is in those fields (the dataset's own fields, one
   resource's fields)**, as today's legs do with `cross_fields` and `operator: and`. Scoring some of the
   terms put a dataset holding part of them in its title above one holding all of them in a table's section
   (the golden set's value queries locally, −7.9 points from OpenSearch with AI; −0.3 once aligned).
   With the words relaxed (`minWords`), each word (whitespace-separated unit) scores on its own where all
   of its term IDs are in those fields, as today's legs do
5. Facets are counted over layer 1's matched set

A "word" for word-count relaxation (`minWords`) is, as today, a whitespace-separated unit
(`queryTerms`). One unit can become several term IDs; a unit is "held" when all of its term IDs are in
`term_set`. A unit whose terms are all dropped by analysis (stop words only) counts as held.

Variables held equal in stage 1 follow. All stay at today's OpenSearch configuration values. Changing
them would make it impossible to tell whether a quality difference came from the storage shape or from
the changed value.

- The fusion window (`FUSION_WINDOW = 50`), RRF constants, vector weight and ramp
- The word-count relaxation rule (`relaxedSteps`)
- Facet semantics (all BM25 matches plus the vector window)

Two variables change by ADR-061's decisions, and quality differences are read as coming from them.

- The unit of AND. Today every word is required per leg (the dataset, one resource, one chunk).
  PostgreSQL decides the match by every word across the whole dataset, takes AND per unit as today for the
  metadata and resource scores (step 4), and scores sections with OR (ADR-061
  §Decision 2)
- The unit of the content index: from 64KB chunks to sections at heading boundaries

Comparisons such as a window of 200 or a linear combination of scores come after stage 1 passes, on the
same harness.

### 7.2 Fusion

BM25 and vector fusion is one SQL statement (ADR-061 §Decision 4). The vector leg uses today's
`resource.embedding`, with the same `embedding_model` condition. Visibility and filters are applied once
on layer 1. The term side and the fusion are separate functions; the fusion statement embeds the term
side's CTEs.

- One statement returns the term side's top 50 and the vector side's top 50; the RRF sum is added in the
  application by `fuseRrf`, as `hybridSearch` does. It is arithmetic over 100 rows, no faster in SQL, and
  this keeps the formula and its tie order in one place
- Facets are counted over everything layer 1 matched, plus what only the vector window found (the same sum
  as today). The places below an area are counted over every resource of the datasets holding the area
  chosen, since layer 1's columns are unions per dataset; today's OpenSearch counts only the resources that
  hold it

### 7.3 What it returns

The same shape as `hybridSearch` (`HybridSearchResult`); the route returns `semantic` and `minWords` as
today. `matchedResources` holds the resources owning the best-scoring sections and those matched by
metadata. **Metadata highlights (`highlightedTitle` and so on) are not returned in stage 1.** The evaluation
metrics do not use them, so they are built in stage 2.

**Content snippets are built in stage 1** (the app-side highlighting of ADR-061 §Decision 4). The results
of `engine=postgres` carry no OpenSearch chunk IDs, so the result page could not show what a content match
held; they were brought forward.

- Fetched after the results are drawn, as today. `POST /api/v1/packages/highlights` with
  `engine: 'postgres'` and resource IDs returns a snippet per resource ID. Sysadmin only (as `engine=`)
- A snippet reads the resource's best-scoring section (§7.4's `bestUnits`) from its artifact, splits that
  text with the same analyser, and puts `<mark>` where its terms are the query's (`metadata-query`).
  Overlapping or touching marks become one. Length and start follow today's snippets (300 characters,
  60 before the first mark, or the start of its line when that is near)
- Document, table-profile and text sections (`source` 0–2) are covered. For tables and text, the lines are
  made again by the Index step's own functions to read the address: a table's from its profile artifact, a
  text's from the version file of its section. The head of an unprofiled table is read as the whole file
  (its lines are the file's, only the last line of the head shorter, so a section in it is where it was).
  The ZIP listing (`source = 3`) is not covered
- Reading stops at the section's line, at most 100 million characters (`HIGHLIGHT_MAX_READ_CHARS`). The
  second stage's cap (20 million) does not reach the later sections of a large workbook; an artifact of 32
  million characters was read to its end in 0.6 s

### 7.4 Second stage

`runPassageSearch` gains a path that picks passages from section rows. It reads the candidate
resources' sections from layer 2 (`resource_id = ANY(candidates) AND terms && query terms`), scores them
with the same formula as the first stage, reads the artifact at the best sections' addresses and
returns their text. The result's `via` is `'units'`.

- It covers, as today, only resources with a document artifact (`getDocumentTexts`). Adding tables and
  text formats would change what is compared. Only section rows with `source = 0` are read
- The first stage is §7.1's result (OpenSearch's results are not used as candidates)
- The artifact is read from the start with today's `readDocumentBlocks`, advancing to the section's
  address and cutting there. Whether the later sections of a long PDF exceed 500 ms is measured in §9.
  Changing the artifact's format if they do (one zstd frame per block) is decided in a separate PR
- Per-resource counts, neighbouring windows, the character budget, citations and the cursor
  (`encodeSectionCursor`) are shared with today's path
- Each resource's best sections are read, up to the per-resource count. A passage's text is the whole
  section, cut to the character budget (the same `cutAt` as today's path)
- Passages are ranked, as on today's path, by the RRF of the passage's score rank and its resource's rank
  in the first stage. The passage's score is the section's BM25 as it is (today's `passageScores` is not
  used)
- A passage's `words` (the matched words as written) are found as today's letter-scanning path finds
  them: the query's words (`queryWords`) looked for in the section's text by their letters. Highlighting
  by the analyser comes in stage 2 (§7.3)

## 8. Parallel comparison

### 8.1 Entry point

`engine=postgres` is added to `GET /api/v1/packages` and `GET /api/v1/passages`.

- Accepted only with a sysadmin token or session. Otherwise `403` (`SysadminRequiredError`); on sites
  without `PG_SEARCH_PARALLEL`, `400` (`ValidationError`)
- The response shape is unchanged, with `engine`, `tookMs` (time inside the API from entering the search
  function to leaving it) and `route` (score everything or score candidates) added. Responses to today's
  calls without `engine` do not change
- `engine=opensearch` is accepted too, adding the same fields to today's search, so that the evaluation
  harness (§8.2) collects both `tookMs` measured alike
- Not with `my_org` (`400`): layer 1 holds published datasets only
- Not exposed on MCP

### 8.2 Evaluation harnesses

`eval:search` and `eval:passages` gain `--engine opensearch,postgres`, send the same queries to both and
print them side by side. The token is `KUKAN_TOKEN` (as in `eval:suggest`).

- Output: overall (nDCG@10, Recall@10) and per type for each engine with AI off and on, p50 / p95 of
  `tookMs` (per route), and the difference between them (points)
- `eval:passages` sorts missed queries into "missed in the first stage", "ranking in the second stage"
  and "term mismatch" (ADR-061 §Stage 1), and prints the first-stage miss rate separately.
  A first-stage miss is judged on the candidates the second stage reads (the first 20 matched resources of
  the top 10 datasets of a relaxed dataset search). When the first stage found the right resource and the
  top k hold no right passage, it asks again with `k` at its limit (20), `per_resource` at 3 and then 20
  (at 20 alone, one resource's sections can fill the list). Returned then, the miss is ranking in the second
  stage; not returned, a term mismatch

### 8.3 Matching `_explain`

`packages/api/scripts/compare-explain.ts`. For the golden set's queries, it takes per-term, per-field
scores of the dataset leg from OpenSearch's `_explain` of the top datasets, and lines them up against the
breakdown of PostgreSQL's metadata score. Lucene's rounding of document length to one byte is not
reproduced; the resulting difference is tolerated (the tolerance is a constant in the script). How the
tags group adds to the score (§4.2) is matched here too.

### 8.4 Synthetic data and the vector index

`packages/api/scripts/seed-synthetic-search.ts` loads synthetic data for 150k resources (the same
distribution as the spike's `units.mjs`) into an empty DB in the production table shapes.
`bench-pg-search.ts` calls the functions of §7 directly and takes p50 / p95 per path, layer 3's
recall@20 (against exact scoring) and `EXPLAIN` under the CM condition. The spike harness is not kept in
step with the production tables.

ADR-061's stage 1 conditions include "fusion within p95 500 ms with an HNSW index on the vectors".
`resource.embedding` has no fixed dimension, so HNSW cannot be built on it as is. For measurement, a
partial expression index cast to the site's model dimension (filtered by `embedding_model`) is created by
the procedure in `bench-pg-search.ts`. Whether to keep a permanent index (including rebuilding it when
the model changes) is decided in stage 2.

## 9. Measurement and pass criteria

The pass criteria are those of ADR-061 §Stage 1. This spec adds only where they are measured.

- **Real data**: on an environment with plenty of text, set `PG_SEARCH_PARALLEL`, rebuild with §6.3, confirm
  on the card that it finished, then measure. Whether the working set fits in the ACUs (or the instance's memory) is checked by
  `pg_statio_*` hit rates and the sizes of tables and indexes. That site's web and worker memory is
  sized with the dictionary (+140MB) in mind
- **Synthetic data**: §8.4 on a temporary DB. If measured on Aurora, create the temporary resources with
  stage 0's `aurora.sh` and delete them afterwards
- **Analyser startup**: on web (Lambda Web Function, and ECS with 1024MB or more), the time and RSS of the
  first `engine=postgres` call. Small ECS (512MB) does not build the dictionary (ADR-061's stage 0
  verdict)
- **Rebuild**: measure the speed per task and estimate the time for 150k resources (§6.3)
- **Refilling layer 3**: measure the refill's time after a full rebuild, and the worker's peak memory
  (§6.2). The prototype on 150k synthetic resources scored in 134 s by reading once (reading included),
  peaking at 565MB RSS (heaps in one group); in SQL it was expected to take about 23 hours. As implemented, refilling an
  emptied layer 3 took 1,408 s with the statistics' recount, peaking at 641MB RSS, and gave the prototype's
  43 million rows
- **Section boundaries**: the distribution of section lengths on real data, to decide the upper and lower
  bounds. Documents and tables (source 1) are compared separately, by characters, by term count (`dl`) and
  by distinct terms per section. A table section's characters include the column name a value line
  repeats every 120 characters and the separators between values. Which columns go in is decided by their
  roles: none but names, categories and free text (no numbers, identifiers, dates and so on; ADR-063). So
  the same 4,000 characters hold a different amount of content and a different spread of terms than in a
  document, and depend on how well the roles were inferred. The ranks of the golden set's table-finding queries are compared with OpenSearch's too. If
  tables alone are off, their upper bound is set again, or they are cut by term count instead of
  characters
- **Fully scoring the top 100** (§7.1 step 3): on real data, compare recall@20 and time for single common
  terms, varying the number of fully scored datasets (0, 100, 200). Also count the datasets that tie on
  the metadata score. On the synthetic data there were 50–85, and 100 covered them
- **Highlights**: compare the time to build one page of results' fragments with OpenSearch's, on the same
  queries (§7.3). OpenSearch builds them from the chunks' text in its index; PostgreSQL reads the artifact
  again at the best section's place, adding the storage read and the analysis
- **Analysis process**: loading the dictionary adds about 200MB to the heavy process. Measure how often,
  and how long, it reloads the dictionary after a large table's interpretation takes it past the restart
  threshold (`HEAVY_RESTART_MB`)

## 10. Recording the verdict

The figures and verdict are added to ADR-061 as "the verdict of stage 1" (written like stage 0's). If it
fails, follow ADR-061 §If it fails and write there what happens to the tables and writes added in
stage 1 (the analyser and dictionary used by A' stay). If it passes, add stage 2's sections to this spec.
