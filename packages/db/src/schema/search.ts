/**
 * KUKAN keyword search on PostgreSQL (ADR-061; docs/specs/jp/phase-search-postgresql.md §4)
 *
 * Terms are numbered in a dictionary and held as arrays of term IDs and
 * counts, in three tables with three roles: which datasets match
 * (`package_search`), how well each section of a resource's text scores
 * (`content_unit`), and which sections to score first for a common term
 * (`unit_term_top`). All of them derive from the metadata and the
 * interpretation artifacts, and can be rebuilt from those.
 */

import {
  pgTable,
  uuid,
  text,
  integer,
  smallint,
  bigint,
  boolean,
  real,
  timestamp,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core'
import { packageTable } from './package'
import { resource } from './resource'
import { pgvector } from './pgvector'

/** pgvector half-precision vector without a fixed dimension (ADR-061 §決定 5) */
const halfvec = pgvector('halfvec')

/**
 * The dictionary. An ID once given never changes, and no term is removed: a
 * writer may hold an ID it has not written yet. A term nothing uses any more
 * drops out of `search_term_df` and matches nothing (spec §4.1).
 */
export const searchTerm = pgTable('search_term', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  lexeme: text('lexeme').notNull().unique(),
})

/** Document frequency per field (statistics numbers, spec §4.2), recounted by the periodic job */
export const searchTermDf = pgTable(
  'search_term_df',
  {
    termId: integer('term_id').notNull(),
    field: smallint('field').notNull(),
    df: integer('df').notNull(),
  },
  (table) => [primaryKey({ columns: [table.field, table.termId] })]
)

/** Row count and mean length per field, recounted by the periodic job */
export const searchFieldStats = pgTable('search_field_stats', {
  field: smallint('field').primaryKey(),
  n: integer('n').notNull(),
  avgdl: real('avgdl').notNull(),
  updated: timestamp('updated', { withTimezone: true }).notNull(),
  /** The sections' mean length layer 3's scores were last worked out with (spec §6.1) */
  scoredAvgdl: real('scored_avgdl'),
})

/**
 * Layer 1: one row per dataset that has a parent document in OpenSearch.
 * Decides which datasets match, counts them and their facets.
 *
 * Only GIN indexes. A btree on a facet column tempts the planner into
 * rechecking `term_set` on the heap row by row, detoasting the array each
 * time (ADR-061 §決定 2). Queries on this table run with seq scans off.
 */
export const packageSearch = pgTable(
  'package_search',
  {
    packageId: uuid('package_id')
      .primaryKey()
      .references(() => packageTable.id, { onDelete: 'cascade' }),
    /** Every term of the metadata, the resources' metadata and the sections: IDs ascending, no tags */
    termSet: integer('term_set').array().notNull(),
    /** Metadata terms as `term ID × 8 + field`, with their counts and each field's length */
    metaTerms: integer('meta_terms').array().notNull(),
    metaTfs: smallint('meta_tfs').array().notNull(),
    metaDl: smallint('meta_dl').array().notNull(),
    /** Tags as they are, not analysed: a query equal to one matches (spec §4.2) */
    tags: text('tags').array().notNull(),
    name: text('name').notNull(),
    organization: text('organization'),
    ownerOrgId: uuid('owner_org_id'),
    creatorUserId: text('creator_user_id'),
    licenseId: text('license_id'),
    groups: text('groups').array().notNull(),
    extrasPairs: text('extras_pairs').array().notNull(),
    // Held by any of the dataset's resources, as today's has_child
    formats: text('formats').array().notNull(),
    resourceExtrasPairs: text('resource_extras_pairs').array().notNull(),
    vocabMeanings: text('vocab_meanings').array().notNull(),
    areaRoots: text('area_roots').array().notNull(),
    areaPlaces: text('area_places').array().notNull(),
    private: boolean('private').notNull(),
    state: text('state').notNull(),
    created: timestamp('created', { withTimezone: true }),
    updated: timestamp('updated', { withTimezone: true }),
    analyzerVersion: smallint('analyzer_version').notNull(),
  },
  (table) => [
    index('idx_package_search_term_set').using('gin', table.termSet).with({ fastupdate: false }),
    index('idx_package_search_tags').using('gin', table.tags).with({ fastupdate: false }),
  ]
)

