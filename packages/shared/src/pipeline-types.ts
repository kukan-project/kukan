/**
 * KUKAN Pipeline Type Definitions (shared between API and Worker)
 */

import { z } from 'zod'
import { csvDialectSchema } from './csv-records'

/**
 * `cancelled` is a run that was stopped on purpose — a replacement was started,
 * or an operator killed it (ADR-044 §4). Distinct from `error`, which means the
 * run tried and failed: nothing went wrong here, and the resource is left
 * holding content no derivative describes.
 */
export type PipelineStatus =
  'pending' | 'queued' | 'processing' | 'complete' | 'error' | 'cancelled'

/** A run on its way: waiting its turn or under way. Every other state is settled. */
export function isRunActive(status: PipelineStatus | null | undefined): boolean {
  return status === 'queued' || status === 'processing'
}
export type PipelineStepStatus = 'pending' | 'running' | 'complete' | 'error' | 'skipped'
export type PipelineStepName = 'fetch' | 'version' | 'interpret' | 'lake' | 'index' | 'summarize'

/**
 * Step names that runs no longer write but rows still carry.
 *
 * `extract` became `interpret` when the stage did (ADR-046). Steps are cleared
 * at the start of each run, so these disappear resource by resource as the
 * pipeline runs again — until then the history has to be able to label them.
 *
 * Removable when `SELECT count(*) FROM resource_pipeline_step WHERE step_name =
 * 'extract'` reaches zero, along with the `pipelineStepExtract` message keys.
 */
export type LegacyPipelineStepName = 'extract'

/** Content type for indexed resource text */
export type ContentType = 'tabular' | 'text' | 'manifest' | 'document'

// ── Resource (column) schema (ADR-032) ──
// The column schema inferred while generating the preview Parquet (ADR-029) is
// persisted to resource_pipeline.metadata.schema so it can be surfaced before
// the data is downloaded (e.g. the get_resource_schema MCP tool). Column types
// mirror the inferred types from the Interpret step.

/**
 * A column's type. `date` and `timestamp` arrived with DuckDB's sniffer
 * (ADR-046): the hand-written inference deliberately left dates as strings
 * because the format was ambiguous, which is a judgement the sniffer makes for
 * us. `decimal` arrived with settled types (Versioning ii-c §8.1): inference
 * never produces it, only a person settling a column does. `geometry` arrived
 * with a GeoJSON feature's shape (ADR-066): DuckDB's `GEOMETRY`, which nothing
 * settles to or from. Appending to the set keeps schemas written before then
 * valid.
 */
export const RESOURCE_COLUMN_TYPES = [
  'integer',
  'float',
  'boolean',
  'string',
  'date',
  'timestamp',
  'decimal',
  'geometry',
] as const
export type ResourceColumnType = (typeof RESOURCE_COLUMN_TYPES)[number]

/**
 * Whether a column can be settled on this type, and a column of it settled on
 * another: every type but a shape, which is read as nothing else and nothing
 * as it (ADR-066 §決定 2).
 */
export function canSettle(type: ResourceColumnType): boolean {
  return type !== 'geometry'
}

/**
 * Whether a column can be settled on another type: one {@link canSettle} lets
 * through, and not a Point's coordinate taken out of its shape. That number is
 * the shape's own double, which the shape column keeps whatever a setting says,
 * so a decimal would only put the one place in two types (ADR-066).
 */
export function canSettleColumn(column: Pick<ResourceColumn, 'type' | 'fromShape'>): boolean {
  return canSettle(column.type) && !column.fromShape
}

/** The types a column can be settled on, in the order a choice offers them. */
export const SETTLEABLE_COLUMN_TYPES = RESOURCE_COLUMN_TYPES.filter(canSettle)

/**
 * The date formats a settled `date` column is read with, tried in this order
 * when the setting names none (§8.3): the ones DuckDB's own sniffer reads —
 * year, day or month first, separated by `-`, `/`, `.` or a space, the year in
 * four digits or two. A column the sniffer read as dates then reads as dates
 * once settled. A setting may name one of these (`"date:%d/%m/%Y"`) to settle
 * the format too.
 */
export const SETTLED_DATE_FORMATS: readonly string[] = ['%Y', '%y'].flatMap((year) =>
  [`${year}-%m-%d`, `%d-%m-${year}`, `%m-%d-${year}`].flatMap((order) =>
    ['-', '/', '.', ' '].map((separator) => order.replaceAll('-', separator))
  )
)

/**
 * ISO 8601 date and time, `T` or a space between, seconds and their fraction
 * optional, with or without an offset (`Z`, `+09:00`) — no one `strptime`
 * pattern reads all of these, so it is a format of its own.
 */
