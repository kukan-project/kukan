/**
 * KUKAN Audit Log
 * One row per change to who may do what, to the settings and to the catalog
 * (ADR-085), written in the transaction that makes it
 */

import { isDeepStrictEqual } from 'node:util'
import { lt, sql } from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import { auditLog } from '@kukan/db'
import type { AuditAction, AuditEntityType } from '@kukan/shared'
import type { AppContext } from '../context'

/**
 * Who made the change and how they signed in: the request's user, passed as
 * is, or `sso` for what an SSO sign-in does by itself (ADR-076 §7)
 */
export type AuditActor = {
  id: string
  authMethod: NonNullable<AppContext['user']>['authMethod'] | 'sso'
}

const DAY_MS = 24 * 60 * 60 * 1000

/** What the site does with nobody asking: an expired trash's purge (ADR-082) */
export const SYSTEM_ACTOR = { id: null, authMethod: 'system' } as const

/**
 * What a row may be written for. No method for what the worker finishes of
 * someone's request, which has a row of its own.
 */
export type AuditSource =
  AuditActor | typeof SYSTEM_ACTOR | { id: string | null; authMethod: undefined }

export interface AuditEntry {
  entityType: AuditEntityType
  /** Omitted for entities without a uuid id (users): their id goes in `changes` */
  entityId?: string
  action: AuditAction
  changes: Record<string, unknown>
}

/**
 * Which of `keys` an edit changed. Only their names go in the log: a value
 * would outlive the purge meant to erase it (ADR-085 §2).
 */
export function changedFields<K extends string>(
  before: Partial<Record<K, unknown>>,
  after: Partial<Record<K, unknown>>,
  keys: readonly K[]
): string[] {
  return keys.filter((key) => !isDeepStrictEqual(before[key], after[key]))
}

/**
 * What a purge's row calls the thing erased, its id leading nowhere afterwards.
 * Only a purge's: elsewhere the name is looked up when the log is read.
 */
export function purgedName(row: {
  title?: string | null
  name: string | null
  url?: string | null
}) {
  return { purgedName: row.title || row.name || (row.url ? withoutSecrets(row.url) : null) }
}

/** An address less the parts that can hold a key. An uploaded file's is its name, left as it is. */
function withoutSecrets(address: string): string {
  // The parser takes one with spaces around it, so registration does too
  if (!/^\s*https?:/i.test(address) || !URL.canParse(address)) return address
  const { origin, pathname } = new URL(address)
  return origin + pathname
}

/** Never put a secret in `changes`: the log is read by every sysadmin and kept for years. */
export async function writeAudit(
  db: Database | Transaction,
  actor: AuditSource,
  entry: AuditEntry
): Promise<void> {
  await db.insert(auditLog).values({
    entityType: entry.entityType,
    entityId: entry.entityId ?? sql`gen_random_uuid()`,
    action: entry.action,
    userId: actor.id,
    changes: { ...entry.changes, authMethod: actor.authMethod },
  })
}

/** Delete the rows older than `retentionDays`, none where it is 0. Returns how many went. */
export async function pruneAuditLog(db: Database, retentionDays: number): Promise<number> {
  if (retentionDays === 0) return 0
  const deleted = await db
    .delete(auditLog)
    .where(lt(auditLog.createdAt, new Date(Date.now() - retentionDays * DAY_MS)))
  return deleted.rowCount ?? 0
}
