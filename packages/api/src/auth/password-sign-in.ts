/**
 * Password sign-in for sysadmins only (ADR-076 §8), while the site's SSO is on
 * and its sysadmin chose so. The sign-in screen hides the form as well; this
 * is what holds when a request comes in directly.
 */

import { eq } from 'drizzle-orm'
import { user, type Database } from '@kukan/db'
import type { SsoProviderService } from '../services/sso-provider-service'
import { noteRefusal } from './sign-in-refusal'

export const PASSWORD_SIGN_IN_PATH = '/sign-in/email'

/**
 * What a before hook returns to have Better Auth refuse the sign-in itself, or
 * undefined to let it through. A refused address is swapped for one no account
 * has, so the answer and the time it takes (a password hash is spent on an
 * unknown address too) are an unknown user's: neither tells whose address it is.
 */
export async function refusePasswordForNonSysadmins(
  db: Database,
  ssoProviders: SsoProviderService,
  body: unknown
): Promise<{ context: { body: { email: string } } } | undefined> {
  if (!(await ssoProviders.passwordSysadminOnly())) return

  const email = (body as { email?: unknown } | undefined)?.email
  if (typeof email !== 'string') return // Better Auth's own validation answers
  const [found] = await db
    .select({ id: user.id, role: user.role })
    .from(user)
    // Stored lowercased, by userEmailSchema and Better Auth alike
    .where(eq(user.email, email.toLowerCase()))
    .limit(1)
  if (found?.role === 'sysadmin') return
  noteRefusal(found?.id ?? null, found ? 'password-not-allowed' : 'unknown-user')
  // Better Auth merges this over the request's body
  return { context: { body: { email: `${crypto.randomUUID()}@kukan.invalid` } } }
}
