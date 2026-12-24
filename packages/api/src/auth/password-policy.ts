/**
 * Server-side enforcement of the password strength policy (@kukan/shared).
 *
 * The client-side meter can be bypassed, so every Better Auth endpoint that
 * sets a password passes through here. Callers get the `PASSWORD_TOO_WEAK`
 * code and render their own localized text — the strength feedback itself is
 * produced client-side, where the locale is known.
 */

import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import {
  checkPasswordGuessability,
  passwordLength,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from '@kukan/shared'

/**
 * The field that sets a password, by endpoint. Elsewhere `password` is the one
 * already on the account — sign-in, account deletion — and scoring it would
 * lock out the very users this policy exists to have let in. Nothing verifies
 * with `newPassword`, so elsewhere it is refused, unscored because scoring is
 * costly: an endpoint nobody listed (the reset flow that does not exist yet)
 * fails the day it is enabled rather than setting a password no one scored. One
 * added here needs a strict rate limit, as Better Auth gives `/change-password`.
 */
const PASSWORD_FIELDS = new Map<string, 'password' | 'newPassword'>([
  ['/sign-up/email', 'password'],
  ['/admin/create-user', 'password'],
  // The email-OTP plugin's reset is the one endpoint that names a *new*
  // password `password`. Listed before the plugin is enabled, because enabling
  // it otherwise creates an unscored path and nothing says so
  ['/email-otp/reset-password', 'password'],
  ['/change-password', 'newPassword'],
])

type AuthMiddlewareContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

export async function checkPasswordPolicy(ctx: AuthMiddlewareContext): Promise<void> {
  const body = ctx.body as Record<string, unknown> | undefined
  if (!body) return

  const field = PASSWORD_FIELDS.get(ctx.path)
  if (body.newPassword !== undefined && field !== 'newPassword') {
    throw new APIError('BAD_REQUEST', {
      message: 'This endpoint does not set a password',
      code: 'PASSWORD_NOT_ACCEPTED',
    })
  }
  const password = field && body[field]
  if (typeof password !== 'string') return

  // Length answers first, and by name. This hook runs ahead of Better Auth's
  // own length check, so without these a short password comes back as "too
  // weak" and a long one buys the superlinear cost of scoring it — and
  // `/admin/create-user` has no length check of its own to fall back on.
  // The codes match Better Auth's so callers branch on one vocabulary.
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new APIError('BAD_REQUEST', {
      message: `Password is longer than ${PASSWORD_MAX_LENGTH} characters`,
      code: 'PASSWORD_TOO_LONG',
    })
  }
  if (passwordLength(password) < PASSWORD_MIN_LENGTH) {
    throw new APIError('BAD_REQUEST', {
      message: `Password is shorter than ${PASSWORD_MIN_LENGTH} characters`,
      code: 'PASSWORD_TOO_SHORT',
    })
  }

  const strength = await checkPasswordGuessability(password, await accountHints(ctx, body))
  if (!strength || strength.acceptable) return

  throw new APIError('BAD_REQUEST', {
    message: 'Password is too easy to guess',
    code: 'PASSWORD_TOO_WEAK',
  })
}

/**
 * Account details the new password must not be derived from. Creation paths
 * carry them in the body; a change has only a session.
 */
async function accountHints(
  ctx: AuthMiddlewareContext,
  body: Record<string, unknown>
): Promise<{ email?: string; name?: string; displayName?: string | null }> {
  // The display name rides in `data` on the admin creation path, where Better
  // Auth carries the columns it was told about separately from its own
  const data = (body.data ?? {}) as Record<string, unknown>
  const fromBody = {
    email: asString(body.email),
    name: asString(body.name),
    displayName: asString(body.displayName) ?? asString(data.displayName),
  }
  if (fromBody.email || fromBody.name) return fromBody

  const session = await getSessionFromCtx(ctx).catch(() => null)
  if (!session?.user) return {}
  const { email, name, displayName } = session.user as {
    email: string
    name: string
    displayName?: string | null
  }
  return { email, name, displayName }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