export const ISO_8601_TIMESTAMP = 'iso8601'

/** The same for `timestamp`: ISO 8601, then each date format with a time of day after it. */
export const SETTLED_TIMESTAMP_FORMATS: readonly string[] = [
  ISO_8601_TIMESTAMP,
  ...SETTLED_DATE_FORMATS.flatMap((date) => [`${date} %H:%M:%S`, `${date} %H:%M`]),
]

/** A settled type as stored: the type, and for a date or timestamp an optional format after `:`. */
export interface SettledTypeSpec {
  type: ResourceColumnType
  format?: string
}

/** Read a stored settled type (`"decimal"`, `"date:%d/%m/%Y"`), or null where it is not one. */
export function parseSettledType(value: string): SettledTypeSpec | null {
  const [type, ...rest] = value.split(':')
  const format = rest.length > 0 ? rest.join(':') : undefined
  if (!(SETTLEABLE_COLUMN_TYPES as readonly string[]).includes(type)) return null
  if (format === undefined) return { type: type as ResourceColumnType }
  const formats: readonly string[] =
    type === 'date' ? SETTLED_DATE_FORMATS : type === 'timestamp' ? SETTLED_TIMESTAMP_FORMATS : []
  return formats.includes(format) ? { type: type as ResourceColumnType, format } : null
}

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
   * The dialect the reader sniffed, written beside {@link droppedLines}
   * because it is what their numbers count under. What an absence means, and
   * how a view numbers a file by it, is `csv-records.ts`.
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
  /** Settled columns this version's file does not have (Versioning ii-c §8.3). */
  missingSettled: z.array(z.string()).optional(),
})
export type ResourceSchema = z.infer<typeof resourceSchemaSchema>

/**
 * Whether two readings decided the same about the columns `names`: what a
 * revert asks besides the identity, since the formats and digits come from the
 * values and the version before, not from the setting (§8.2).
 */
export function sameSettledReads(
  a: ResourceSchema | null,
  b: ResourceSchema | null,
  names: string[]
): boolean {
  return names.every((name) => {
    const x = a?.columns.find((c) => c.name === name)
    const y = b?.columns.find((c) => c.name === name)
    return (
      x?.dateFormat === y?.dateFormat &&
      !!x?.dateFormatUndecided === !!y?.dateFormatUndecided &&
      x?.decimalPrecision === y?.decimalPrecision &&
      x?.decimalScale === y?.decimalScale
    )
  })
}

// ── Table profile (ADR-063) ──
// What a column *is* for search and for a reader, decided by rules on top of
// its type: a string column of `10,000` and `-` is a number in all but type,
// and a column of 施設名 is searched for by its values where one of 備考 is
// read as prose. Kept in `resource_pipeline.profile`, apart from the schema:
// the schema is how the bytes were read and is frozen onto each version
// (ADR-046); a profile is re-derived whenever the rules change, and is read
// only by the pages and tools that show it.

/**
 * - `measure`: numbers, dates and booleans — typed so, or text that is a date
 * - `numeric-text`: numbers written as text (`10,000`, `（8）`, `-`, `…`)
 * - `identifier`: codes, URLs, phone numbers
 * - `free-text`: prose — remarks, descriptions, free answers
 * - `name`: many distinct names — facilities, projects, addresses
 * - `category`: any other text
 * - `empty`: no value at all
 */
export const COLUMN_ROLES = [
  'measure',
  'numeric-text',
  'identifier',
  'free-text',
  'name',
  'category',
  'empty',
] as const
export type ColumnRole = (typeof COLUMN_ROLES)[number]

/**
 * The roles a person may give a column in place of the inferred one (ADR-063
 * §決定 5): the text roles. A measure is a column the table typed, and its
 * type is settled through the column's type, not its role; an empty column has
 * nothing a role would change.
 */
export const OVERRIDABLE_COLUMN_ROLES = [
  'identifier',
  'numeric-text',
  'name',
  'category',
  'free-text',
] as const satisfies readonly ColumnRole[]
export type OverridableColumnRole = (typeof OVERRIDABLE_COLUMN_ROLES)[number]

/** Which rule decided a column's role — one per arm of the classifier. */
export const COLUMN_ROLE_RULES = [
  'typed',
  'no-values',
  'vocabulary',
  'leading-zero',
  'number-shape',
  'date-shape',
  'url-shape',
  'phone-shape',
  'long-prose',
  'punctuation',
  'prose',
  'name-hint',
  'mostly-digits',
  'distinct-code',
  'fixed-width-code',
  'distinct-values',
  'other',
  // A person's override (`column_settings.roles`), not a rule
  'override',
] as const
export type ColumnRoleRule = (typeof COLUMN_ROLE_RULES)[number]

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

