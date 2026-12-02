# ADR-066: Keep GeoJSON shapes as a table column (GEOMETRY)

## Status

**Accepted** — 2026-11-29 (proposed 2026-10-11), implemented

Revised for DuckDB 2.0 (conversion by the core's functions; GeometryCollection enters the table; how a table
cell shows a shape decided) — 2026-11-29

When a GeoJSON FeatureCollection is read as a table (ADR-063 §Decision 10), each feature's shape is kept in
the table as a **`geometry` column**. Its type is DuckDB's core `GEOMETRY` (WKB inside), and the preview
Parquet is written with GeoParquet metadata. Points, lines, polygons and their collections all go into the
same column.

DuckDB's spatial extension is not used. In DuckDB 2.0 the `GEOMETRY` type, GeoParquet reading and writing,
and conversion to and from GeoJSON (`ST_GeomFromGeoJSON`, `ST_AsGeoJSON`) are all in the core, so every
DuckDB in play — worker, API and browser — builds shapes and turns them back into GeoJSON without spatial.

The Data API and MCP return shapes as GeoJSON geometries, and OData as WKT text. The table preview shows a
shape as an icon that opens a small map. The Point columns `geometry_lon` and `geometry_lat` stay.

This ADR amends ADR-063 §Decision 10 ("line and polygon coordinates are not put in the table").

## Context

### 1. Where things stand

Under ADR-063 §Decision 10 a GeoJSON FeatureCollection became a table whose rows are the features'
`properties`. Of the shapes, only Point coordinates are kept, as `geometry_lon` and `geometry_lat`; lines and
polygons leave only the list of shape kinds (`ResourceSchema.geometryTypes`). Lines and polygons were kept
out for two reasons:

- the column types, OData, the field list and the profile know scalars only
- coordinates are most of a file's bytes, and would overflow the preview pages, read a row group at a time,
  and OData's pages

As a result, line and polygon features cannot be located through the Data API or OData. The only way to see
them on a map is the map preview, which reads the whole original GeoJSON.

### 2. What changed — core GEOMETRY in DuckDB

The plan was to bundle the spatial extension (81MB) into the images, convert with `ST_GeomFromGeoJSON` and
write GeoParquet. DuckDB 1.5 brought the `GEOMETRY` type and GeoParquet into the core, and 2.0 added GeoJSON
conversion both ways. With `@duckdb/node-api` 2.0.1 (worker, API, layer 2) and DuckDB-WASM in the browser
(2.0.1 inside), the following was checked without spatial:

