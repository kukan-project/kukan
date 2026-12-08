# Phase Vocabulary-Location: Read Latitude and Longitude Columns as a Location, and Add a Geometry Column to the Preview — Implementation Spec

> **Goal**: In CSV, Excel and JSON tables, infer a pair of latitude and longitude columns as the
> vocabulary concept "location", and add a `geometry` column of points to the preview Parquet, so that
> maps, the Data API and GIS tools handle locations with the same parts as GeoJSON (ADR-066). **It runs
> even on sites that enable no pack, and ships as experimental like the rest of the vocabulary.**
> ADR-073 §10 is authoritative for design decisions.
>
> The Japanese version (`docs/specs/jp/`) is authoritative; this is a translation for reference.

## 1. Prerequisites

- **ADR-073 step 1 (1a–1c) is implemented.** The profile's columns have a `vocabulary`, shown on the
  public page, the "Table settings" tab and the search filters ("Area", "Column meaning"). Human
  settlement (`column_settings.concepts`, step 2) does not exist yet
- **Vocabulary inference runs only on sites with an enabled pack.** `profileTable` calls
  `readVocabulary` only when `vocabularyPacks.length > 0`. The profile's `registry` (registry state) is
  not written either when there is no pack
- **The preview Parquet is written before the profile.** `writeTable` calls `profileTable` after
  `COPY t TO …`. Vocabulary inference is inside the profile
- **Layer 2 ingests the preview Parquet as is.** `ingest.ts` reads it with
  `SELECT * FROM read_parquet(…)` (the retry and rebuild paths also interpret the version again and read a
  Parquet of the same shape)
- **GeoJSON geometry columns (ADR-066) are implemented.** For a column of type `geometry`, the web
  preview cell, the map, type handling and the Data API output already branch on the type.
  `geometry_lon` and `geometry_lat` carry the `fromShape` mark and are excluded from settled types
  (`canSettleColumn`)
- **Points can be made in core DuckDB.** `ST_Point` exists only in the spatial extension, but
  `ST_GeomFromGeoJSON(json_object('type', 'Point', 'coordinates', [lon, lat]))` works in core: about
  40ms for a million rows (2026-12-07, `@duckdb/node-api` 2.0.1)
- **Reading vocabulary again (`refresh-vocabulary-profiles`) interprets again every table whose
  profile has a different state** (`requestVocabularyRefresh`, `rebuildOnly`)

### 1.1 Decisions

| #   | Question                     | Decision                                                                                                                                                                |
| --- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Sites with no pack           | **Infer** (ADR-073 §10). The old Japanese datum and country ranges are used only when their pack is enabled                                                             |
| 2   | Where judgment runs          | **Before the COPY**, to put the geometry column into the Parquet (§5.1)                                                                                                 |
| 3   | Mark on the geometry column  | **`fromLocation`**. Like `fromShape`, told apart by a mark rather than by name (§5.2)                                                                                   |
| 4   | Layer 2                      | **Leave marked columns out of ingest** (§6)                                                                                                                             |
| 5   | The version's schema         | **The geometry column is in it too** (marked), keeping one reader for the preview                                                                                       |
| 6   | State                        | **Keep the location rules' version apart from the pack state (`registry`)** (§7.1)                                                                                      |
| 7   | What is worked out again     | **Only tables with a pair of column names that are latitude/longitude clues, and tables with a location** (§7.2)                                                        |
| 8   | Two or more pairs in a table | **No geometry column.** The pairs are recorded as "several candidates" (§4.4)                                                                                           |
| 9   | Out of scope                 | Human settlement of the datum, conversion from the old Japanese datum, value-only pairs, the screen proposing settled types (all ADR-073 step 2 or pack additions, §11) |

## 2. Terms

| Term                    | Meaning                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| Clue pair               | A column whose name names latitude, paired with one whose name names longitude (§4.1)                    |
| Location pair           | A clue pair that met the value rules (§4.2). The source of the geometry column                           |
| Geometry column         | The `geometry` column made from a location pair and added to the preview Parquet (marked `fromLocation`) |
| Location rules' version | The version of the column-name clues and value rules. Changing it interprets again the tables of §7.2    |

