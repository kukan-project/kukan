/**
 * The Zod schemas of `pipeline-types.ts`, and the types inferred from them.
 *
 * Apart from the constants and predicates there because public pages use those:
 * a schema is built when its module loads, so one beside them brings all of Zod
 * into the page's JavaScript.
 */

import { z } from 'zod'
import { csvDialectSchema } from './csv-schemas'
import { RESOURCE_COLUMN_TYPES, COLUMN_ROLES, COLUMN_ROLE_RULES } from './pipeline-types'

/**
 * Min/max bounds for a numeric column. Present iff the column `type` is
 * `integer` or `float` (such columns always have at least one non-null value),
 * and absent for `boolean`/`string` — so presence is fully determined by
 * `type`. Integer bounds are decimal strings (INT64 can exceed JS Number's safe
 * range, so a string preserves exact digits); float bounds are numbers. `min`
 * and `max` are therefore always the same type within a column — the paired
 * union below rejects a mixed `{ min: string, max: number }`.
 */
export const columnStatsSchema = z.union([
  z.object({ min: z.string(), max: z.string() }),
  z.object({ min: z.number(), max: z.number() }),
])
export type ColumnStats = z.infer<typeof columnStatsSchema>

export const resourceColumnSchema = z.object({
  /** Column name (header, or `column_{index}` when the header is blank). */
  name: z.string(),
  /** Inferred semantic type. */
  type: z.enum(RESOURCE_COLUMN_TYPES),
  /** Whether the column has any missing (empty) values. */
  nullable: z.boolean(),
  /** Number of missing (empty) values in the column. */
  nullCount: z.number().int().nonnegative(),
  /**
   * Distinct non-null values, counted exactly over every row. Optional because
   * schemas written before ADR-046 have no such count — absent means unknown,
   * not zero.
   */
  distinctCount: z.number().int().nonnegative().optional(),
  /**
   * Whether the column identifies a row: every value distinct and none missing.
   * What the primary-key picker offers as candidates (ADR-046).
   */
  unique: z.boolean().optional(),
  /** Min/max bounds for numeric columns (omitted for boolean/string/all-null). */
  stats: columnStatsSchema.optional(),
  /** Read on a type a person settled (Versioning ii-c §6.3), rather than the inferred one. */
  settled: z.literal(true).optional(),
  /** What inference made of the column, where a settled type replaced it. */
  inferredType: z.enum(RESOURCE_COLUMN_TYPES).optional(),
  /** Values that were not empty and did not convert to the settled type (§8.3); left empty. */
  castFailures: z.number().int().positive().optional(),
  /** The first of them: data row (1-based) and the value, cut at 100 characters. */
  castFailureSamples: z
    .array(z.object({ row: z.number().int().positive(), value: z.string() }))
    .optional(),
  /**
   * Values of marks alone (`-`, `…`) in a settled column, read as no value
   * rather than counted as not converting (§8.3): how many, and the commonest
   */
  noValueMarks: z
    .object({ count: z.number().int().positive(), examples: z.array(z.string()) })
    .optional(),
  /** The format a settled `date`/`timestamp` column was read with. */
  dateFormat: z.string().optional(),
  /**
   * A settled `date`/`timestamp` column whose formats tie on different dates,
   * with no previous format to break the tie: read as text until a person picks
   * one (§8.3).
   */
  dateFormatUndecided: z.literal(true).optional(),
  /** The digits of a settled `decimal` column, decided from its values (§8.3). */
  decimalPrecision: z.number().int().min(1).max(38).optional(),
  decimalScale: z.number().int().min(0).max(38).optional(),
  /**
   * A Point's coordinate taken out of the feature's shape (`geometry_lon`,
   * `geometry_lat`; ADR-066): read as the shape's double, and never settled.
   * Marked rather than known by name, since a property of that name keeps it
   * and the coordinate takes a suffix.
   */
  fromShape: z.literal(true).optional(),
  /**
   * A point made from a pair of latitude and longitude columns (ADR-073 §10):
   * in the preview and its feeds, never in layer 2. Marked rather than known
   * by name, which takes a suffix beside a column of its own.
   */
  fromLocation: z.literal(true).optional(),
})
export type ResourceColumn = z.infer<typeof resourceColumnSchema>