| Capability                                                                                                   | How it was checked            |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `ST_GeomFromGeoJSON`, `ST_AsGeoJSON` (all seven kinds, 3D coordinates, a polygon with a hole, empty shapes)  | core only, and in DuckDB-WASM |
| `COPY … (FORMAT parquet)` writes GeoParquet `geo` metadata (WKB, shape kinds, bbox, version 1.0.0) by itself | `parquet_kv_metadata`         |
| A column read back has the type `GEOMETRY('OGC:CRS84')` (GeoParquet's default reference system)              | `typeof`                      |
| `ST_AsText`, `ST_AsWKB`, `ST_GeomFromWKB`, bbox overlap (`&&`, `ST_Intersects_Extent`)                       | `duckdb_functions()`          |
| Loading into DuckLake (layer 2), reading back, `IS DISTINCT FROM`                                            | a local DuckLake              |

The core lacks `ST_X`, `ST_Y` and the spatial functions that work on the shapes themselves (`ST_Intersects`,
`ST_Contains`, `ST_Distance`, `ST_DWithin`, `ST_Area`, `ST_Centroid` and so on).

On speed: 25,000 polygons (about a million points, a 30MB GeoJSON) became shapes in 0.22s on one thread, and
went back to GeoJSON in 0.06s. Within the one-object JSON cap (32MB, ADR-063 §Decision 10), reading the file
costs more.

The browser's hyparquet (the first page in ADR-048) reads GeoParquet metadata and returns a shape column as
GeoJSON objects.

### 3. How BI tools receive shapes

The public documentation of BI tools that read tables over OData was checked (2026-11-29). None says it
reads OData's spatial types (`Edm.Geography` and so on) in a form its maps can use.

- **Power BI and Excel (Power Query)**: the OData connector's documentation says nothing about spatial types.
  There is a function that reads WKT (`Geography.FromWellKnownText`, returning a record of `Kind`,
  `Longitude` and `Latitude`), and none that reads GeoJSON. The standard map visuals draw from numeric
  latitude and longitude columns or place names
- **Tableau**: OData is extract-only and is not on the list of sources whose shapes Tableau reads directly.
  The functions that make shapes are `MAKEPOINT`, from numeric latitude and longitude, and `PARSE_WKT`, from
  WKT text. GeoJSON is read only as a file

## Options considered

### A) Bundle the spatial extension

The worker and web images each grow by about 81MB (`LOAD` takes 35ms, +25MB resident). Spatial search
(`ST_Within` and so on) could be added as is later. Conversion and writing back to GeoJSON are in the core,
so it is not needed now.

### B) Write the conversion by hand

Assemble WKT from the GeoJSON coordinates in SQL (the 1.5-era plan: about 15 lines, matching spatial's WKB in
all eight cases), or own WKB assembly and GeoJSON output in TypeScript (with hyparquet's `wkbToGeojson`).
With the same functions in the core, there is no reason to own one.

### C) Core GEOMETRY with the core's GeoJSON conversion — adopted

Pass a feature's `geometry` as JSON to `ST_GeomFromGeoJSON`, and return shapes through `ST_AsGeoJSON`. No
conversion code of our own.

### D) Keep coordinates as JSON text in one column

No new type, but no GeoParquet, no bbox, and no way to narrow by location through the Data API. It leads
nowhere toward spatial search.

## Decision (proposed)

### 1. Add a `geometry` column

A FeatureCollection's table gains a `geometry` column (DuckDB `GEOMETRY`), converted from each feature's
`geometry` by `ST_GeomFromGeoJSON`. Points, lines, polygons and their collections all go into it.

- The column is named `geometry`. A `properties` column of the same name is told apart by suffix, as the
  existing rule does (ADR-063 §Decision 10)
- A feature whose geometry is `null`, or cannot be converted, gets NULL rather than stopping the table.
  `ST_GeomFromGeoJSON` throws on a JSON `null` and on a malformed shape alike
  (`{"type":"Point","coordinates":[1]}`, an unknown `type`, a missing `type`), so the conversion is wrapped
  in `TRY(…)`
- **GeometryCollection goes in too.** The core's conversion, hyparquet, the map (Leaflet) and WKT all
  handle it
- **Point's `geometry_lon` and `geometry_lat` stay.** Display alone would not need them — the core has no
  `ST_X` or `ST_Y`, but `(ST_AsGeoJSON(geometry)->>'$.coordinates[0]')::DOUBLE` extracts the value, and
  sorting or filtering 100,000 points that way took about 20ms. They stay for reasons outside display: BI
  maps and `MAKEPOINT` take numeric latitude and longitude columns (Context §3), and OData's `$filter` can
  only name columns that exist. In Data API SQL, `geometry_lat BETWEEN …` is far easier to write, and a
  numeric column carries range statistics. The two columns have been public since v0.34.0, so removing them
  would be a breaking change. For points the information overlaps; the numeric columns serve filtering and
  BI, the `geometry` column the shape itself. If usage shows they are not needed, removal is decided again
  later
- **The coordinate reference system is GeoJSON's (RFC 7946, longitude and latitude in CRS84), and the column
  carries none.** GeoParquet reads an absent reference system as CRS84, and the column comes back as
  `GEOMETRY('OGC:CRS84')`. Layer 2's DuckLake drops one if set, and anything other than CRS84 makes the
  GeoParquet write fail. The old spec's `crs` member (plane rectangular systems and the like) stays unread,
  as today

### 2. Add `geometry` to the column types

`ResourceColumnType` gains `geometry` (appended, so existing schemas still read). `semanticType` maps DuckDB's
`GEOMETRY` to it.

- **No statistics.** The null count is kept; the distinct count is not
- **Not in the profile or the index.** The role stays `measure` (basis `typed`) and never becomes a value list
  or a sentence. Coordinates are no search clue (ADR-063 §Decision 1)
- **Not in the sample rows given to the AI summary (ADR-053) either.** One polygon can hold thousands of
  points, and the coordinates would fill the prompt
- **Not selectable as a primary key.** `canIdentifyRows` refuses `geometry` as well as `float`. A shape is no
  name for a row, and several features at one place are normal
- **Not part of settled types (Versioning ii-c).** `geometry` is not offered as a type to settle on, and a
  `geometry` column cannot be settled to another type. Nor are a Point's `geometry_lon` and `geometry_lat`:
  they are the shape's coordinates (doubles) taken out of it, and as decimals they would put the one point in
  two types beside the shape column. They are marked `fromShape` in the schema rather than known by name (a
  property of that name keeps it, and the coordinate takes a suffix). The columns come in the order
  `geometry`, `geometry_lon`, `geometry_lat`

### 3. Size

Coordinates still dominate a file. But a shape column arises only from a FeatureCollection, which sits under
the one-object cap (32MB), so the column is never larger than the original GeoJSON.

- **Preview row groups stay at 4,096 rows.** The shapes in one row group are fewer bytes than the original
  file the map preview already reads whole
- **OData's page budget is unchanged.** A row's size is estimated as the original file's size over its row
  count (ADR-055), which already includes the coordinates

### 4. The Data API and MCP return GeoJSON geometries, and OData WKT

Shapes pass through `ST_AsGeoJSON` inside DuckDB and come out as GeoJSON geometries
(`{"type":"Polygon","coordinates":…}`); OData alone takes WKT, below. Node never decodes WKB.

`ST_AsGeoJSON` returns DuckDB's `JSON` type, and `@duckdb/node-api`'s JSON conversion
(`JsonDuckDBValueConverter`, used by today's `rowObjectsJson`) hands it back as JSON text in a string. Where
the value goes out as an object (the Data API, OData), node `JSON.parse`s the wrapped `GEOMETRY` columns'
values before putting them in the response.

- **Data API (`query_resource`, ADR-032)**: the user writes the SQL, so result columns of type `GEOMETRY`
  are wrapped by an outer `SELECT * REPLACE (ST_AsGeoJSON(…) AS …)`, parsed as above, and the row value is a
  GeoJSON object. Today the WKB comes out as an escaped string (`\x01\x01…`)
- **MCP**: each table cell carries GeoJSON text. `get_resource_schema` shows the type as `geometry`
- **OData (ADR-055)**: the type is `Edm.String` and the value is **WKT** (the core's `ST_AsText`,
  `LINESTRING (…)`). The server builds the SQL, so it selects the shape column through `ST_AsText`. No BI
  tool's documentation says how it handles `Edm.Geography` (Context §3), so a test feed serving
  `Edm.Geography` (GeoJSON per the OData JSON format, §7.1) was loaded into Excel, Power BI Desktop and
  Tableau (2026-11-29)
  - The Power Query of Excel and Power BI reads `Edm.Geography` and makes it WKT text (typed as text) of the
    form `SRID=4326;POINT (…)`
  - Tableau read the rows, but every value of the `Edm.Geography` column came out NULL. As WKT in an
    `Edm.String` the values arrived, and a line of nearly 90,000 characters was not cut. A calculated field
    of `PARSE_WKT` turned them back into shapes, and the lines drew on a map (Tableau Public)
  - Since Power Query turns `Edm.Geography` into WKT anyway, WKT in an `Edm.String` costs Excel and Power BI
    nothing. A client reading OData directly no longer learns from the type that it is a shape, but this is
    the form whose values reach all three tools. Power Query's `Geography.FromWellKnownText` and Tableau's
    `PARSE_WKT` turn WKT back into a shape
- **Excel and Power BI cut text at about 32,767 characters.** Excel cuts long text at that limit when it
  loads it into a worksheet, and Power BI when it loads it into the model. A line of 2,325 points (about
  90,000 characters of WKT) was cut at 32,765 in Excel and 32,766 in Power BI, leaving WKT that does not turn
  back into a shape (Tableau does not cut it). A coordinate pair is about 38 characters, so lines and
  polygons past roughly 850 points are affected. The choice of type cannot avoid it. Where such shapes are
  needed, the original GeoJSON is read into a mapping tool

### 5. Narrowing by location

- **Area overlap can be written with the core alone.** Data API SQL can pick features whose bounding box
  overlaps a rectangle with `geometry && 'POLYGON (…)'::GEOMETRY` or `ST_Intersects_Extent`. It compares
  bounding boxes and does not check that the shape itself reaches the area. It does not skip row groups
  either (little cost under the 32MB cap)
- **Point ranges are filtered on `geometry_lon` and `geometry_lat`.** OData's `$filter` works on those two
  columns
- Tests on the shapes themselves (intersection, containment) and distance are out of scope (§8). OData's
  `geo.intersects` and `geo.distance` are not handled

### 6. Layer 2

Shapes are loaded into DuckLake as `GEOMETRY`. Key-based tracking (ADR-043 ii-b) picks up a changed shape
through `IS DISTINCT FROM`. The diff view shows a shape cell as the same short summary as the preview (§7),
such as "polygon (318 points) → polygon (320 points)", never the full coordinates.

An existing resource, once reprocessed, has the `geometry` column in its preview and in its version's schema.
A version already in layer 2 is not loaded again, so its contents in DuckLake keep no `geometry` column. The
next version whose content changes is therefore diffed against it as a change of columns (`geometry` added),
with no row diff, as layer 2 treats versions whose columns do not line up (ADR-043). Key-based tracking
carries on from the version after that. Diffs between earlier versions read as before, and a layer 2 rebuild
(ADR-067) puts the `geometry` column in every version. A column added is no change of type, so it does not
come up in the review after loading (Versioning ii-c) either. It happens once and a rebuild evens it out, so
nothing is added to read loaded versions again

### 7. Preview

- **A table cell shows the shape kind's icon, the kind and a short summary.** The summary is the coordinates
  for a point (`135.53, 34.69`), the number of points for a line or polygon ("line (42 points)", "polygon
  (318 points)"), and the number of shapes for a Multi- type or a GeometryCollection ("multiple polygons
  (3)"). The cell never shows all the coordinates. A point's coordinates repeat `geometry_lon` and
  `geometry_lat`, but are shown so that points read the same way as lines and polygons. A row with no shape
  shows "(no value)", as other columns do
- **Clicking the cell opens a small map in a popover** (the existing Leaflet, the same part as the map in
  ADR-063 §Decision 10), drawing that row's shape and zooming to it. hyparquet delivers a GeoJSON object, so
  the browser counts the summary; reads through DuckDB-WASM pass the column through `ST_AsGeoJSON` in SQL to
  match
- **It is not linked to the map preview.** Highlighting the feature in the map preview when a row is clicked
  was considered, but the table and the map are separate views, and a popover is enough to start with
- **The shape column is left out of sorting, column filters and keyword search.** Filters today cast every
  column to VARCHAR, which would compare WKB as a string. The header shows no sort button either
- The field list shows the type as "shape"

### 8. Follow-ups

- **Spatial search** (`ST_Intersects`, `ST_Within`, `ST_Distance` and so on — tests on the shapes themselves
  and distance): bundle spatial when it is needed, installed at image build time for closed networks (as
  `httpfs` and `ducklake` are today). The shape column carries over
- **Shapefiles** (ADR-052), when read as tables, go into the same `geometry` column. Shapes in a system other
  than CRS84, such as a plane rectangular one, would be transformed to longitude and latitude first (which
  needs spatial)
- **Latitude and longitude columns in CSV and Excel**: a table whose columns are confirmed as latitude and
  longitude through the vocabulary (ADR-073) can gain the same `geometry` column in its preview Parquet. The
  original columns stay, and the shape column stays out of layer 2. Which columns count as latitude and
  longitude is decided on ADR-073's side
- **Reading attributes without coordinates**, and FeatureCollections over 32MB (ADR-063 §Decision 10), are
  handled separately

## Consequences

- Line and polygon features can be fetched with their location through the Data API, MCP and OData, and seen
  on a map from the preview's attribute table
- The images do not grow and there is no conversion code to own; whether to add spatial can wait until
  spatial search is needed
- There are eight column types. The per-type tables (OData Edm, web type labels) are exhaustive under the
  type checker, so a missed mapping fails to compile
- Conversion follows DuckDB's core functions. When DuckDB is upgraded, tests pin the round trip (GeoJSON →
  `GEOMETRY` → GeoJSON)
- There is no going back to DuckDB 1.5 (its core has no GeoJSON conversion). The move to DuckDB 2.0 is done

## Related

- ADR-032 (MCP data query), ADR-043 (layer 2), ADR-048 (table preview), ADR-052 (shapefiles), ADR-055
  (OData), ADR-059 (worker child process), ADR-063 (table profile, §Decision 10)