/** Values of a `name` or `category` column kept in the database, to show and for agents. */
export const COLUMN_VALUES_KEPT = 30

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
export type ColumnVocabulary = LocationVocabulary | AreaVocabulary

export function isLocationVocabulary(v: ColumnVocabulary): v is LocationVocabulary {
  return v.concept === 'location'
}

/**
 * What the public pages say of a column's vocabulary: a decided one alone, by
 * what it is and how it is written. Candidates and the evidence are the
 * editors' to weigh.
 */
export type PublicColumnVocabulary = Pick<
  ColumnVocabulary,
  'concept' | 'scheme' | 'representation'
> & {
  /** Which half of a location's pair. */
  axis?: LocationVocabulary['axis']
}

export function publicVocabulary(
  vocabulary: ColumnVocabulary | undefined
): PublicColumnVocabulary | undefined {
  if (!vocabulary) return undefined
  const { concept, scheme, representation } = vocabulary
  if (isLocationVocabulary(vocabulary)) {
    return vocabulary.undecided
      ? undefined
      : { concept, scheme, representation, axis: vocabulary.axis }
  }
  return vocabulary.alternatives ? undefined : { concept, scheme, representation }
}

/** One column's profile, at the same position as the column in the schema. */
export const columnProfileSchema = z.object({
  role: z.enum(COLUMN_ROLES),
  roleBasis: columnRoleBasisSchema,
  /**
   * The {@link COLUMN_VALUES_KEPT} most frequent values of a `name` or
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

/** `resource_pipeline.profile`: the live version's table profile. */
/**
 * What a table's column vocabulary puts in its search document (ADR-073 Step
 * 1c §4.1), as `vocabularySearchFields` makes it.
 */
export const vocabularySearchSchema = z.object({
  vocab_meanings: z.array(z.string()).optional(),
  area_roots: z.array(z.string()).optional(),
  area_places: z.array(z.string()).optional(),
})

export const tableProfileSchema = z.object({
  /** Aligned with the schema's columns; empty where working them out failed. */
  columns: z.array(columnProfileSchema),
  /** The artifact (see {@link TableProfileLine}), where the table had anything to put in one. */
  key: z.string().optional(),
  /** Sentences the artifact left out at {@link TABLE_SENTENCES_MAX_BYTES}, where it left any. */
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

/**
 * One line of a table's profile artifact (ADR-063 §決定 3・4): zstd NDJSON,
 * values first in column order and most frequent first, then sentences in row
 * order. What the index is built from.
 *
 * Rows are the table's data rows, 1-based, as the preview numbers them.
 */
export type TableProfileLine =
  | {
      kind: 'value'
      /** The column's heading. */
      column: string
      text: string
      /** Rows holding the value. */
      count: number
      /** The first row it appears on. */
      row: number
    }
  | {
      /** A row's free-text columns, with up to three category columns as context. */
      kind: 'sentence'
      column: null
      text: string
      /** How many rows read exactly this, which are kept once. */
      count: number
      /** The first row that reads it. */
      row: number
    }

/** UTF-8 bytes of sentences kept per table (ADR-063 §決定 3). */
export const TABLE_SENTENCES_MAX_BYTES = 500 * 1024

// ── Document text ──
// A document's extracted text, kept beside its preview as zstd NDJSON: a header
// line, then a block per line in document order. What the content index is
// built from, and what a citation points into — a block says where in the file
// its text is, which the text alone no longer can.

/** The shape of the artifact's lines; a reader that finds another refuses it. */
export const DOCUMENT_TEXT_SCHEMA = 1

/** The artifact's first line. */
export interface DocumentTextHeader {
  schema: typeof DOCUMENT_TEXT_SCHEMA
}

/**
 * Where a block is in the file, in the unit its format has. Empty for a
 * document that has none — a DOCX has no pages until it is laid out.
 */
export interface DocumentTextLoc {
  /** 1-based, as a viewer's `#page=` counts. */
  page?: number
  /** The page's printed number (`iv`, `A-1`), where the PDF gives one that differs. */
  label?: string
  /** 1-based. */
  slide?: number
  /** 1-based, in the order of the workbook's tabs. */
  sheet?: number
  /** The sheet's name, where the workbook gives one. */
  sheetName?: string
  /**
   * The row of the sheet each line of `text` is, 1-based as the sheet numbers
   * them: rows run together into a block, and empty ones are not in it.
   */
  rows?: number[]
}

/**
 * An image in the file, named so it can be fetched from the file again — to be
 * read by OCR, or shown — without the artifact carrying its bytes.
 */
export interface DocumentTextFigure {
  /** A PDF object (`9 0 R`), or a part of the package (`ppt/media/image3.png`). */
  ref: string
  /** Pixels, where the file says. */
  width?: number
  height?: number
  /**
   * The start of the SHA-256 of the image's bytes as stored. The same picture
   * on many pages — a page decoration — has one, whatever object holds it.
   */
  digest?: string
}

/** One block: text under one location and one heading path. */
export interface DocumentTextBlock {
  loc: DocumentTextLoc
  /**
   * The headings the text is under, outermost first: the PDF's bookmarks, or
   * where it has none its heading tags; the document's heading styles; the
   * slide's title. Absent where the file marks
   * none — they are never guessed from how the text looks.
   */
  headings?: string[]
  text: string
  /**
   * A page whose text has to be read from its picture — OCR — and why:
   * `no-text`, it has none to read (a scan, a page of images); `unmapped-fonts`,
   * most of it is in glyphs its fonts have no map to characters for — a font
   * with no map, or one that leaves them out — and `text` is the rest, which
   * may be nothing.
   */
  unreadable?: 'no-text' | 'unmapped-fonts'
  /**
   * Characters of the page left out of `text` because its fonts give no
   * character for their glyphs — where there are any, whether or not they are
   * most of it (`unreadable`). A page of several blocks has it on each.
   */
  unmappedChars?: number
  /**
   * An image rather than text, after the block of the page or slide it is on.
   * Its `text` is the description its author gave it, where there is one.
   */
  figure?: DocumentTextFigure
}

/**
 * The blocks of a document text artifact, from its lines as decompressed: the
 * header checked, blank lines skipped. The one reader of the format, so the
 * worker that indexes it and the API that shows it cannot disagree on it.
 */
export async function* documentTextBlocks(
  lines: AsyncIterable<string>
): AsyncGenerator<DocumentTextBlock> {
  let header = true
  for await (const line of lines) {
    if (!line) continue
    if (header) {
      const { schema } = JSON.parse(line) as DocumentTextHeader
      if (schema !== DOCUMENT_TEXT_SCHEMA) throw new Error(`Document text schema ${schema}`)
      header = false
      continue
    }
    yield JSON.parse(line) as DocumentTextBlock
  }
}

/** A document's text as the API returns it, for its preview. */
export interface DocumentText {
  blocks: DocumentTextBlock[]
  /** Blocks past the preview's limit were left out. */
  truncated: boolean
}

/**
 * Why a resource is not served as an OData feed (ADR-055), or how it is not.
 *
 * The API decides this and the resource page explains it, so the set of
 * reasons has one owner rather than a spelling at each end. When the heading
 * rules change, a page that has not kept up is a type error here rather than
 * a message lookup that quietly comes back undefined.
 *
 * `not-queryable` is the one the page never shows: a resource with no table at
 * all says nothing about feeds. The narrowed parameter is how a reader of the
 * response declares it handles only what it is given.
 *
 * A page that cannot be read for want of memory is not among these: only the
 * read can answer that, and it raises its own 501 where it happens rather than
 * having the page decide in advance (ADR-055 §6).
 */
export type OdataRefusalReason = 'not-queryable' | 'not-public' | 'duplicate-columns'

export interface OdataRefusal<R extends OdataRefusalReason = OdataRefusalReason> {
  reason: R
  /** The headings at fault, where headings are the reason; empty otherwise. */
  columns: string[]
}

/**
 * A column the OData feed serves under a name other than its heading, because
 * the heading is not an EDM identifier (ADR-055 決定 7). A BI tool shows only
 * the property, so the page says which heading it came from.
 */
export interface OdataRenamedColumn {
  heading: string
  property: string
}

/**
 * Why the OData feed identifies rows by a column of its own making rather than
 * by the publisher's primary key (ADR-055 残課題 2).
 *
 * Each of these is a different next step for whoever published the table —
 * designate a key, choose another column, fix the data, or wait — which is why
 * the page is given the reason rather than a sentence about tables in general.
 * `unverified` is the one that passes on its own: a composite key is settled by
 * the layer-2 ingest, and until that version lands there is nothing to stand on.
 *
 * **Built on {@link KeyCheckFault} rather than beside it.** Four of these are
 * the faults a key check already answers, and giving them second names would
 * mean a second message and a hand-written arm for each one the day a fifth
 * arrives — with no type error when one is forgotten. The three added here are
 * the ones only a feed has: no key designated at all, digits a JSON number
 * cannot carry, and a key nothing has checked against the rows being served.
 */
export type OdataKeyFallback = KeyCheckFault | 'not-designated' | 'unsafe-integers' | 'unverified'

/** What the feed declares as the entity key, and whether it had to invent it. */
export interface OdataKey {
  /** The properties `<Key>` names. */
  names: string[]
  /** Whether those are a column the feed added rather than the table's own. */
  synthetic: boolean
  /** Why it was added, or null where the table's own key is used. */
  fallback: OdataKeyFallback | null
}

/**
 * Why an interpretation produced no table, when it produced none (ADR-046).
 *
 * An empty schema records that a version has been interpreted and holds nothing
 * to load — which is what stops the hourly lake sweep handing the file out
 * every hour for good. It does not say *which* nothing, and they are not the
 * same thing to whoever is asking why there is no preview: a file with no
 * columns at all, one wider than a preview can carry, one too large to
 * interpret, and one whose rows do not agree on how many fields they have.
 *
 * `ragged-rows` is the last of those, and it is a refusal rather than a limit.
 * A line that does not split into the header's columns is dropped by the reader
 * — that is what stops one of them costing the file every column it has.
 * A line taken for a sign-off is dropped and the table served without it;
 * anything else refuses the table, because a table quietly short of a row is
 * worse than no table — the missing row is invisible in every count the
 * catalogue publishes.
 *
 * **Which it is, is a guess** — a short line in a table far wider than it reads
 * as a sign-off, and a row truncated that badly reads the same way. The worker's
 * `refusedMoreThanNotes` is where that is argued and tuned; here it is enough
 * that {@link droppedRows} and {@link droppedLines} are how the guess reaches a
 * reader rather than being kept.
 *
 * `out-of-memory` is the interpretation having been tried and having outgrown
 * the memory the worker's heavy process had (ADR-059) — a fact about the task
 * it ran on, where `too-large` is one about the size cap. Kept apart so that a
 * site that moves to larger tasks can find the versions worth reading again.
 *
 * `timed-out` is the interpretation having run past the time limit the heavy
 * process gives it (ADR-059) and been stopped. Recorded so the hourly sweep
 * does not hand the version out to stall the worker again.
 *
 * `not-records` is a JSON file in none of the shapes that read as a table — a
 * top-level array of objects, one array under a single key, a GeoJSON
 * FeatureCollection (ADR-063 extension) — or one that does not parse. A
 * configuration object or a deeply nested document, read again, is the same
 * file; the content index takes it as text.
 *
 * The rest are an Excel sheet missing the plain-table conditions (Excel-tables
 * spec §5.8), listed in the order they are judged: the version records the first
 * one hit, and `reading_proposal.reasons` every one.
 */
export type NoTableReason =
  | 'no-columns'
  | 'too-many-columns'
  | 'too-large'
  | 'out-of-memory'
  | 'timed-out'
  | 'ragged-rows'
  | 'not-records'
  | 'no-table'
  | 'multiple-sheets'
  | 'title-or-footer'
  | 'header-blank'
  | 'header-duplicate'
  | 'header-not-text'
  | 'multi-row-header'
  | 'merged-cells'
  | 'not-rectangular'
  | 'section-rows'
  | 'multiple-tables'
  | 'uncached-formulas'
  | 'too-small'
  | 'encrypted'

/**
 * One table read off a workbook (ADR-057 decision 2, Excel-tables spec §3.1).
 * The rules, AI and a person all produce this shape.
 */
export interface TableReading {
  /** A name for the table, unique within the resource. Default: the sheet's name. */
  name: string
  /** The sheet, by name. */
  sheet: string
  /** Top-left corner of the range, header included (A1 notation). */
  from: string
  /** Bottom-right corner (A1 notation), of the version it was read on. */
  to: string
  /** Rows from the top of the range that are header. */
  headerRows: number
  /** Names that replace the ones joined from the header, one per column. */
  columnNames?: string[]
  /** Settled only: the header band's text, row by row, as it was when settled. */
  header?: string[][]
  /** Settled only: the one-cell row just above the header band, when there is one. */
  title?: string
}

/**
 * What the worker records when a sheet misses the plain-table conditions
 * (`resource_version.reading_proposal`, Excel-tables spec §8.3.1).
 */
export interface ReadingProposal {
  /** The rules' proposal, absent when the shape cannot be expressed as one range. */
  rules?: TableReading & { likely: boolean }
  /** Every reason the sheet missed the plain-table conditions. */
  reasons: NoTableReason[]
  /** AI's proposal, with whether it agrees with the rules'. */
  ai?: TableReading & { kind: string; agrees: boolean }
}

/**
 * Why a version was not loaded into layer 2, when the key is what stopped it
 * (spec §6.6).
 *
 * **Written once, never cleared**, and deliberately not folded into
 * `no_table_reason`: that column belongs to the interpretation and is cleared
 * whenever a re-interpretation finds a table, which would take this reason with
 * it every hour. What this stops is the sweep offering a version that can never
 * be loaded — the ingest refuses it, the sweep has no way to know, and the pair
 * queues and refuses for ever.
 *
 * `key-missing` is separate because it is the one answered before the content is
 * read: the version's frozen schema either has the columns or it does not, and
 * issuing the `MERGE` without them is a binder error rather than a refusal.
 *
 * `ingest-failed` is the terminal state for an *error* rather than a refusal:
 * loading the version failed `LAKE_INGEST_FAILURE_LIMIT` times, a sweep apart.
 * Its own type below, because a key check can never answer it: the picker
 * renders what a check says, and must not be handed a value it has no words
 * for.
 */
export type KeyFault = 'key-missing' | 'key-null' | 'key-not-unique'
export type LakeIngestReason = KeyFault | 'ingest-failed'

/**
 * What a key check can answer, which is the recorded reasons plus one they will
 * never include.
 *
 * `key-float` is not a {@link KeyFault} because **no load ever decides it**.
 * `lake_ingest_reason` records why the ingest refused a version, and a float
 * key does not make it refuse one: the `MERGE` matches such a column like any
 * other ({@link canIdentifyRows}), so the rows load and there is nothing to
 * write down. What the key cannot do is be quoted back from outside, which is
 * settled where the key is set rather than where a version is loaded.
 *
 * **Such a version can still exist**, and the setting is not the only way in:
 * the type is inferred per version, so a column keyed while it read as
 * `integer` can read as `float` in the next one, under a key nothing re-asks
 * about (frozen at the Version step). That is the same drift a key column can
 * disappear into, and it is left alone here for the reason above — the load is
 * not what the type breaks.
 */
export type KeyCheckFault = KeyFault | 'key-float'

/**
 * Whether a column of this type can identify a row.
 *
 * Binary floating point is the one that cannot, and not because layer 2 breaks
 * on it: DuckDB's `=` holds for `NaN = NaN` and for `-0.0 = 0.0`, so a `MERGE`
 * matches such a column the way it matches any other. It fails at the boundary
 * — the value written out as text and read back by something else. `1.0` and
 * `1` are the same double, so two spellings a file keeps apart collapse into
 * one key, and a decimal spelling is not guaranteed to return to the bits it
 * came from. An identifier that cannot be quoted back is not one, whoever is
 * quoting: OData leaves `Edm.Double` out of the key types CSDL 4.01 §6.5
 * allows, and keeps `Edm.Decimal` in (ADR-055).
 *
 * Only inference produces types today (ADR-029), and it has no decimal to offer
 * — a column of exact decimals reads as `float` and is refused with the rest.
 * Settled types (ii-c, spec §6.5) are where that gets an answer.
 */
export function canIdentifyRows(type: ResourceColumnType): boolean {
  // A shape names no row either: several features at one place are normal (ADR-066)
  return type !== 'float' && type !== 'geometry'
}

/**
 * What a version's frozen counts say about a key, or `undefined` where they
 * cannot say (spec §6.3).
 *
 * The counts answer for **one column** — `nullCount` and `distinctCount`, both
 * recorded over every row when the version was interpreted (ADR-046). A
 * combination is outside what they hold, and a schema written before ADR-046
 * carries no `distinctCount` at all; in either case the answer has to come from
 * the content (`keyFault`), which is why this returns `undefined` rather than a
 * verdict.
 *
 * **One arithmetic, two readers.** The key-setting check and the OData feed
 * both ask whether a key identifies a row, and an answer they do not share is a
 * product that contradicts itself — a key the picker accepts and the feed
 * quietly refuses, with nothing able to explain the difference. (The lake
 * ingest asks the content instead, through `keyFault`.)
 */
export function frozenKeyFault(
  schema: ResourceSchema,
  key: readonly string[]
): KeyFault | null | undefined {
  if (key.length === 0) return undefined
  // Every column, not just the first: a combination stops at the guard below,
  // and a caller told `undefined` goes on to read columns that are not there.
  const named = key.map((name) => schema.columns.find((c) => c.name === name))
  if (named.some((column) => !column)) return 'key-missing'
  const column = named[0]!
  if (key.length > 1 || column.distinctCount === undefined) return undefined
  if (column.nullCount > 0) return 'key-null'
  return column.distinctCount === schema.rowCount ? null : 'key-not-unique'
}

/**
 * Why two versions could not be compared row by row (spec §7).
 *
 * Here rather than beside the service that produces it because the screen that
 * renders it needs the same list: the panel used to restate the union as string
 * literals, which is a set of cases that goes stale silently — a reason added
 * server-side renders as its own translation key.
 */
export type DiffUnavailableReason =
  /** The version has no predecessor (it is the first). */
  | 'no-previous-version'
  /**
   * One side has no row-level snapshot, and no key fault to name as what
   * stopped it.
   *
   * **Not a cause.** A version reaches this from every direction the
   * interpretation and the load can fail or decline, and from the ordinary gap
   * between the two: the load runs after the version exists, so a version
   * opened in that window is here and will leave it. Naming causes ("not
   * tabular, or from before the feature") reads as a diagnosis, and is wrong
   * for most of them.
   *
   * **A cause can still be recorded and still be this reason.** `noTableReason`
   * settles three of them at interpretation, and a version carrying one answers
   * here all the same — this is what is left once a `LakeIngestReason` is ruled
   * out, not "nothing is known". The version is where the rest is answered,
   * beside the version it belongs to.
   */
  | 'not-ingested'
  /** One side's content was purged, so it can no longer be compared. */
  | 'purged'
  /**
   * One side was given up on (spec §6.6) — reported as the reason itself rather
   * than folded into `not-ingested`, because these are the ones an operator can
   * act on: a key can be corrected, and the next version takes the correction;
   * a load that kept failing is one to go and look at. Told "not covered by
   * diffs", they would go looking for a cause that is not there.
   */
  | LakeIngestReason

// ── Queue job types ──
// Each job carries a validated payload (schemas below) so the worker never trusts
// an unvalidated queue message body.

/** Pipeline (data-plane): process one resource through Fetch → Version → Interpret → Lake → Index → Summarize. */
export const PIPELINE_JOB_TYPE = 'resource-pipeline' as const

/**
 * Pipeline runs an administrator's button fanned out, which the queue screen
 * lists apart from the runs a write sets off: a reprocess of every resource
 * (`reprocessAll`), and content indexed again (`indexOnly`).
 */
export const PIPELINE_REPROCESS_ALL_KIND = 'resource-pipeline-reprocess-all' as const
export const PIPELINE_INDEX_ONLY_KIND = 'resource-pipeline-index-only' as const

/** Maintenance: rebuild the search metadata index (optionally re-enqueue content). */
export const REINDEX_JOB_TYPE = 'reindex-metadata' as const

/** Maintenance: rebuild the search index under the current analysis (ADR-025). */
export const REANALYSE_INDEX_JOB_TYPE = 'reanalyse-search-index' as const

/** Maintenance: permanently erase a soft-deleted organization (externals then DB rows). */
export const PURGE_ORG_JOB_TYPE = 'purge-organization' as const

/**
 * Semantic search: build the vectors of every resource marked due
 * (`embedding_due_at`, ADR-054).
 *
 * The same shape as the document sync below: the write that changes a
 * resource's text marks the row in the same statement, and this job works
 * through the marks, not a payload — so one waiting job covers every mark set
 * before it runs (`unlessWaiting`), and the marks it reads together go to the
 * provider in one call rather than one call each.
 */
export const EMBED_JOB_TYPE = 'embed-resources' as const

/** Make one resource version unobtainable; layer 2 may keep its rows (ADR-043 §5). */
export const PURGE_VERSION_JOB_TYPE = 'purge-resource-version' as const

/** One-time migration: snapshot the current file of every unversioned resource
 *  as v1 (ADR-043). No re-fetch/re-index — just copies the live key. */
export const BACKFILL_VERSIONS_JOB_TYPE = 'backfill-resource-versions' as const

/**
 * One-time migration: record what each preview's row groups hold (ADR-055 §6).
 *
 * A Parquet read decodes a whole row group, so the feed pages by that number —
 * and previews written before it was recorded do not carry it. A page can ask
 * the file, but only the interpretation and this migration write it down.
 */
export const RECORD_ROW_GROUPS_JOB_TYPE = 'record-preview-row-groups' as const

/**
 * Read again the tables whose profile was worked out under another vocabulary
 * registry state (ADR-073 §決定 4): queued when a site changes the packs it
 * enables, and once at start, which a release changing a pack or the rules
 * reaches. One waiting job covers every reason (`unlessWaiting`).
 */
export const REFRESH_VOCABULARY_JOB_TYPE = 'refresh-vocabulary-profiles' as const

/** One-time migration: convert the versions the revert before ADR-044 §4 set
 *  aside, so `superseded` can leave the language. */
export const CONVERT_SET_ASIDE_JOB_TYPE = 'convert-set-aside-versions' as const

/** Retry a DuckLake ingest the pipeline's advisory Lake step failed (ADR-043). */
export const LAKE_INGEST_JOB_TYPE = 'lake-ingest-version' as const

/**
 * Rebuild one resource's layer 2 catalog from layer 1 (ADR-067): the move off
 * the shared catalog, and the repair of one whose objects are gone. Queued by
 * an ingest that finds the resource needs it, rather than run there — the
 * rebuild interprets the other versions, which an ingest already inside an
 * interpretation cannot.
 */
export const LAKE_REBUILD_JOB_TYPE = 'rebuild-lake-catalog' as const

/**
 * Drop a purged dataset's DuckLake tables and reclaim what they held (ADR-043
 * §5). Queued in the transaction that deletes the rows, so the tables go only
 * once the rows have, and the web, where a dataset is purged, never opens
 * DuckDB for it.
 */
export const DROP_LAKE_TABLES_JOB_TYPE = 'drop-lake-tables' as const

/**
 * Maintenance: write the abstracts a catalog is missing (ADR-053 §11).
 *
 * Its own job rather than the pipeline's `rebuildOnly`, which bypasses the
 * reuse check and would regenerate every Parquet and re-ingest all of DuckLake
 * to arrive at a sentence. The material is already in storage.
 *
 * Fanned out per package, and each package's resources are done one at a
 * time, one completion to a job (see `summary/backfill.ts` in the worker).
 */
export const SUMMARIZE_ALL_JOB_TYPE = 'summarize-all' as const
export const SUMMARIZE_PACKAGE_JOB_TYPE = 'summarize-package' as const

/**
 * Rewrite the search documents of every resource and dataset marked due
 * (`doc_sync_due_at`).
 *
 * The API writes the documents its edits marked when the sync's lock is free,
 * and leaves them to this when it is not. The rest of the marks come from
 * writers that cannot retry the index write — the Summarize step, which is
 * best-effort, the editor hiding an abstract (ADR-053 §9.3), a renamed
 * organization or group — so each marks the row in the statement that makes
 * the document stale and queues this; the retry is the queue's, and the hourly
 * sweep answers a job that was never written.
 *
 * One job for all of them rather than one per row: the job works through the
 * marks, not its payload, so one waiting job covers every mark set before it
 * runs (`unlessWaiting`), and one bulk write replaces a write — and a wait for
 * the index to refresh — per row.
 */
export const SYNC_SEARCH_DOCS_JOB_TYPE = 'sync-search-docs' as const

/**
 * Keyword search on PostgreSQL (ADR-061 stage 1;
 * docs/specs/jp/phase-search-postgresql.md §6): count the statistics again,
 * then bring layer 3 up to them. Daily on a site that writes the tables, and
 * at the end of a rebuild, which names itself so that the job records its end.
 */
export const REFRESH_SEARCH_STATS_JOB_TYPE = 'refresh-search-stats' as const

/**
 * Keyword search on PostgreSQL: write every dataset's and resource's terms
 * again, from the metadata and from what each resource's interpretation left
 * (spec §6.3). Queued from the admin screen; writes the metadata and fans out
 * one {@link REBUILD_SEARCH_UNITS_JOB_TYPE} per resource.
 */
export const REBUILD_SEARCH_TERMS_JOB_TYPE = 'rebuild-search-terms' as const
/** One resource's sections, written again for a rebuild; OpenSearch is not touched */
export const REBUILD_SEARCH_UNITS_JOB_TYPE = 'rebuild-search-units' as const

/**
 * Where a job stands (ADR-058), in the order a job moves through them: due
 * later, due and taken by nobody yet, held by a worker, or given up on.
 */
export const JOB_STATUSES = ['scheduled', 'waiting', 'running', 'dead'] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

/**
 * Which jobs are taken first (ADR-058 §6), by who waits for the result rather
 * than by what the job does: a person who just made an edit, nobody in
 * particular, or nobody at all — the runs a catalog-wide button fans out.
 * Taken in this order, and by `run_at` within one.
 */
export const JOB_PRIORITIES = ['high', 'normal', 'low'] as const
export type JobPriority = (typeof JOB_PRIORITIES)[number]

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

export const refreshSearchStatsJobSchema = z.object({ rebuildId: z.uuid().optional() })
export const rebuildSearchTermsJobSchema = z.object({ rebuildId: z.uuid() })
export const rebuildSearchUnitsJobSchema = z.object({
  rebuildId: z.uuid(),
  resourceId: z.uuid(),
})

/** A single file/directory entry in a ZIP manifest */
export interface ZipEntry {
  path: string
  size: number
  compressedSize: number
  lastModified: string
  isDirectory: boolean
}

/** Manifest describing the contents of a ZIP archive */
export interface ZipManifest {
  totalFiles: number
  totalSize: number
  totalCompressed: number
  truncated: boolean
  /** The archive's own claim of its entries, folders included — only when truncated */
  totalEntries?: number
  entries: ZipEntry[]
}
