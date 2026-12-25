/**
 * The site's one sign-up: the first user, who becomes its sysadmin (ADR-038,
 * ADR-079).
 */

import { APIError } from 'better-auth/api'
import type { Database } from '@kukan/db'
import { userNameSchema } from '@kukan/shared'
import { claimFirstUser, isBootstrapActive } from '../services/bootstrap'

export const SIGN_UP_PATH = '/sign-up/email'

const closed = () =>
  new APIError('FORBIDDEN', {
    message: 'Sign-up is only for the first user',
    code: 'SIGN_UP_CLOSED',
  })

/**
 * Before the endpoint runs: refuse a sign-up once there is a user, ahead of the
 * password scoring and hashing it would spend and of the answer that tells a
 * registered address, and a name the sign-up form would not send.
 */
export async function checkSignUp(db: Database, body: unknown): Promise<void> {
  if (!(await isBootstrapActive(db))) throw closed()
  enforceSignUpName(body)
}

/**
 * As the user is created, in the sign-up's transaction: of sign-ups that all
 * passed the check above, only one makes a user.
 */
export async function claimSignUp(tx: Database): Promise<void> {
  if (!(await claimFirstUser(tx))) throw closed()
}

/** `user.name` is a slug, which the endpoint itself does not ask for */
export function enforceSignUpName(body: unknown): void {
  const name = (body as Record<string, unknown> | undefined)?.name
  const result = userNameSchema.safeParse(name)
  if (result.success) return
  throw new APIError('BAD_REQUEST', {
    message: result.error.issues[0]?.message ?? 'Invalid name',
    code: 'INVALID_USER_NAME',
  })
}