## 3. Steps and PRs

| PR  | Contents                                                                                                                                                  | Packages                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 1   | Types for the concept `location`, column-name clues (§4.1), pair judgment (§4.2–4.4, pure functions), the location rules' version                         | `packages/vocabulary`, `shared` |
| 2   | Interpretation: judgment before the COPY, the geometry column, the schema mark, recording in the profile (§5). Leaving marked columns out of layer 2 (§6) | `apps/worker`, `packages/lake`  |
| 3   | Working out again: separate state and narrowed targets (§7)                                                                                               | `packages/api`, `apps/worker`   |
| 4   | Display and search: the column list, the value of the "Column meaning" filter (§8)                                                                        | `apps/web`, `shared`            |

PR 2 has no use without PR 1, so 1 and 2 may be combined. PR 2 and PR 3 go into the same release:
with PR 2 alone, existing tables have no geometry column until someone reprocesses them. The
implementation combined 1–4 into one PR.

## 4. Judgment (`packages/vocabulary`)

### 4.1 Column-name clues

Column names are normalized with NFKC and lowercased before matching. The lists are per language and
held in the core (ADR-073 §10).

| Axis      | Matching column names (after normalization)                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Latitude  | Contains `緯度`, `北緯` or `南緯`. Equal to `latitude` or `lat`, or `lat` next to a separator (`_`, space, `(`). `座標lat`. Ends with `10進_y` or `60進_y`                |
| Longitude | Contains `経度`, `東経` or `西経`. Equal to `longitude`, `lon`, `lng` or `long`, or one of them next to a separator. `座標lng`, `座標lon`. Ends with `10進_x` or `60進_x` |

- **Column names of only `x` or `y` are not clues** (they may be plane rectangular coordinates; both
  BODIK files in the measurement were)
- **Columns split into degrees, minutes and seconds are left out.** Names containing `(分)`, `(秒)`,
  `分(`, `秒(` or `確度`. If only the `(度)` columns remain, their values are integers only and they
  fail §4.2
- **Making pairs**: with one latitude column and one longitude column, they are the pair. With two or
  more, columns whose names are the same once the clue is removed (the stem) are paired
  (`教育機関_緯度` and `教育機関_経度`). Columns that cannot be paired by stem are not paired
- **Datum clues**: a pair whose names contain `日本測地系`, `旧測地系` or `tokyo datum` (also `tokyo_datum`, separated by `_`), or start with
  `日本_`, proposes the old Japanese datum. `世界測地系`, `wgs84`, `jgd2000` and `jgd2011` are a basis
  for the world geodetic system. With neither, the default world geodetic system is taken. A pair in
  the old Japanese datum gets no geometry column in this phase (§11). The reason left undecided is
  written `other-datum` (a datum other than the world geodetic system): the core names no country's
  datum, and the old Japanese datum gets its name as a scheme when the Japanese pack adds it
- **Representation clues**: a pair containing `60進` is recorded as proposing a representation other
  than decimal degrees, and gets no geometry column

The function is `locationClues(names: string[]): CluePair[]`. Judgment in the worker (§5) and choosing
targets to work out again (§7.2) use the same function.

### 4.2 Value rules

For each of the two columns of a clue pair, the following are counted over the whole table (one
aggregate, §5.1).

| Counted                | Definition                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| Rows with a value      | Rows that are not NULL                                                                              |
| Zero rows              | Rows whose value is 0. Excluded from the denominator (`0,0` stands in for empty)                    |
| Rows within range      | Latitude from −90 to 90, longitude from −180 to 180, and not 0                                      |
| Integers only          | Whether every row with a value is an integer                                                        |
| Rows that make a point | Rows where both columns of the same row are within range and not `0,0` (counted once for the table) |

