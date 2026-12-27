/**
 * Reading the audit log (ADR-085 §5). It is written with each change
 * (audit.ts); nothing here or elsewhere edits it.
 */

import { and, desc, eq, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  announcement,
  auditLog,
  group,
  organization,
  packageTable,
  resource,
  user,
  type Database,
} from '@kukan/db'
import {
  isUuid,
  type AuditAction,
  type AuditEntityType,
  type PaginationParams,
} from '@kukan/shared'
import { ofUsers, type LogUserFilter } from './log-user-filter'

export interface AuditLogFilters extends LogUserFilter {
  entityType?: AuditEntityType
  action?: AuditAction
  /** What was changed, by its id or its exact name in addresses; for a dataset, its resources too */
  target?: string
  /** From this instant on */
  from?: Date
  /** Up to, not including, this instant */
  to?: Date
}

/** The ids in a row's `changes` that a reader needs a name for */
const NAMED_IN_CHANGES = ['ownerOrg', 'previousOwnerOrg', 'packageId', 'userId'] as const

export class AuditLogService {
  constructor(private db: Database) {}

  /** Newest first */
  async list({ offset = 0, limit = 20, ...filters }: PaginationParams & AuditLogFilters) {
    const targets = filters.target ? await this.idsOf(filters.target) : undefined
    const where = this.filtered(filters, targets)
    const [rows, total] = await Promise.all([
      this.db
        .select({
          id: auditLog.id,
          entityType: auditLog.entityType,
          entityId: auditLog.entityId,
          action: auditLog.action,
          // Null for what the site did itself, and for a purged user
          userId: auditLog.userId,
          userName: user.name,
          userEmail: user.email,
          changes: auditLog.changes,
          createdAt: auditLog.createdAt,
        })
        .from(auditLog)
        .leftJoin(user, eq(user.id, auditLog.userId))
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(limit)
        .offset(offset),
      this.db.$count(auditLog, where),
    ])

    const mentioned = rows.map((row) => [
      row.entityId,
      ...NAMED_IN_CHANGES.flatMap((key) => {
        const id = row.changes?.[key]
        return typeof id === 'string' ? [id] : []
      }),
    ])
    const names = await this.currentNames([...new Set(mentioned.flat())])
    const items = rows.map((row, i) => ({
      ...row,
      names: Object.fromEntries(
        mentioned[i].flatMap((id) => (names.has(id) ? [[id, names.get(id)!]] : []))
      ),
    }))
    return { items, total, offset, limit }
  }

  /**
   * What each of these is called today, the log itself keeping ids only. One
   * that has been purged is named by the row of its purge alone.
   */
  private async currentNames(ids: string[]): Promise<Map<string, string>> {
    // A user's id is not a uuid; the others' columns refuse one that is not
    const uuids = ids.filter(isUuid)
    const found = await Promise.all([
      this.db
        .select({ id: packageTable.id, title: packageTable.title, name: packageTable.name })
        .from(packageTable)
        .where(inArray(packageTable.id, uuids)),
      this.db
        .select({ id: resource.id, title: resource.name, name: resource.url })
        .from(resource)
        .where(inArray(resource.id, uuids)),
      this.db
        .select({ id: organization.id, title: organization.title, name: organization.name })
        .from(organization)
        .where(inArray(organization.id, uuids)),
      this.db
        .select({ id: group.id, title: group.title, name: group.name })
        .from(group)
        .where(inArray(group.id, uuids)),
      this.db
        .select({ id: announcement.id, title: announcement.title, name: announcement.title })
        .from(announcement)
        .where(inArray(announcement.id, uuids)),
      this.db
        .select({ id: user.id, title: user.name, name: user.name })
        .from(user)
        .where(inArray(user.id, ids)),
    ])
    return new Map(
      found.flat().flatMap(({ id, title, name }) => {
        const shown = title || name
        return shown ? [[id, shown] as const] : []
      })
    )
  }

  private filtered(filters: AuditLogFilters, targets?: string[]): SQL | undefined {
    return and(
      ofUsers(this.db, auditLog.userId, filters),
      filters.entityType && eq(auditLog.entityType, filters.entityType),
      filters.action && eq(auditLog.action, filters.action),
      targets && this.about(targets),
      filters.from && gte(auditLog.createdAt, filters.from),
      filters.to && lt(auditLog.createdAt, filters.to)
    )
  }

  /** The thing itself, or what an address calls by this name today */
  private async idsOf(target: string): Promise<string[]> {
    const named = await Promise.all(
      [packageTable, organization, group, user].map((table) =>
        this.db.select({ id: table.id }).from(table).where(eq(table.name, target))
      )
    )
    return [isUuid(target) ? target.toLowerCase() : target, ...named.flat().map(({ id }) => id)]
  }

  /**
   * Rows about these: with a dataset, its resources and their versions; with a
   * resource, its registration along with the dataset; with a user, whom a row
   * names in `changes`, their id being no uuid.
   */
  private about(ids: string[]): SQL | undefined {
    const uuids = ids.filter(isUuid)
    const inDataset = this.db
      .select({ id: resource.id })
      .from(resource)
      .where(inArray(resource.packageId, uuids))
    // Version rows from before they named the dataset, their resource purged:
    // the log's other rows about it say which
    const said = alias(auditLog, 'said')
    const saidOfResource = this.db
      .select({ id: said.entityId })
      .from(said)
      .where(
        and(
          inArray(said.entityType, ['resource', 'resource_version']),
          inArray(sql`${said.changes} ->> 'packageId'`, ids)
        )
      )
    const change = (key: string) => sql`${auditLog.changes} ->> ${sql.raw(`'${key}'`)}`
    return or(
      inArray(auditLog.entityId, uuids),
      inArray(change('packageId'), ids),
      inArray(change('userId'), ids),
      inArray(change('purgedUserId'), ids),
      and(
        eq(auditLog.entityType, 'resource_version'),
        or(inArray(auditLog.entityId, inDataset), inArray(auditLog.entityId, saidOfResource))
      ),
      ...uuids.map((id) => sql`${auditLog.changes} -> 'resourceIds' ? ${id}`)
    )
  }
}
