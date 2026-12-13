/**
 * Keyword search on PostgreSQL (ADR-061): the constants the writes, the
 * periodic job and the query all read (docs/specs/jp/phase-search-postgresql.md
 * §4.2, §4.5).
 */

/** Where a section's text was read from, as `content_unit.source` holds it */
export const CONTENT_UNIT_SOURCES = {
  /** A document's text artifact: lines are its blocks */
  document: 0,
  /** A table's profile: lines are those the content index takes from it */
  profile: 1,
  /** A text format, or the head of a table with no profile */
  text: 2,
  /** A ZIP's listing */
  manifest: 3,
} as const

export type ContentUnitSource = keyof typeof CONTENT_UNIT_SOURCES

/** The statistics number of the sections (spec §4.2) */
export const CONTENT_UNIT_STATS_FIELD = 15

/** BM25's parameters, Lucene's defaults as OpenSearch scores with today */
export const BM25_K1 = 1.2
export const BM25_B = 0.75

/** Layer 3: at most this many of one resource's sections per term */
export const UNIT_TOP_PER_RESOURCE = 3
/** Layer 3: sections kept per term, the larger of this and {@link UNIT_TOP_DF_SHARE} of its df */
export const UNIT_TOP_MIN_PER_TERM = 1_000
export const UNIT_TOP_DF_SHARE = 0.01
/** Layer 3: only a term in more sections than this has rows */
export const UNIT_TOP_DF_THRESHOLD = 5_000
/**
 * Layer 3's scores are worked out again when the sections' mean length has
 * moved by this share since they were: every row is rewritten, so not for
 * the drift a day's writes make (ADR-061 §決定 4)
 */
export const UNIT_TOP_AVGDL_DRIFT = 0.05