A clue pair is a location pair when all of the following hold.

- Both columns have a numeric DuckDB type (integer, decimal or floating point)
- In both columns, rows within range are at least 90% of "rows with a value − zero rows"
- The number of distinct values does not matter. A list of one or two places gets shapes if the column
  names say latitude and longitude. Distinct values are asked only of pairs with no column-name clue
  (a follow-up, §11; ADR-073 §10)
- Neither column is integers only
- Both columns have at least one row with a value (columns with every row empty are not inferred)
- At least one row makes a point. Shares per column alone would pass a table whose latitude-only rows
  and longitude-only rows are separate, and it would show in search as a table with a location while
  every shape is NULL

Pairs that fail are not recorded, except for one case, recorded as a candidate with a reason (used in
the step 2 screen to propose settled type `double`).

- **A pair that became a string column because non-numeric values are mixed in**: either column is
  VARCHAR, and at least 90% of its non-empty values read as numbers (`TRY_CAST(… AS DOUBLE)`). The
  reason is `not-numeric`

Swaps (a latitude column in the longitude range), the missing value `-9999` and degrees-minutes-seconds
strings fail the range condition. No rules are added to rescue them (ADR-073 §10).

### 4.3 Shape of the inference

A location pair is written into the profile `vocabulary` of each of its two columns. Today's
`columnVocabularySchema` requires administrative-area evidence (`share`, `levels`, `periods` and so
on), so it becomes a union split by `concept`.

```ts
// administrative area (today's shape) | location
const locationVocabularySchema = z.object({
  concept: z.literal('location'),
  scheme: z.string(), // 'world-geodetic'
  representation: z.string(), // 'decimal-degrees'
  kind: z.literal('point'),
  axis: z.enum(['lat', 'lon']),
  /** The other column of the pair */
  pair: z.string(),
  /** Basis of the datum: 'default' | 'column-name' */
  schemeBasis: z.enum(['default', 'column-name']),
  /** Rows within range / (rows with a value − zero rows) */
  share: z.number().min(0).max(1),
  /** Why it was not decided: several candidates, a string column, and so on */
  undecided: z.enum(['several-pairs', 'not-numeric', 'sexagesimal', 'other-datum']).optional(),
})
```

- Old profiles (whose `concept` is administrative area) still read. `publicVocabulary` does not return
  a location with `undecided` either (the same treatment as an administrative area with
  `alternatives`)
- The table's location is held at the top of the profile as `location`

```ts
location: z.object({
  rules: z.string(), // the location rules' version
  /** The pair the geometry column was made from; absent, there is no geometry column */
  pair: z.object({ lat: z.string(), lon: z.string(), geometry: z.string() }).optional(),
  points: z.number().int().nonnegative().optional(), // rows whose shape is not NULL
  /** [west, south, east, north], from rows with a shape only */
  extent: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
}).optional()
```

`location` is written even for tables with no clue pair (`{ rules }` alone), so that choosing targets
to work out again (§7.2) can read whether a table was seen under the current rules.

### 4.4 Two or more pairs

A table with two or more location pairs gets no geometry column. The columns of each pair are recorded
with `undecided: 'several-pairs'`, for a person to choose on the step 2 screen. In the measurement, the
only files with two or more name pairs were the 2 that split degrees, minutes and seconds, which §4.1
leaves out.

## 5. Interpretation (`apps/worker`)

### 5.1 Order

`writeTable` runs in this order.

1. `locationClues` finds the clue pairs (column names only; DuckDB is not read)
2. If there are any, one `SELECT` takes the aggregate of §4.2 and decides the location pairs
3. With exactly one location pair, add the geometry column to `t` itself:
   `CREATE OR REPLACE TABLE t AS SELECT *, <shape> AS "<geometry column>" FROM t`. `writeTable` keeps the
   Parquet, the schema and the profile from disagreeing by having all three read the same `t`; adding the
   column only to the COPY's `SELECT` would leave it out of the schema and the profile. Also add
   `{ name: <geometry column>, duckType: 'GEOMETRY' }` to the column list `writeTable` was given
