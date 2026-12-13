/**
 * Password sign-in for sysadmins only (ADR-076 §8), while the site's SSO is on
 * and its sysadmin chose so. The sign-in screen hides the form as well; this
 * is what holds when a request comes in directly. Sign-up closes with it, in
 * isRegistrationAllowed.
 */

import { eq } from 'drizzle-orm'
import { BASE_ERROR_CODES } from 'better-auth'
import { APIError } from 'better-auth/api'
import { user, type Database } from '@kukan/db'
import type { SsoProviderService } from '../services/sso-provider-service'

export async function refusePasswordForNonSysadmins(
  db: Database,
  ssoProviders: SsoProviderService,
  path: string | undefined,
  body: unknown
): Promise<void> {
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
  // The same answer as a wrong password, so it tells no one whether the
  // address has an account
  if (found?.role !== 'sysadmin') {
    throw APIError.from('UNAUTHORIZED', BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD)
  }
}
