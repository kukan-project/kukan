/**
 * The embedded metadata read from a version's file (ADR-081), kept in a table
 * no public route reads.
 */

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { resource, resourcePipeline, resourceVersion, resourceVersionFileMetadata } from '@kukan/db'
import type { Database, Transaction } from '@kukan/db'
import {
  carriesFileMetadata,
  fileMetadataConcerns,
  type FileMetadataCheck,
  type FileMetadataReading,
} from '@kukan/shared'
import { servedVersions } from './served-version'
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

/**
 * The readings of the files that resources serve now, for the dataset's editors
 * only: the caller has checked that. Null where the file has not been read.
 */
async function servedReadings(db: Pick<Database, 'select' | 'selectDistinctOn'>, of: SQL) {
  const m = resourceVersionFileMetadata
  const scope = and(eq(resource.state, 'active'), of)
  const served = servedVersions(db, scope)
  const rows = await db
    .select({
      id: resource.id,
      format: resource.format,
      urlType: resource.urlType,
      pipelineStatus: resourcePipeline.status,
      status: m.status,
      reason: m.reason,
      fields: m.fields,
      truncated: m.truncated,
      warning: m.warning,
    })
    .from(resource)
    .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
    .leftJoin(served, eq(served.resourceId, resource.id))
    .leftJoin(m, eq(m.versionId, served.versionId))
    .where(scope)
    .orderBy(resource.position, resource.id)
  return rows.map(({ id, format, ...r }) => {
    let reading: FileMetadataReading | null = null
    // A link sends readers to its URL as it is now, and one whose last run failed
    // may still hold the file of the URL before: nobody has read what they get
    const stale = r.urlType !== 'upload' && r.pipelineStatus !== 'complete'
    if (stale) {
      reading = null
    } else if (r.status === 'read') {
      reading = {
        status: 'read',
        fields: r.fields ?? [],
        truncated: r.truncated ?? false,
        ...(r.warning && { warning: r.warning }),
      }
    } else if (r.status === 'failed') {
      reading = { status: 'failed', reason: r.reason ?? 'unreadable' }
    }
    return { id, format, reading }
  })
}

/** What was read of the file a resource serves; null where it has not been read. */
export async function getServedFileMetadata(
  db: Pick<Database, 'select' | 'selectDistinctOn'>,
  resourceId: string
): Promise<FileMetadataReading | null> {
  const [row] = await servedReadings(db, eq(resource.id, resourceId))
  return row?.reading ?? null
}

/**
 * The resources of a dataset an editor should look at: what kinds of
 * information each file holds, without the values, and the files that could not
 * be read whole or have not been.
 */
export async function listFileMetadataChecks(
  db: Pick<Database, 'select' | 'selectDistinctOn'>,
  packageId: string
): Promise<FileMetadataCheck[]> {
  const checks: FileMetadataCheck[] = []
  for (const row of await servedReadings(db, eq(resource.packageId, packageId))) {
    const { id, format, reading } = row
    if (!carriesFileMetadata(format)) continue
    let status: FileMetadataCheck['status'] = reading?.status ?? 'unread'
    let kinds: FileMetadataCheck['kinds'] = []
    if (reading?.status === 'read') {
      kinds = fileMetadataConcerns(format, reading.fields).map((c) => c.kind)
      if (reading.warning || reading.truncated) status = 'partial'
    }
    if (status !== 'read' || kinds.length > 0) checks.push({ resourceId: id, status, kinds })
  }
  return checks
}