export const resourceSchemaSchema = z.object({
  columns: z.array(resourceColumnSchema),
  /** Number of data rows (excluding the header). */
  rowCount: z.number().int().nonnegative(),
  /**
   * Lines of the file the reader refused, because they do not split into the
   * header's fields (ADR-046).
   *
   * The refusal is what stops one such line costing the file every column it
   * has — the sniffer would otherwise abandon the delimiter and read the whole
   * thing as one text column — and this count is what stops the refusal
   * being silent, which is the state it was found in.
   *
   * **Both ways a line can go.** The reader refuses one written short, and the
   * table trim takes the same note padded out to the width; which of them acted
   * is this file's business, not a reader's. What is counted is what the file
   * held and the table does not.
   *
   * Optional because schemas written before it have no such count — absent
   * means unknown, not zero.
   */
  droppedRows: z.number().int().nonnegative().optional(),
  /**
   * Where those lines are — the first few, in order (ADR-046).
   *
   * A count on its own says something is missing and leaves the publisher to
   * find it; these are what there is to act on, and the fix is usually one
   * character on one line.
   *
   * Numbered as the CSV reader counts, from the start of the file including the
   * header and any title rows: 1-based, and a record whose quoted cell holds
   * newlines counts once rather than once per line. On a file with no such cell
   * — nearly all of them — that is the line a text editor shows.
   *
   * **Only the lines the reader refused can be here.** A row the table trim took
   * cannot be traced back to a line of the file: by then the blank lines are
   * gone and a quoted newline has folded a record onto one. So this can be
   * shorter than {@link droppedRows} says, or absent while it counts.
   *
   * Bounded for the same reason as well — a file can be wrong this way from end
   * to end, and a schema is a row in a database.
   */
  droppedLines: z.array(z.number().int().positive()).optional(),
  /**
   * The dialect the reader sniffed, which the numbers of {@link droppedLines}
   * count under; how a view numbers a file by it is `csv-records.ts`. Absent on
   * schemas from before it was kept, and where a sniff did not agree with the
   * table and no line was refused.
   */
  dialect: csvDialectSchema.optional(),
  /**
   * Set where the file would not read as standard CSV and was read with the
   * standard relaxed (DuckDB `strict_mode = false`): line endings mixed within
   * one file, a quote left bare inside a quoted cell. Absent where it read to
   * the standard, which is nearly every file.
   *
   * What it costs a reader: under the relaxed reading a row with more fields
   * than the header is cut to width **without being counted** — the standard
   * reader refuses such a row and it reaches {@link droppedRows}. So on a
   * schema carrying this, the counts are a floor rather than the number.
   */
  lenient: z.literal(true).optional(),
  /**
   * The geometry types of a GeoJSON FeatureCollection read as a table of its
   * features' `properties` (ADR-063 extension), distinct and sorted. The
   * coordinates themselves are not in the table: they are numbers, which
   * neither search nor a column has a use for. Absent on every other table.
   */
  geometryTypes: z.array(z.string()).optional(),
  /**
   * How the CSV is laid out besides its {@link dialect}, for a reader opening
   * the file itself: the line the header is on (1-based; null where it has none
   * and the names are the reader's), and how its inferred dates are written
   * (strptime; absent for a form the reader needed no format for). Absent where
   * the sniff did not agree with the table, and on schemas from before it was
   * kept.
   */
  layout: z
    .object({
      headerRow: z.number().int().positive().nullable(),
      dateFormat: z.string().optional(),
      timestampFormat: z.string().optional(),
    })
    .optional(),
  /** Settled columns this version's file does not have (Versioning ii-c §8.3). */
  missingSettled: z.array(z.string()).optional(),
})
export type ResourceSchema = z.infer<typeof resourceSchemaSchema>

