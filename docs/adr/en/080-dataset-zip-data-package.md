> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/080-dataset-zip-data-package.md`](../jp/080-dataset-zip-data-package.md).

# ADR-080: A Dataset Downloads as One ZIP That Carries a Data Package

## Status

**Accepted** — 2026-12-25. The API and the screens are implemented. Complements ADR-017 (downloading
one file at a time).

## Context

When a dataset holds a file per month, a reader has to download them one by one. They should be able to
take them all at once.

A ZIP of the files alone loses the source, the license and the descriptions once it is on someone's disk,
so it should carry the metadata as JSON too. A shape of our own would have to be learned by every reader,
so we want to follow a standard.

### What we found (2026-12-25)

| Standard                                                          | What it is for                                                                                                                                                                                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Data Package v2](https://datapackage.org/standard/data-package/) | Handing over a set of files with their description. Points to files by relative path, with properties for size, hash, license, column types and primary key. CKAN's ckanext-downloadall extension also puts a `datapackage.json` in its ZIP |
| DCAT 3                                                            | Exchanging metadata between catalogs, not pointing to files inside a ZIP. In KUKAN, its versions and URIs are still to be designed                                                                                                          |
| RO-Crate 1.2                                                      | Close to Data Package in use. Aimed at research data, and needs knowledge of JSON-LD                                                                                                                                                        |

Across the demo's 194 public datasets, the resources' total size had a median of 0.1 MB, a 99th percentile
of 182 MB and a maximum of 396 MB (resources at external URLs included).

## Decision

### 1. Put a Data Package v2 `datapackage.json` at the root of the ZIP

- What the standard has a property for goes there. What it does not is added under `kukan:`, the way the
  standard recommends naming custom properties: the organization, categories, sections, extras, and when
  the catalog's record was created and updated
- A resource's `name` is its ID and its `title` the name people read. The standard's `name` is an
  identifier, unique in the package
- `homepage` is the dataset's page in the catalog, `sources` the `url` inherited from CKAN (the source),
  and `created` when the ZIP was made
- Only facts the catalog holds are written. A property with no value is left out
- When only some resources are selected, only those are described

For a CSV's column types and primary key, see §8.

### 2. A resource at an external URL is not packed; its `path` is the URL

KUKAN does not hand out what it does not hold the original of. With the URL in `datapackage.json`, a reader
can see which file is missing and where it is. A resource whose upload never completed is in neither.

With no file to pack but at least one external URL, the ZIP holds `datapackage.json` alone: what is listed
beside files is no less worth listing without them. With no resource to list, the answer is 404 (the standard
asks for one at least).

### 3. `GET /api/v1/packages/{nameOrId}/download`

- `section` and `resource_id`, both repeatable, narrow it. Given both, whatever matches either is packed.
  `section` covers the sections nested under it. At most 40 `resource_id`s, as AWS WAF's
  common rules block a query string over 2,048 bytes
- Who may see it is decided as for the dataset's details

### 4. Compress the text formats only (revised 2026-12-27)

- Files are read from storage one at a time as they are sent. The whole is never held in memory or on disk
- CSV, TSV, JSON, GeoJSON, XML, HTML, plain text and Markdown are compressed, and other formats are stored as they
  are; a ZIP chooses file by file. PDF, XLSX, images and videos are compressed already, and would take CPU
  without getting smaller
- Compression favors speed (level 1). A CSV came out less than a fifth larger than at the standard level 6,
  for about a third of the CPU
- If a read fails after sending has begun, the connection is cut. The response does not end as it should,
  so the browser knows it failed
- Sizes are asked of storage, not taken from the database: a file whose length differs from its size is a
  failure, so a wrong one in the database would break the download every time

At first nothing was compressed, so that `Content-Length` could be sent ahead. But Next.js removes
`Content-Length` from the response, so it never reached the reader. There is no reason to give up smaller
CSVs for an advantage that does not arrive.

### 5. File names that extract on Windows, macOS and Linux alike

- Names are written in UTF-8, with the ZIP header's UTF-8 flag (general purpose bit 11) set
- They are normalized to composed characters (NFC)
- Section headings become folders. Characters Windows forbids, control characters and characters that
  reorder text become `_`; leading dots and `..` are removed; names that are too long are cut
- Names differing only in case count as the same, and from the second on get ` (2)`

### 6. Limits

- 500 MB of files in total. Above it the request is refused with 400 before the ZIP is started. The number
  of files is bounded by what a dataset may hold (1,000 resources)
- One caller (the user, or the IP address when not signed in) may have 4 downloads running. Beyond that, 429.
  Like the limits on queries and OData, it is counted per web process, so a site running several allows that
  many times more. It keeps one caller from taking up a process; it is not an exact quota
- No limit on the site as a whole. As for downloads of one file, that is left to the CDN and the WAF

### 7. A ZIP counts as one download

Counted per file, it could not be told from files chosen one by one. The `file_download` event the screens
send gets a mark that says it was a ZIP.

### 8. A CSV or TSV has its column types and primary key, as a Table Schema

- For a CSV or TSV that KUKAN has read as a table, as the file is now. Not for Excel or JSON: the types are
  those of the table KUKAN took out, which need not match how the original's cells are written
- What is written is what it takes to read the original the way KUKAN does. Where a type alone would not
  read the original's values, how they are written goes in too: a date's format, the comma between
  thousands (`groupChar`), marks read as no value (`missingValues`), the spellings of a boolean, the
  `encoding`, and the delimiter, quote and header's row (`dialect`)
- An `encoding` of Shift_JIS is written `windows-31j`, which is how KUKAN reads it: under Shift_JIS in the
  strict sense, a file with `①` or `髙` cannot be read
- An inferred date column gets the format found while reading as its `format`, so that `26/1/5` or a date
  with the day first is not read as another date. Where none was recorded it gets `any`. The standard
  advises against `any`, but the default would say `yyyy-mm-dd` and fail values written another way
- `missingValues` holds only the marks that are recorded, the three commonest
- The delimiter, the header's row and the format of inferred dates are recorded for files read after this
  decision. One read before is taken to be separated by commas (tabs for a TSV) with the header on its first
  line, and its dates get `any`; where that is wrong,
  processing the resource again corrects it
- Lines left out of the table as notes, such as its source, go in `commentRows` where their place is known
- A column whose type a person settled has KUKAN's name for that type as `kukan:settled`. It tells the type
  from an inferred one, and keeps `decimal` apart from `float`, which are both the standard's `number`. A
  column read as text because the order of its dates was undecided does not have it. Whether a person named a date's format or
  KUKAN found it from the values is not told apart
- The primary key is the one a person set. An observation, such as every value being distinct, is not
  written as a constraint
- A column that is not in the original, such as the location made from latitude and longitude, is left out

### Alternatives not taken

- **Put the REST API's response in as it is**: easy to build, but unreadable to people and tools that do not
  know KUKAN, and a change to the API would change the ZIPs too
- **Build the ZIP ahead and keep it in storage**: it would be rebuilt on every update and take as much
  storage as the originals, and could not serve a selection

## Consequences

- The ZIP alone tells the source, the license and what each file is. Libraries that support Data Package
  read it as it is
- Old extractors that do not read the flag may garble Japanese names
- A dataset over 500 MB has to be taken in parts, by section or by file
- DCAT 3 output, for exchange between catalogs, goes ahead separately

## Related

- ADR-017: Server-proxied download URLs
- ADR-024: Access analytics with GA4 (`file_download`)
- ADR-050: Sections of resources
- ADR-068: Running the web on Lambda Web Functions (a response runs 15 minutes at most)
