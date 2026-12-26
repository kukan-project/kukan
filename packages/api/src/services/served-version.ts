/** Which version's content a resource serves, asked of many resources at once. */

import { and, desc, eq, inArray, or, type SQL } from 'drizzle-orm'
import { resource, resourceVersion } from '@kukan/db'
import type { Database } from '@kukan/db'
import type { VersionState } from '@kukan/shared'

/**
 * The states in which a version can be the one being served.
 *
 * Every state but `purged`, and `purging` is the one worth naming: a purge in
 * flight is still what the resource is serving until the worker moves the
 * pointer, so a reader that left it out would answer "something else is live"
 * for the whole of a purge. Shared so the view and the purge cannot drift into
 * two answers (spec §9.6).
 *
 * `superseded` is here because the state still exists in old rows: a revert
 * publishes forward and never writes it (ADR-044 §4), but nothing has migrated
 * what the scheme before wrote. **Reading it out is the migration's job, not a
 * predicate's** — every attempt to encode the difference here got one case or
 * another wrong.
 */
export const SERVING_STATES: VersionState[] = ['active', 'superseded', 'purging']

/**
 * The version each resource of `scope` serves; no row for one serving none.
 *
 * The live object's owner, or where none owns it the newest holding the same
 * content: {@link ResourceVersionService.liveVersion}'s answer over
 * {@link SERVING_STATES}, which says why, in one statement.
 */
export function servedVersions(db: Pick<Database, 'selectDistinctOn'>, scope: SQL | undefined) {
  const owns = eq(resourceVersion.storageKey, resource.storageKey)
  return db
    .selectDistinctOn([resourceVersion.resourceId], {
      resourceId: resourceVersion.resourceId,
      versionId: resourceVersion.id,
      version: resourceVersion.version,
    })
    .from(resource)
    .innerJoin(
      resourceVersion,
      and(
        eq(resourceVersion.resourceId, resource.id),
        inArray(resourceVersion.state, SERVING_STATES),
        or(owns, eq(resourceVersion.hash, resource.hash))
      )
    )
    .where(scope)
    .orderBy(resourceVersion.resourceId, desc(owns), desc(resourceVersion.version))
    .as('served')
}
