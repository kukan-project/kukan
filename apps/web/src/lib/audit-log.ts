import type { AuditAction, AuditEntityType } from '@kukan/shared'
import { buildQuery } from '@/lib/query'

export const AUDIT_LOG_PATH = '/dashboard/admin/audit-log'
export const AUDIT_CHANGES_PATH = `${AUDIT_LOG_PATH}/changes`
export const SIGN_IN_LOG_PATH = `${AUDIT_LOG_PATH}/sign-in`

export interface AuditLogItem {
  id: number
  entityType: AuditEntityType
  entityId: string
  action: AuditAction
  userId: string | null
  userName: string | null
  userEmail: string | null
  changes: Record<string, unknown> | null
  /** Today's names of the ids in this entry, for those that still have one */
  names: Record<string, string>
  createdAt: string
}

/** What was changed, and by whom, narrowed to one person by name, one target, or both */
export function auditChangesHref(filters: {
  user?: string | null
  target?: string | null
}): string {
  const query = buildQuery({ user: filters.user ?? '', target: filters.target ?? '' })
  return query ? `${AUDIT_CHANGES_PATH}?${query}` : AUDIT_CHANGES_PATH
}

/** The sign-in log, of everyone or of one user by name */
export function signInLogHref(user?: string): string {
  return user ? `${SIGN_IN_LOG_PATH}?${new URLSearchParams({ user })}` : SIGN_IN_LOG_PATH
}

/** What an entry is about: an id to narrow to, and a name where one is known */
export function auditTarget(entry: AuditLogItem): { id: string | null; name: string | null } {
  const text = (key: string) => {
    const value = entry.changes?.[key]
    return typeof value === 'string' ? value : null
  }
  switch (entry.entityType) {
    // A user's id is not a uuid, so it is in `changes` and entity_id is random
    case 'user': {
      const id = text('userId') ?? text('purgedUserId')
      return { id, name: (id && entry.names[id]) ?? text('purgedName') }
    }
    case 'catalog':
      return { id: null, name: null }
    case 'system_setting':
      return { id: entry.entityId, name: text('key') }
    case 'api_token':
      return { id: entry.entityId, name: text('name') }
    case 'sso_provider':
      return { id: entry.entityId, name: text('label') }
    case 'webhook_endpoint':
      return { id: entry.entityId, name: text('label') ?? text('host') }
    default:
      return { id: entry.entityId, name: entry.names[entry.entityId] ?? text('purgedName') }
  }
}