/**
 * Layer 2: one row per section of a resource's text. Scored, and returned as
 * the passage. The text itself stays in the artifact; the row holds where.
 *
 * `terms` and `tfs` are STORAGE MAIN (set in the migration), kept in the row
 * so that reading a candidate is one heap page rather than four.
 */
export const contentUnit = pgTable(
  'content_unit',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => resource.id, { onDelete: 'cascade' }),
    packageId: uuid('package_id').notNull(),
    version: integer('version').notNull(),
    /** Order within the resource */
    seq: integer('seq').notNull(),
    /** 0 document artifact, 1 table profile, 2 text format, 3 ZIP listing */
    source: smallint('source').notNull(),
    // Where: which character of which indexed line, start inclusive, end exclusive
    lineFrom: integer('line_from').notNull(),
    charFrom: integer('char_from').notNull(),
    lineTo: integer('line_to').notNull(),
    charTo: integer('char_to').notNull(),
    pageFrom: integer('page_from'),
    pageTo: integer('page_to'),
    heading: text('heading'),
    dl: smallint('dl').notNull(),
    terms: integer('terms').array().notNull(),
    tfs: smallint('tfs').array().notNull(),
    /** Not written in stage 1 (ADR-061 §決定 5) */
    embedding: halfvec('embedding'),
    analyzerVersion: smallint('analyzer_version').notNull(),
  },
  (table) => [
    index('idx_content_unit_terms').using('gin', table.terms).with({ fastupdate: false }),
    index('idx_content_unit_resource').on(table.resourceId, table.seq),
    index('idx_content_unit_package').on(table.packageId),
  ]
)

/**
 * Layer 3: for each common term, the sections it scores highest in. A
 * search's candidates for that term. `impact` is BM25's tf part, without idf.
 */
export const unitTermTop = pgTable(
  'unit_term_top',
  {
    termId: integer('term_id').notNull(),
    unitId: bigint('unit_id', { mode: 'number' }).notNull(),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => resource.id, { onDelete: 'cascade' }),
    impact: real('impact').notNull(),
  },
  (table) => [
    // INCLUDE (unit_id, resource_id) is added in the migration's SQL, which
    // Drizzle cannot express: candidates come from an index-only scan
    index('idx_unit_term_top_term').on(table.termId, table.impact.desc().nullsFirst()),
    // A resource's rows are replaced with its sections, and the foreign key cascades through it
    index('idx_unit_term_top_resource').on(table.resourceId),
  ]
)

/**
 * The rebuild of the search tables an administrator asked for (spec §6.3):
 * the last one only, each replacing the one before. Its per-resource jobs
 * count themselves off here, and the one that brings the count to the total
 * queues the statistics, which write `finished`. A rebuild then says it ended,
 * and which resources it could not write, rather than leaving the counts to
 * be compared.
 */
export const searchRebuild = pgTable('search_rebuild', {
  id: uuid('id').primaryKey().defaultRandom(),
  created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  /** Set when the per-resource jobs are queued; null until then */
  total: integer('total'),
  done: integer('done').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  finished: timestamp('finished', { withTimezone: true }),
})

/** A resource the rebuild could not write, and why; named through the resource while it lasts */
export const searchRebuildFailure = pgTable(
  'search_rebuild_failure',
  {
    rebuildId: uuid('rebuild_id')
      .notNull()
      .references(() => searchRebuild.id, { onDelete: 'cascade' }),
    resourceId: uuid('resource_id').notNull(),
    reason: text('reason').notNull(),
  },
  (table) => [primaryKey({ columns: [table.rebuildId, table.resourceId] })]
)
