/**
 * First-Run Bootstrap (ADR-038)
 * While the user table is empty, sign-up is open and the first one is promoted
 * to sysadmin. It closes there for good (ADR-079): every later user is created
 * by a sysadmin or at their first SSO sign-in.
 */

import { count } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { user } from '@kukan/db'
import { lockInTransaction } from './concurrency/advisory-lock'

// Bootstrap can never restart once a user row exists (deleted users still
// count as rows), so a positive result is cached for the process lifetime.
let userExists = false

/** True while the user table has zero rows. */
export async function isBootstrapActive(db: Database): Promise<boolean> {
  if (userExists) return false
  const [row] = await db.select({ value: count() }).from(user)
  if (row.value > 0) userExists = true
  return !userExists
}

/**
 * Whether the user `tx` is about to create is the site's first. Concurrent
 * sign-ups can all see an empty table, so each holds the lock to the end of its
 * transaction: the next one looks once the first has committed its user, or
 * takes its place if it rolled back.
 */
export async function claimFirstUser(tx: Database): Promise<boolean> {
  await lockInTransaction(tx, 'first_user', '')
  return isBootstrapActive(tx)
}

/** Drop the cached state (tests). */
export function resetBootstrapCache(): void {
  userExists = false
}