4. Write with today's `COPY t TO …`
5. `describeColumns` (the geometry column comes in as type `geometry`). Mark the geometry column
   `fromLocation: true`
6. `profileTable`. Write the result decided in 2 into the columns' `vocabulary` and the top-level
   `location`, counting `points` and `extent`

**No view, and no `ALTER TABLE … ADD COLUMN` with `UPDATE`.** The profile uses DuckDB's `rowid` as the row
number (`freeRowid`, thinning the sample rows). A view has no `rowid`, and `UPDATE` rewrites rows and shifts
`rowid` (in a 1,000-row table, 0–999 became 1000–1999). Recreating the table numbers `rowid` from 0 again and
keeps the row order (3 million rows, 0 out of order, 85ms; 2026-12-07, `@duckdb/node-api` 2.0.1). It is the
same shape a reader uses to drop trailing notes (`cutFooter`).

If 1–3 throw, go on to 4 without a geometry column; `CREATE OR REPLACE` leaves `t` unchanged when it fails. As
with a profile failure, location is material for search and display, not a reason to stop the preview.
`location` then holds `{ rules }` alone.

Steps 1–6 run even on sites with no pack. `readVocabulary` (administrative areas) is called only with a
pack, as today. Steps 1–5 also run for a caller that asks for no profile (layer 2's retry and rebuild
interpretations): were the geometry column to depend on the path that wrote it, a version's schema
would differ from path to path.

### 5.2 The geometry column

- The column is named `geometry`. If the table already has a column of that name, a suffix is added as
  for duplicate headings: `geometry_2`, `geometry_3`
- The value is
  `ST_GeomFromGeoJSON(json_object('type', 'Point', 'coordinates', [lon::DOUBLE, lat::DOUBLE]))` only
  for rows where both columns are within range and not `0,0`; otherwise NULL
- No coordinate reference system is attached (GeoParquet reads it as CRS84; ADR-066)
- The schema column is marked `fromLocation: true`. Type `geometry` is never a settled type
  (`canSettle`), so `canSettleColumn` is not changed
- The original latitude and longitude columns are not changed

The mark added to `resourceColumnSchema`:

```ts
/**
 * A point made from a pair of latitude and longitude columns (ADR-073 §10): written
 * into the preview only, never into layer 2, and never settled.
 */
fromLocation: z.literal(true).optional(),
```

### 5.3 JSON tables

JSON tables (ADR-063 §decision 10) go through the same path. However, **no clue pairs are looked for in a
table that already has a column of type `geometry`.** A GeoJSON FeatureCollection's features already have
shapes (the `geometry` column), and latitude and longitude in `properties`, if any, overlap them.
`addLocation` skips the judgment by the columns' types, so the reader passes nothing. A reader that makes
shapes added later cannot forget to pass it and end up with a second point column.

The presence of a `fromShape` column is not used to tell. `fromShape` marks only a point's coordinate
columns, and a FeatureCollection of polygons alone has none: judgment would run on a polygon table with
latitude and longitude in `properties`, adding a point geometry column beside the polygons. A column of
the shape type is there in a FeatureCollection of polygons too.

## 6. Layer 2 (`packages/lake`)

- **Ingest leaves `fromLocation` columns out.** `SELECT * FROM <source>` in `ingest.ts` becomes
  `(SELECT * EXCLUDE (<columns>) FROM read_parquet(…))` when there are columns to leave out
- **The column comparison (`describeColumns`) and the `MERGE` use the columns after leaving them out.**
  The primary-key check reads the Parquet as it is, but a geometry column is never a key (next item)
- A geometry column is never a primary key (the worker's `describeColumns` does not count distinct
  values of type `geometry`; ADR-066). The primary-key candidate screen also leaves it out by type (`unkeyableTypes` in
  `table-settings.tsx`)
