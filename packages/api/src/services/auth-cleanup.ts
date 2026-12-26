/**
 * Deleting the Better Auth rows nothing will read again.
 *
 * Better Auth deletes expired rows only on the way past them. A session goes
 * when its own token comes back, so one nobody returns to stays for good, with
 * its IP address and User-Agent. Rate-limit counters and verifications are
 * swept table-wide, but only when a counter's window restarts or a
 * verification is looked up; without that traffic they stay too. The worker's
 * hourly sweep deletes all three, and KUKAN's own record of sign-ins past its
 * days (ADR-084).
 */

import { lt } from 'drizzle-orm'
import { rateLimit, session, signInLog, verification, type Database } from '@kukan/db'

const DAY_MS = 24 * 60 * 60 * 1000

export interface AuthCleanup {
  sessions: number
  verifications: number
  rateLimits: number
  signIns: number
}

/**
 * Delete expired sessions and verifications, and rate-limit counters last
 * touched more than `rateLimitRetentionMs` ago. Better Auth refuses an expired
 * session or verification already, so those go as soon as they expire. The
 * record of sign-ins stays for `signInLogRetentionDays`; for good where it is 0.
 */
export async function pruneExpiredAuthRows(
  db: Database,
  rateLimitRetentionMs: number,
  signInLogRetentionDays: number
): Promise<AuthCleanup> {
  // The application's clock, as Better Auth reads expiry by. One after another:
  // the sweep shares the worker's pool with its jobs
  const now = new Date()
  const sessions = await db
    .delete(session)
    .where(lt(session.expiresAt, now))
    .returning({ id: session.id })
  const verifications = await db
    .delete(verification)
    .where(lt(verification.expiresAt, now))
    .returning({ id: verification.id })
  const rateLimits = await db
    .delete(rateLimit)
    .where(lt(rateLimit.lastRequest, now.getTime() - rateLimitRetentionMs))
    .returning({ id: rateLimit.id })
  // Counted, not returned: an attack can leave a day's worth of rows in the hundreds of thousands
  const signIns =
    signInLogRetentionDays === 0
      ? null
      : await db
          .delete(signInLog)
          .where(lt(signInLog.createdAt, new Date(now.getTime() - signInLogRetentionDays * DAY_MS)))
  return {
    sessions: sessions.length,
    verifications: verifications.length,
    rateLimits: rateLimits.length,
    signIns: signIns?.rowCount ?? 0,
  }
}
