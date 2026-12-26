/**
 * Erasing a resource in the trash for good. `ResourceService.purge` leaves it
 * `purging` with a job queued, past restoring, and the job takes away its
 * content and, last, its row.
 */

import { and, eq, notExists, sql } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { orphanedObject, resource } from '@kukan/db'
import { readyJobsMatching, requeueStranded, type JobQueue } from '@kukan/queue'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { PREVIEW_PREFIX, PURGE_RESOURCE_JOB_TYPE, RESOURCE_PREFIX } from '@kukan/shared'
import { SEARCH_DOC_SYNC_LOCK, withGlobalAdvisoryLock } from './concurrency/advisory-lock'
import { deleteAllLakeKeys, deleteResourceLakes, listLakeKeys } from './lake/lake-catalog'
import { withResourceClaimsOrConflict } from './pipeline/pipeline-claim'
import { UPLOAD_PARKED_UNTIL } from './pipeline/storage-pointer'

/**
 * How long the purge waits: a run stopped by a delete just before may still be
 * landing a chunk, and the index deletes only what a refresh has shown it. The
 * resource is hidden meanwhile.
 */
export const PURGE_RESOURCE_DELAY_S = 60

/**
 * Delete the dataset's objects under `prefix` that are this resource's. Matched
 * without regard to case, as a prefix delete cannot: an older key takes the id as
 * the request that uploaded it spelled it.
 */
async function deleteResourceKeys(
  storage: StorageAdapter,
  prefix: string,
  resourceId: string
): Promise<void> {
  const own = `${prefix}${resourceId}`.toLowerCase()
  const keys = (await listLakeKeys(storage, prefix)).filter((k) => k.toLowerCase().startsWith(own))
  await deleteAllLakeKeys(storage, keys, `resource ${resourceId}`)
}

/**
 * Worker entry point: erase a resource left `purging` — its search documents,
 * its files with every version's, its layer 2, then its row, whose versions and
 * pipeline record go with it.
 *
 * The row goes last: it is what a retry finds the rest of the work by, so a
 * failure anywhere leaves it `purging` and the job runs again. Claimed
 * throughout (ADR-044), as every purge is: a run in flight would write files
 * back after the sweep, with no row left to name them.
 */
export async function purgeDeletedResource(
  db: Database,
  resourceId: string,
  deps: { search?: SearchAdapter; storage: StorageAdapter }
): Promise<{ purged: boolean }> {
  return withResourceClaimsOrConflict(db, [resourceId], async () => {
    const isTarget = and(eq(resource.id, resourceId), eq(resource.state, 'purging'))
    const [target] = await db
      .select({ packageId: resource.packageId })
      .from(resource)
      .where(isTarget)
      .limit(1)
    // Purged already, or with its dataset
    if (!target) return { purged: false }

    const { search, storage } = deps
    if (search) {
      // Under the sync's lock: a writer that read the row while it was live
      // cannot land the document after this
      await withGlobalAdvisoryLock(db, SEARCH_DOC_SYNC_LOCK, () =>
        search.deleteResources([resourceId])
      )
      await search.deleteContent(resourceId)
    }
    await Promise.all([
      deleteResourceKeys(storage, `${RESOURCE_PREFIX}${target.packageId}/`, resourceId),
      deleteResourceKeys(storage, `${PREVIEW_PREFIX}${target.packageId}/`, resourceId),
    ])
    await deleteResourceLakes(storage, [resourceId])

    await db.transaction(async (tx) => {
      const [gone] = await tx.delete(resource).where(isTarget).returning({
        storageKey: resource.storageKey,
        pendingStorageKey: resource.pendingStorageKey,
      })
      // An upload URL outlives the row, so what is written with it afterwards
      // is left to the sweep
      const keys = [gone?.storageKey, gone?.pendingStorageKey].filter((k) => k != null)
      if (keys.length > 0) {
        await tx
          .insert(orphanedObject)
          .values(keys.map((key) => ({ key, expiresAt: UPLOAD_PARKED_UNTIL })))
          .onConflictDoNothing()
      }
    })
    return { purged: true }
  })
}

/**
 * Run the purge again for every resource left `purging` with no job on its way,
 * as `ResourceVersionService.queueStrandedPurges` does for versions.
 */
export async function queueStrandedResourcePurges(
  db: Database,
  queue: JobQueue
): Promise<{ queued: number; revived: number }> {
  return queue.transaction(db, async (tx) => {
    const stranded = await tx
      .select({ resourceId: resource.id })
      .from(resource)
      .where(
        and(
          eq(resource.state, 'purging'),
          notExists(
            readyJobsMatching(
              tx,
              PURGE_RESOURCE_JOB_TYPE,
              sql`jsonb_build_object('resourceId', ${resource.id}::text)`
            )
          )
        )
      )
      .for('update', { skipLocked: true })
    return requeueStranded(queue, tx, PURGE_RESOURCE_JOB_TYPE, stranded, (s) => s.resourceId)
  })
}
