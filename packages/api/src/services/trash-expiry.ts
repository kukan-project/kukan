/**
 * Purging what has been in the trash past its days (ADR-082): datasets, and
 * resources deleted by themselves. The worker's hourly pass runs it.
 */

import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { packageTable, resource } from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { ConflictError, PURGE_RESOURCE_JOB_TYPE, type Logger } from '@kukan/shared'
import { SYSTEM_ACTOR, purgedName, writeAudit } from './audit'
import { PackageService } from './package-service'

/** How much one pass takes on; the rest waits for the next */
const EXPIRED_PACKAGES_PER_PASS = 100
const EXPIRED_RESOURCES_PER_PASS = 500

/**
 * In the trash past its days; never, where `days` is 0. In hours: a day of the
 * session's time zone may be 23, and the screen counts 24.
 */
function isExpired(table: typeof packageTable | typeof resource, days: number): SQL {
  if (days === 0) return sql`false`
  const since = sql`NOW() - make_interval(hours => ${days * 24})`
  return and(eq(table.state, 'deleted'), lt(table.deletedAt, since))!
}

/**
 * Start the days of what was trashed with no time recorded — before there was
 * the column, or by the previous version during a rollout.
 */
async function stampUndated(db: Database): Promise<void> {
  for (const table of [packageTable, resource]) {
    await db
      .update(table)
      .set({ deletedAt: sql`NOW()` })
      .where(and(eq(table.state, 'deleted'), isNull(table.deletedAt)))
  }
}

/** Take the expired resources out of the trash, each with the job that erases it */
async function purgeExpiredResources(db: Database, queue: JobQueue, days: number): Promise<number> {
  return queue.transaction(db, async (tx) => {
    const expired = tx
      .select({ id: resource.id })
      .from(resource)
      .where(isExpired(resource, days))
      .orderBy(asc(resource.deletedAt))
      .limit(EXPIRED_RESOURCES_PER_PASS)
      .for('update', { skipLocked: true })
    const purging = await tx
      .update(resource)
      .set({ state: 'purging', updated: sql`NOW()` })
      .where(inArray(resource.id, expired))
      .returning({
        id: resource.id,
        packageId: resource.packageId,
        name: resource.name,
        url: resource.url,
      })
    for (const { id, packageId, ...named } of purging) {
      await writeAudit(tx, SYSTEM_ACTOR, {
        entityType: 'resource',
        entityId: id,
        action: 'purge',
        changes: { packageId, ...purgedName(named) },
      })
    }
    await queue.enqueueMany(
      PURGE_RESOURCE_JOB_TYPE,
      purging.map((r) => ({ resourceId: r.id })),
      { tx, priority: 'low' }
    )
    return purging.length
  })
}

/** Mark an expired dataset past restoring. False when it was restored just now. */
async function takeExpiredPackage(db: Database, id: string, expired: SQL): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [taken] = await tx
      .update(packageTable)
      .set({ state: 'purging' })
      .where(and(eq(packageTable.id, id), expired))
      .returning({
        ownerOrg: packageTable.ownerOrg,
        title: packageTable.title,
        name: packageTable.name,
      })
    if (!taken) return false
    await writeAudit(tx, SYSTEM_ACTOR, {
      entityType: 'package',
      entityId: id,
      action: 'purge',
      changes: { ownerOrg: taken.ownerOrg, ...purgedName(taken) },
    })
    return true
  })
}

/**
 * Purge the expired datasets, the way a draft is: marked `purging` first and its
 * row deleted last, so one that fails partway is found and finished by the next
 * pass. Nobody is there to see an error and press the button again.
 */
async function purgeExpiredPackages(
  db: Database,
  deps: { search?: SearchAdapter; storage: StorageAdapter; queue: JobQueue },
  days: number,
  log: Logger
): Promise<number> {
  const expired = isExpired(packageTable, days)
  const due = await db
    .select({ id: packageTable.id, state: packageTable.state })
    .from(packageTable)
    // A draft's own purge leaves no `deletedAt`: that one is its editor's to retry
    .where(or(expired, and(eq(packageTable.state, 'purging'), isNotNull(packageTable.deletedAt))))
    .orderBy(asc(packageTable.deletedAt))
    .limit(EXPIRED_PACKAGES_PER_PASS)

  const service = new PackageService(db)
  let purged = 0
  for (const { id, state } of due) {
    try {
      // One already 'purging' was taken, and logged, by a pass that failed
      if (state === 'deleted' && !(await takeExpiredPackage(db, id, expired))) continue
      await service.finishPurge(id, deps)
      purged++
    } catch (err) {
      // One of its resources is being processed, or another pass finished it
      if (err instanceof ConflictError) continue
      log.warn(
        { err, packageId: id },
        'Could not purge an expired dataset; the next pass will retry'
      )
    }
  }
  return purged
}

/** `days` 0 keeps the trash for good, and still finishes a purge already begun */
export async function purgeExpiredTrash(
  db: Database,
  deps: { search?: SearchAdapter; storage: StorageAdapter; queue: JobQueue },
  days: number,
  log: Logger
): Promise<{ packages: number; resources: number }> {
  await stampUndated(db)
  // The datasets first: their resources go with them
  const packages = await purgeExpiredPackages(db, deps, days, log)
  return { packages, resources: await purgeExpiredResources(db, deps.queue, days) }
}
