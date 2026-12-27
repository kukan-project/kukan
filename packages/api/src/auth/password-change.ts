/**
 * The audit row for a user's own password change (ADR-085 §1). One an admin
 * sets is logged where it is made (user-service.ts).
 */

import { isAPIError } from 'better-auth/api'
import type { Database } from '@kukan/db'
import { writeAudit } from '../services/audit'

const CHANGE_PASSWORD_PATH = '/change-password'

/**
 * After Better Auth has changed it, so not in the same transaction. A failure
 * to write is logged and the change stands: answering an error would tell the
 * user that the old password is still the one to use.
 */
export async function auditPasswordChange(
  db: Database,
  ctx: {
    path?: string
    context: {
      returned?: unknown
      logger: { error: (message: string, ...args: unknown[]) => void }
    }
  }
): Promise<void> {
  const { returned, logger } = ctx.context
  if (ctx.path !== CHANGE_PASSWORD_PATH || !returned || isAPIError(returned)) return
  try {
    const { id } = (returned as { user: { id: string } }).user
    await writeAudit(
      db,
      { id, authMethod: 'session' },
      { entityType: 'user', action: 'change-password', changes: { userId: id } }
    )
  } catch (err) {
    logger.error('Could not record a password change', err)
  }
}