- **How the columns to leave out are passed**: `writeTable` writes them into the Parquet's key-value
  metadata (`kukan_lake_left_out`, a JSON array of column names), and `ingestParquetVersion` reads it
  with `parquet_kv_metadata`. There are three ingest calls (the ingest inside interpretation,
  `onTable(parquetPath)`; the retry's `t.parquetPath`; the rebuild's `use(parquetPath)` in
  `lakeVersionReader`). Each receives only the Parquet path, and passing the schema would thread an
  argument through about nine files. Missing one shifts the columns, and type checking does not catch
  it. With the file itself saying which columns to leave out, there is one place that writes and one
  that reads, and a new path cannot forget it. Only `writeTable`, which made the geometry column,
  writes the mark

If the `fromLocation` column were not left out, the order of layer 2's columns would change with the
presence of a shape, and diff columns would shift. An integration test ingests a table with
a geometry column and confirms the DuckLake table has no `geometry` (§9).

## 7. Working out again (`packages/api`, `apps/worker`)

### 7.1 Separate states

- **The location rules' version** is held in `packages/vocabulary` as `LOCATION_RULES_VERSION`. It is
  not part of the pack state (`registry`, `rules@<RULES_VERSION>;JP@…`), so that enabling a pack does
  not redo every location inference
- The profile's `location.rules` records the version at interpretation (§4.3)

### 7.2 Targets

The `refresh-vocabulary-profiles` job chooses, besides today's choice by pack state, the following
tables.

- Tables whose `profile -> 'location' ->> 'rules'` differs from the current version (absent included),
  and
  - whose current version's schema column names give a pair to `locationClues`, or
  - whose profile has a location pair (`profile -> 'location' -> 'pair'`), for when changed rules drop
    it

Column names are judged in JS (the same function is not written again in SQL). Rows are read in pages
as in `requestVocabularyRefresh`, and `rebuildOnly` is queued only for candidates. A table hit by both
choices is queued once.

Tables whose location rules' version alone is old and that have neither a clue pair nor a location pair
are not interpreted again. Their `location.rules` stays old, but they no longer meet the choice, so each
start only reads them. If the volume becomes a problem, add a statement that rewrites only their
`location.rules`.

At the first release no table has `location`, so only tables with a clue pair are interpreted again. In
the measurement that was 28% of municipal tables and 2% of national ones.

## 8. Display and search (`apps/web`, `shared`)

- **Column list**: location columns show in the same form as administrative areas. The concept ("Location",
  "Administrative area") is a badge, and the scheme, the way of writing and the axis follow in small type, joined
  by `›` from the top level down ("Location" World geodetic system › decimal degrees › latitude): written as one
  run of text, the levels could not be told apart. The datum needs telling apart once the old Japanese
  datum comes in. Only for what `publicVocabulary` returns (the axis passed as `axis`). The geometry column shows like ADR-066's `geometry` column
- **"Column meaning" filter**: `vocabularySearchFields` adds location to `vocab_meanings` as
  `location:point`. The label is the concept's name, "Location" ("Column meaning" is counted per concept, 1c spec §5.2), with the same experimental mark as
  today's filters
- **Columns the reading made**: the point column (`fromLocation`) and ADR-066's point coordinates (`fromShape`)
  are not in the original file. The preview table's heading, the field list and the table settings give them the
  same "Added" badge, and the preview shows their values in a lighter colour. Not a background colour, which the
  primary key and row hover use
- **Map**: a table with a location's point column (marked `fromLocation`) gets a "Map" tab in its preview,
  ordered as a GeoJSON's are: original, map, table view. It still opens on the table view (only a GeoJSON
  opens on its map). The points are read from the preview Parquet with hyparquet, and the popups show the
  row's other columns; the map drawn is ADR-066's. Every row and column is read for the popups, so a table
  of more than 100,000 rows or 2,000,000 cells (rows × columns) is not drawn, and the reader is pointed
  to the table view. A map made in a hidden tab measures its box again and fits its points when the tab shows (Leaflet
  measures its box once)