/**
 * Why a column has its role, in parts a page can phrase: "92% of values are
 * number-shaped", "the heading contains コード".
 */
export const columnRoleBasisSchema = z.object({
  rule: z.enum(COLUMN_ROLE_RULES),
  /** The share of values the rule measured, 0–1, where it measured one. */
  share: z.number().min(0).max(1).optional(),
  /** The word in the heading that decided it (`name-hint`). */
  hint: z.string().optional(),
  /**
   * Values that keep a `numeric-text` column from being a number, most
   * frequent first — what a publisher has to change (ADR-063 §決定 5).
   */
  examples: z.array(z.string()).optional(),
  /**
   * A `numeric-text` column's rows, every one counted: numbers however they
   * are written, marks alone read as no value, blanks, and the rest
   */
  counts: z
    .object({
      numbers: z.number().int().nonnegative(),
      marks: z.number().int().nonnegative(),
      blank: z.number().int().nonnegative(),
      others: z.number().int().nonnegative(),
    })
    .optional(),
})
export type ColumnRoleBasis = z.infer<typeof columnRoleBasisSchema>

/** A period of the vocabulary, half-open; a side left out is open (ADR-073). */
const vocabularyPeriodSchema = z.object({
  validFrom: z.string().optional(),
  validTo: z.string().optional(),
})

/**
 * What a column was inferred to mean, from its values against the site's
 * enabled packs (ADR-073 §決定 4). Inferred, so rewritten with the profile; a
 * person's decision lives in `column_settings` instead. Strings rather than
 * the vocabulary's own types: the packs are data, and a reader of an old
 * profile must not refuse it over a scheme a later release stopped shipping.
 */
