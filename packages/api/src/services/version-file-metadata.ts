/**
 * The embedded metadata read from a version's file (ADR-081), kept in a table
 * no public route reads.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import { resourceVersion, resourceVersionFileMetadata } from '@kukan/db'
import type { Database, Transaction } from '@kukan/db'
import type { FileMetadataReading } from '@kukan/shared'
import { stillHeld, type ResourceClaim } from './pipeline/pipeline-claim'

export async function versionHasFileMetadata(
  db: Pick<Database, 'select'>,
  resourceId: string,
  version: number
): Promise<boolean> {
  const rows = await db
    .select({ versionId: resourceVersionFileMetadata.versionId })
    .from(resourceVersionFileMetadata)
    .innerJoin(resourceVersion, eq(resourceVersion.id, resourceVersionFileMetadata.versionId))
    .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, version)))
    .limit(1)
  return rows.length > 0
}

/**
 * Record what reading a version's file came to, in place of an earlier reading.
 * A failure does not replace a reading that succeeded: the file is the same
 * one, so the failure is the moment's.
 *
 * Only onto an active version and under the claim, in the one statement: a
 * purge deletes this row, and a run it displaced must not write it back.
 */
export async function setVersionFileMetadataIfHeld(
  db: Pick<Database, 'execute'>,
  claim: ResourceClaim | null,
  v: { resourceId: string; version: number; reading: FileMetadataReading }
): Promise<void> {
  const read = v.reading.status === 'read' ? v.reading : null
  const reason = v.reading.status === 'failed' ? v.reading.reason : null
  await db.execute(sql`
    INSERT INTO resource_version_file_metadata AS m
      (version_id, status, reason, fields, truncated, warning)
    SELECT v.id, ${v.reading.status}::varchar, ${reason}::varchar,
           ${JSON.stringify(read?.fields ?? [])}::jsonb,
           ${read?.truncated ?? false}::boolean, ${read?.warning ?? null}::text
    FROM resource_version v
    WHERE v.resource_id = ${v.resourceId}::uuid
      AND v.version = ${v.version}
      AND v.state = 'active'
      AND ${stillHeld(claim)}
    ON CONFLICT (version_id) DO UPDATE
    SET status = excluded.status, reason = excluded.reason, fields = excluded.fields,
        truncated = excluded.truncated, warning = excluded.warning, updated = NOW()
    WHERE NOT (m.status = 'read' AND excluded.status = 'failed')
  `)
}

/** Give a version a revert issued the reading of the version it copied. */
export async function copyVersionFileMetadata(
  tx: Transaction,
  resourceId: string,
  from: number,
  to: number
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO resource_version_file_metadata
      (version_id, status, reason, fields, truncated, warning)
    SELECT t.id, m.status, m.reason, m.fields, m.truncated, m.warning
    FROM resource_version_file_metadata m
    JOIN resource_version s ON s.id = m.version_id
    JOIN resource_version t ON t.resource_id = s.resource_id AND t.version = ${to}
    WHERE s.resource_id = ${resourceId}::uuid AND s.version = ${from}
  `)
}

/** Delete a version's reading, with the purge of its content. */
export async function deleteVersionFileMetadata(
  db: Pick<Database | Transaction, 'delete'>,
  versionId: string
): Promise<void> {
  await db
    .delete(resourceVersionFileMetadata)
    .where(eq(resourceVersionFileMetadata.versionId, versionId))
}

/**
 * Delete the readings of versions already purged, and say how many: a worker of
 * a release before the table, during a deployment or after a rollback, purges a
 * version without knowing of its reading, and no purge comes back for it.
 */
export async function deletePurgedFileMetadata(
  db: Pick<Database, 'select' | 'delete'>
): Promise<number> {
  const purged = db
    .select({ id: resourceVersion.id })
    .from(resourceVersion)
    .where(eq(resourceVersion.state, 'purged'))
  const deleted = await db
    .delete(resourceVersionFileMetadata)
    .where(inArray(resourceVersionFileMetadata.versionId, purged))
    .returning({ versionId: resourceVersionFileMetadata.versionId })
  return deleted.length
}