- **OData**: rows come from the preview Parquet, so the geometry column appears as a WKT string
  (`Edm.String`, `POINT (139.76 35.68)`; `ST_AsText` in `pageColumns`), like ADR-066's geometry column. No change. When a rules version decides or drops a pair,
  the columns change without a new version
- **MCP**: `get_resource_schema` shows the geometry column as `geometry`, and location columns through
  `publicVocabulary`. No change
- The extent is not shown in this phase. It is kept in the profile for later

## 9. Tests

- **`locationClues`**: column names seen in the measurement (`緯度`/`経度`, `地点緯度`, `住所_緯度`,
  `lat`/`lng`, `Latitude`, `緯度(世界測地系WGS84 10進数)`, `北緯`/`東経`, `世界_10進_Y`/`世界_10進_X`,
  `日本_60進_Y`, `座標Lat`/`座標Lng`) and names that must not match (`X`/`Y`, `東経110度CS`,
  `発生緯度(分)`, `TranslationCode`, `Population`). Pairing by stem
- **Value rules**: out of range (swaps, `-9999`), every row empty, integers only (`35`/`138`), `0,0`
  rows, a pair whose latitude-only and longitude-only rows are separate so that no row makes
  a point, a column with some strings mixed in (`not-numeric`), a `60進` pair, a `日本_` pair.
  Passing: a list of one or two places
- **Worker integration**: interpreting a latitude/longitude CSV gives a preview Parquet with
  `geometry`, NULL for out-of-range, empty and `0,0` rows; `fromLocation` on the schema; the suffix
  when the table has a column named `geometry`; it runs on a site with no pack; when judgment throws,
  the preview is written without a geometry column; a FeatureCollection of polygons alone with
  latitude and longitude in `properties` gets no point geometry column
- **Layer 2**: ingesting a table with a geometry column leaves DuckLake without `geometry` and with the
  original latitude and longitude columns
- **Working out again**: among tables with an old `location.rules`, only those with a clue pair or a
  location pair are queued. A choice query is added, so `sql-shape.integration.test.ts` pins the SQL
- **Search**: `vocabularySearchFields` gives `location:point`, and not for a location with `undecided`

The measurement's material (e-Gov and BODIK CSVs) is not committed. Test values are hand-written in the
shapes the measurement saw.

## 10. To confirm (during implementation)

- **OData page budget**: `estimateRowBytes` estimates a row's size from the original file's size, adding
  the column names but not their values. The geometry column's value is a WKT string of about 30–45 bytes a
  row (depending on the digits of the coordinates), around 10% of a facility list's row (a few hundred
  bytes). Measure on tables with many rows whether
  the estimate's margin (`pageRowsWithin`) holds it
- **Preview Parquet size and interpretation time**: on a CSV near the limit (100MB), compare with and
  without the geometry column

Confirmed (2026-12-07): the version gate's (`version-gate.ts`) inputs are the measurement of the bytes, the
format and the primary key, not the schema's columns. Diffs are built from layer 2, so the geometry column
does not appear in them. The primary-key candidate screen leaves out type `geometry`.

## 11. Follow-ups (outside this phase)

- **Human settlement of the datum, and conversion from the old Japanese datum**: settle the pair and
  scheme on ADR-073 step 2's "Table settings" tab (`column_settings.concepts`, no new version). The old
  Japanese datum goes in the Japan pack, after comparing the three-parameter formula's precision with
  the Geospatial Information Authority of Japan's conversion
- **Settled-type proposals**: propose settled type `double` for `not-numeric` pairs on the step 2 screen
- **Value-only pairs**: judgment when a pack has a country range (ADR-073 §10). Add the range to the
  Japan pack
- **Later representations**: degrees-minutes-seconds strings, sexagesimal values written as decimal,
  degrees, minutes and seconds in separate columns
- **Plane rectangular coordinates**, **matching against boundaries**, **geocoding** (ADR-073 open
  issues)