const areaVocabularySchema = z.object({
  concept: z.string(),
  pack: z.string(),
  scheme: z.string(),
  representation: z.string(),
  /** Values naming a single place, over the distinct values looked at. */
  share: z.number().min(0).max(1),
  /** Values naming several places, counted toward neither the share nor the levels. */
  ambiguous: z.number().int().nonnegative(),
  /** Per level present: places matched, and the level's places on the day it was worked out. */
  levels: z.array(
    z.object({
      level: z.string(),
      matched: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
  ),
  /** The spans the values all point to: `[{}]` is the scheme as it stands, `[]` none shared. */
  periods: z.array(vocabularyPeriodSchema),
  /** The codes whose spans narrowed the periods, their evidence. */
  narrowedBy: z.array(z.string()),
  /** A code to search by, or a name to search for; absent on profiles from before it was kept. */
  kind: z.enum(['code', 'name']).optional(),
  /**
   * The places matched, by the pack's canonical codes, and the top-level places
   * they lie in: what a search by area finds the table by. Read from the whole
   * column, never a sample, and only for a decided vocabulary.
   */
  places: z.array(z.string()).optional(),
  roots: z.array(z.string()).optional(),
  /**
   * Other schemes the column reached the share of too. Where present the column
   * is undecided (ADR-073 §決定 5): the scheme above is one candidate among
   * these, for a person to choose, and the role was not changed on its say-so.
   */
  alternatives: z
    .array(
      z.object({
        // Absent on profiles made before candidates carried it
        concept: z.string().optional(),
        pack: z.string(),
        scheme: z.string(),
        representation: z.string(),
      })
    )
    .optional(),
})

/**
 * A column of a pair of latitude and longitude (ADR-073 §10): read in the core,
 * whatever packs a site enables, so it names no pack.
 */
const locationVocabularySchema = z.object({
  concept: z.literal('location'),
  scheme: z.string(),
  representation: z.string(),
  kind: z.literal('point'),
  axis: z.enum(['lat', 'lon']),
  /** The pair's other column. */
  pair: z.string(),
  /** What the scheme rests on: the default, or a datum the column names name. */
  schemeBasis: z.enum(['default', 'column-name']),
  /** Rows within range, over the rows with a value other than 0. */
  share: z.number().min(0).max(1),
  /**
   * Why the pair was given no shape, where it was not: more than one pair, a
   * column left as text, a sexagesimal writing, a datum other than the world's.
   * Undecided, like an area with alternatives, and not shown on public pages.
   */
  undecided: z.enum(['several-pairs', 'not-numeric', 'sexagesimal', 'other-datum']).optional(),
})
export type LocationVocabulary = z.infer<typeof locationVocabularySchema>

/** Tried as a location first: an area's concept is any string, a location's is not. */
export const columnVocabularySchema = z.union([locationVocabularySchema, areaVocabularySchema])
export type AreaVocabulary = z.infer<typeof areaVocabularySchema>
/** One column's profile, at the same position as the column in the schema. */
export const columnProfileSchema = z.object({
  role: z.enum(COLUMN_ROLES),
  roleBasis: columnRoleBasisSchema,
  /**
   * The `COLUMN_VALUES_KEPT` most frequent values of a `name` or
   * `category` column, trimmed, ties in the order they first appear. Every
   * value is in the artifact, which is what the index is built from.
   */
  values: z.array(z.string()).optional(),
  vocabulary: columnVocabularySchema.optional(),
  /**
   * What the rules decided, where a person's override replaced it (`roleBasis`
   * is then `override`): what the override is set against, and what the
   * column returns to when it is lifted.
   */
  inferred: z.object({ role: z.enum(COLUMN_ROLES), roleBasis: columnRoleBasisSchema }).optional(),
})
export type ColumnProfile = z.infer<typeof columnProfileSchema>

/**
 * What a table's column vocabulary puts in its search document (ADR-073 Step
 * 1c §4.1), as `vocabularySearchFields` makes it.
 */
export const vocabularySearchSchema = z.object({
  vocab_meanings: z.array(z.string()).optional(),
  area_roots: z.array(z.string()).optional(),
  area_places: z.array(z.string()).optional(),
})

/** `resource_pipeline.profile`: the live version's table profile. */
export const tableProfileSchema = z.object({
  /** Aligned with the schema's columns; empty where working them out failed. */
  columns: z.array(columnProfileSchema),
  /** The artifact (see `TableProfileLine`), where the table had anything to put in one. */
  key: z.string().optional(),
  /** Sentences the artifact left out at `TABLE_SENTENCES_MAX_BYTES`, where it left any. */
  sentencesOmitted: z.number().int().positive().optional(),
  /** Why there is no profile, where working it out failed. The preview stands without it. */
  error: z.string().optional(),
  /**
   * The registry state the columns' vocabulary was worked out under: the rules'
   * version and each enabled pack's (ADR-073 §決定 4), absent where no pack was
   * enabled. A profile whose state is not the current one is out of date.
   */
  registry: z.string().optional(),
  /**
   * The search fields of the columns' vocabulary, made once where the profile
   * is: what the PostgreSQL search filters and counts read, so it holds the one
   * rule the index holds rather than spelling it again in SQL (Step 1c §4.4).
   */
  search: vocabularySearchSchema.optional(),
  /**
   * The table's location (ADR-073 §10), worked out on every site whatever its
   * packs: the rules' version it was read under, kept apart from `registry` so
   * that a change of packs does not read it again; and the pair a point column
   * was made from, if any. Absent on profiles from before it was read.
   */
  location: z
    .object({
      rules: z.string(),
      pair: z.object({ lat: z.string(), lon: z.string(), geometry: z.string() }).optional(),
      /** Rows whose point is not NULL. */
      points: z.number().int().nonnegative().optional(),
      /** West, south, east, north, over the rows with a point. */
      extent: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
    })
    .optional(),
})
export type TableProfile = z.infer<typeof tableProfileSchema>

// ── Job payload schemas (the worker validates against these before acting) ──

export const pipelineJobSchema = z.object({
  resourceId: z.uuid(),
  /**
   * Rebuild the derivatives from the object the resource already holds, without
   * fetching (ADR-044 §4).
   *
   * What a revert queues. The ordinary run re-reads an external URL, which for
   * a resource reverted *because* that URL served the wrong thing publishes it
   * straight back — undoing the retraction it was queued to finish.
   */
  rebuildOnly: z.boolean().optional(),
  /**
   * Index the content again from what the last interpretation left, without
   * fetching or interpreting (ADR-021): for a change to how content is indexed,
   * such as its chunk size. A resource whose interpretation does not describe
   * its bytes is interpreted as `rebuildOnly` would — its index is owed a run
   * either way.
   */
  indexOnly: z.boolean().optional(),
  /**
   * One of the runs a reprocess of every resource fanned out. The run does
   * nothing different; it marks the reprocess as still on its way, which
   * another must wait for rather than empty the content index under it.
   */
  reprocessAll: z.boolean().optional(),
  /**
   * Written by the worker, never by a caller: the run was given a turn for its
   * host's fetch slot (or, for one someone waits for, the next free slot) and
   * has come back to it, so it takes the slot when it is free rather than
   * queueing for another.
   */
  fetchTurn: z.boolean().optional(),
  /** Written by the worker: how often a busy redirect target has sent the run back */
  redirectWaits: z.number().int().optional(),
})
export type PipelineJobPayload = z.infer<typeof pipelineJobSchema>
export const refreshVocabularyJobSchema = z.object({})

export const reindexJobSchema = z.object({
  includeContent: z.boolean().optional(),
  reindexContent: z.boolean().optional(),
})
export const reanalyseIndexJobSchema = z.object({})
export const purgeOrgJobSchema = z.object({ organizationId: z.uuid() })
export const embedJobSchema = z.object({})
export const syncSearchDocsJobSchema = z.object({})
export const scanResourceFileJobSchema = z.object({
  resourceId: z.uuid(),
  storageKey: z.string().min(1),
  /** When the scan was first asked for: the job queued again carries it on. Unset: now, as it first runs */
  since: z.iso.datetime().optional(),
  /** What the file hashes to, once measured: a key is written once, so it holds for the jobs after */
  hash: z.string().min(1).optional(),
  /** One of those a sysadmin asked for of the whole catalog */
  scanAll: z.boolean().optional(),
  /** Have the file looked at anew, whatever an earlier scan left */
  rescan: z.boolean().optional(),
})
export type ScanResourceFileJobPayload = z.infer<typeof scanResourceFileJobSchema>
export const purgeResourceJobSchema = z.object({ resourceId: z.uuid() })
export const purgeVersionJobSchema = z.object({
  resourceId: z.uuid(),
  version: z.number().int().positive(),
})
export const backfillVersionsJobSchema = z.object({})
export const recordRowGroupsJobSchema = z.object({})
export const convertSetAsideJobSchema = z.object({})
// Ids only, like every other job. What to read is settled by the version row —
// the handler interprets its file again (ADR-046) — so a message carrying
// anything else could only come to disagree with it. Messages queued before
// that carried a `previewKey`; unknown keys are stripped, so they still parse.
export const lakeIngestJobSchema = z.object({
  resourceId: z.uuid(),
  version: z.number().int().positive(),
})
export const lakeRebuildJobSchema = z.object({ resourceId: z.uuid() })
export const dropLakeTablesJobSchema = z.object({ resourceIds: z.array(z.uuid()).min(1) })
/** `refresh` also rewrites abstracts another model, prompt or language wrote */
export const summarizeAllJobSchema = z.object({ refresh: z.boolean().optional() })
export const summarizePackageJobSchema = z.object({
  packageId: z.uuid(),
  /** Where the walk got to. Absent starts it (ADR-053 §11.1). */
  after: z.uuid().optional(),
  refresh: z.boolean().optional(),
})
