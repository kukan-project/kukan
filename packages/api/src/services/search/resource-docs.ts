/**
 * The resources' search documents as the sync builds them, for every writer of
 * an index: OpenSearch's documents and PostgreSQL's search tables (ADR-061)
 * come from the same rows the same way.
 */

import { and, eq, type SQL } from 'drizzle-orm'
import {
  type Database,
  type Transaction,
  packageTable,
  resource,
  resourcePipeline,
  profileVocabularies,
  schemaColumnNames,
} from '@kukan/db'
import type { ResourceDoc } from '@kukan/search-adapter'
import { vocabularySearchFields } from '@kukan/shared'
import { resourceDocColumns } from '../resource-service'

/** A resource the index holds a document for: live, of a published dataset (ADR-039) */
export const indexedResource = () =>
  and(eq(resource.state, 'active'), eq(packageTable.state, 'active'))

/**
 * What a resource's document is built from. The pipeline row is joined for the
 * table's column names (ADR-063) and what their vocabulary says (ADR-073).
 */
export const resourceDocSelect = () => ({
  ...resourceDocColumns,
  columns: schemaColumnNames(resourcePipeline.metadata),
  vocabularies: profileVocabularies(resourcePipeline.profile),
})

/** Resource rows the index may hold: active, under an active package (ADR-039). */
export function activeResourceDocRows(db: Database | Transaction, where: SQL | undefined) {
  return db
    .select(resourceDocSelect())
    .from(resource)
    .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
    .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
    .where(and(indexedResource(), where))
}

/** What a ResourceDoc is built from — the shape resourceDocColumns selects. */
export type ResourceRowForDoc = Awaited<ReturnType<typeof activeResourceDocRows>>[number]

export function buildResourceDoc(row: ResourceRowForDoc): ResourceDoc {
  return {
    id: row.id,
    packageId: row.packageId,
    name: row.name ?? undefined,
    description: row.description ?? undefined,
    format: row.format ?? undefined,
    section: row.section ?? undefined,
    summary: row.summary ?? undefined,
    ...(row.columns?.length && { columns: row.columns }),
    ...vocabularySearchFields(row.vocabularies),
    extras: row.extras,
  }
}
