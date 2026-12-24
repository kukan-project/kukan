/**
 * Password sign-in for sysadmins only (ADR-076 §8), while the site's SSO is on
 * and its sysadmin chose so. The sign-in screen hides the form as well; this
 * is what holds when a request comes in directly. Sign-up closes with it, in
 * isRegistrationAllowed.
 */

import { and, eq } from 'drizzle-orm'
import { BASE_ERROR_CODES } from 'better-auth'
import { APIError } from 'better-auth/api'
import { account, session, user, type Database } from '@kukan/db'
import type { SsoProviderService } from '../services/sso-provider-service'

/**
 * What a before hook returns to have Better Auth refuse the sign-in itself, or
 * undefined to let it through. A refused address is swapped for one no account
 * has, so the answer and the time it takes (a password hash is spent on an
 * unknown address too) are an unknown user's: neither tells whose address it is.
 */
export async function refusePasswordForNonSysadmins(
  db: Database,
  ssoProviders: SsoProviderService,
  path: string | undefined,
  body: unknown
): Promise<{ context: { body: { email: string } } } | undefined> {
  if (path !== '/sign-in/email') return
  if (!(await ssoProviders.passwordSysadminOnly())) return

  const email = (body as { email?: unknown } | undefined)?.email
  if (typeof email !== 'string') return // Better Auth's own validation answers
  const [found] = await db
    .select({ role: user.role })
    .from(user)
    // Stored lowercased, by userEmailSchema and Better Auth alike
    .where(eq(user.email, email.toLowerCase()))
    .limit(1)
  if (found?.role === 'sysadmin') return
  // Better Auth merges this over the request's body
  return { context: { body: { email: `${crypto.randomUUID()}@kukan.invalid` } } }
}

/**
 * Drop the new session of a password sign-in or a password change when the
 * password went meanwhile: an SSO link of an unverified address ends the
 * password, then the sessions (ADR-076 §4), and a request checked against the
 * password before may create its session after both. Locking the password's
 * row waits out a link that is deleting it; a link that deletes it later ends
 * this session too.
 */
export async function dropSessionWithoutPassword(
  db: Database,
  path: string | undefined,
  created: { id: string; userId: string }
): Promise<void> {
  if (path !== '/sign-in/email' && path !== '/change-password') return
  const [credential] = await db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, created.userId), eq(account.providerId, 'credential')))
    .for('share')
  if (credential) return
  await db.delete(session).where(eq(session.id, created.id))
  throw APIError.from('UNAUTHORIZED', BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD)
}
