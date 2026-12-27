/**
 * KUKAN Group Service
 * Business logic for group management
 */

import { eq, ilike, and, or, sql, count, getTableColumns, inArray } from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import { group, userGroupMembership, user, packageTable, packageGroup } from '@kukan/db'
import { NotFoundError, ValidationError, isUuid, escapeLike } from '@kukan/shared'
import type {
  PaginationParams,
  PaginatedResult,
  CreateGroupInput,
  UpdateGroupInput,
} from '@kukan/shared'
import { markPackageDocs } from './search/doc-marks'
import { orderTerms } from './list-order'
import { groupMemberCountSql, packageVisibilitySql, type AuthUser } from '../auth/permissions'
import { changedFields, purgedName, writeAudit, type AuditActor } from './audit'
import { matchesNameOrId } from './name-or-id'

/** Mark a group's datasets for the sync: their search documents carry its name */
async function markGroupPackages(tx: Transaction, groupId: string): Promise<void> {
  await markPackageDocs(
    tx,
    inArray(
      packageTable.id,
      tx
        .select({ id: packageGroup.packageId })
        .from(packageGroup)
        .where(eq(packageGroup.groupId, groupId))
    )
  )
}

/**
 * Mark a group's datasets and hold its row whole, for a write that changes what
 * their documents say of it. Twice: once ahead of the lock, against the edit
 * that relinks while holding its own row, and again once it is held, for a
 * link that committed in between.
 */
async function lockGroupMarkingPackages(tx: Transaction, groupId: string): Promise<void> {
  await markGroupPackages(tx, groupId)
  await tx.select({ id: group.id }).from(group).where(eq(group.id, groupId)).for('update')
  await markGroupPackages(tx, groupId)
}

const EDITABLE_KEYS = ['name', 'title', 'description', 'imageUrl', 'extras'] as const

export class GroupService {
  constructor(private db: Database) {}

  async list(
    params: PaginationParams & {
      q?: string
      /** `datasetCount` defaults to descending, the rest to ascending */
      orderBy?: 'name' | 'title' | 'datasetCount'
      sortOrder?: 'asc' | 'desc'
      /** Only these, by name */
      names?: string[]
    },
    viewer?: AuthUser
  ) {
    const { offset = 0, limit = 20, q, orderBy, sortOrder, names } = params

    const conditions = [eq(group.state, 'active')]
    if (names?.length) conditions.push(inArray(group.name, names))

    if (q) {
      conditions.push(
        or(
          ilike(group.name, `%${escapeLike(q)}%`),
          ilike(group.title, `%${escapeLike(q)}%`),
          ilike(group.description, `%${escapeLike(q)}%`)
        )!
      )
    }

    const where = and(...conditions)

    // Active packages the viewer may see — draft/deleted links must not
    // inflate the count (ADR-039), private ones only per packageVisibilitySql
    const visibility = await packageVisibilitySql(this.db, viewer)
    const datasetCount = sql`${this.db
      .select({ count: count() })
      .from(packageGroup)
      .innerJoin(
        packageTable,
        and(
          eq(packageTable.id, packageGroup.packageId),
          eq(packageTable.state, 'active'),
          visibility
        )
      )
      .where(eq(packageGroup.groupId, group.id))}`
      .mapWith(Number)
      .as('dataset_count')

    // Ordered before LIMIT: by usage for the suggest candidates (a capped
    // fetch keeps the most-used groups), by URL identifier as the default
    // and the tiebreak
    const rows = await this.db
      .select({
        ...getTableColumns(group),
        total: sql`${count()} over ()`.mapWith(Number).as('total'),
        datasetCount,
        memberCount: groupMemberCountSql(viewer).as('member_count'),
      })
      .from(group)
      .where(where)
      .orderBy(
        ...orderTerms(orderBy, sortOrder, {
          name: group.name,
          title: group.title,
          datasetCount,
        })
      )
      .limit(limit)
      .offset(offset)

    const total = rows[0]?.total ?? 0
    const items = rows.map(({ total: _, ...rest }) => rest)

    return { items, total, offset, limit } as PaginatedResult<(typeof items)[0]>
  }

  async getByNameOrId(nameOrId: string, state: 'active' | 'deleted' = 'active') {
    const base = this.db
      .select()
      .from(group)
      .where(and(matchesNameOrId(group, nameOrId), eq(group.state, state)))
    const [result] = isUuid(nameOrId)
      ? await base.orderBy(sql`CASE WHEN ${group.id} = ${nameOrId} THEN 0 ELSE 1 END`).limit(1)
      : await base.limit(1)

    if (!result) {
      throw new NotFoundError('Group', nameOrId)
    }

    return result
  }

  /** Throws when the name is taken ({@link matchesNameOrId}). */
  private async assertNameFree(db: Pick<Database, 'select'>, name: string) {
    const [taken] = await db
      .select({ id: group.id })
      .from(group)
      .where(matchesNameOrId(group, name))
      .limit(1)

    if (taken) {
      throw new ValidationError('Group name already exists', { name }, 'group-name-taken')
    }
  }

  async create(input: CreateGroupInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      await this.assertNameFree(tx, input.name)

      const [created] = await tx
        .insert(group)
        .values({
          name: input.name,
          title: input.title,
          description: input.description,
          imageUrl: input.imageUrl,
          extras: input.extras,
          state: 'active',
        })
        .returning()
      await writeAudit(tx, actor, {
        entityType: 'group',
        entityId: created.id,
        action: 'create',
        changes: {},
      })

      return created
    })
  }

  /** By ID only: the row the caller checked permission on, not a second lookup. */
  async update(id: string, input: UpdateGroupInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      // The name the documents carry now, and the datasets marked before the
      // rename — see OrganizationService.update. Here it matters most: a
      // dataset edit relinks its groups, checking its key to this row while
      // holding its own
      const [before] = await tx
        .select({
          name: group.name,
          title: group.title,
          description: group.description,
          imageUrl: group.imageUrl,
          extras: group.extras,
        })
        .from(group)
        .where(and(eq(group.id, id), eq(group.state, 'active')))
        .for('no key update')
      if (!before) throw new NotFoundError('Group', id)
      if (input.name !== before.name) {
        await this.assertNameFree(tx, input.name)
        await markGroupPackages(tx, id)
      }
      const [updated] = await tx
        .update(group)
        .set({
          name: input.name,
          title: input.title ?? null,
          description: input.description ?? null,
          imageUrl: input.imageUrl ?? null,
          extras: input.extras,
          updated: new Date(),
        })
        .where(eq(group.id, id))
        .returning()
      // Again, now the rename holds the row whole — see OrganizationService.update
      if (input.name !== before.name) await markGroupPackages(tx, id)
      const fields = changedFields(before, updated, EDITABLE_KEYS)
      if (fields.length > 0) {
        await writeAudit(tx, actor, {
          entityType: 'group',
          entityId: id,
          action: 'update',
          changes: { fields },
        })
      }
      return updated
    })
  }

  /** Soft-delete a group, by ID as in {@link update}. */
  async delete(id: string, actor: AuditActor) {
    await this.db.transaction(async (tx) => {
      await lockGroupMarkingPackages(tx, id)
      const [deleted] = await tx
        .update(group)
        .set({
          state: 'deleted',
          updated: new Date(),
        })
        .where(and(eq(group.id, id), eq(group.state, 'active')))
        .returning({ id: group.id })
      if (!deleted) throw new NotFoundError('Group', id)
      await writeAudit(tx, actor, {
        entityType: 'group',
        entityId: id,
        action: 'delete',
        changes: {},
      })
    })

    return { success: true }
  }

  /** Hard-delete a soft-deleted group and all related data (CASCADE). */
  async purge(id: string, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      // Before the links go with it: after the delete, the dataset cannot be found
      await lockGroupMarkingPackages(tx, id)
      const [purged] = await tx.delete(group).where(eq(group.id, id)).returning()

      if (!purged) throw new NotFoundError('Group', id)
      await writeAudit(tx, actor, {
        entityType: 'group',
        entityId: id,
        action: 'purge',
        changes: purgedName(purged),
      })
      return purged
    })
  }

  /** Restore a soft-deleted group back to active state. */
  async restore(id: string, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      await lockGroupMarkingPackages(tx, id)
      const [restored] = await tx
        .update(group)
        .set({ state: 'active', updated: new Date() })
        .where(and(eq(group.id, id), eq(group.state, 'deleted')))
        .returning()

      if (!restored) throw new NotFoundError('Group', id)
      await writeAudit(tx, actor, {
        entityType: 'group',
        entityId: id,
        action: 'restore',
        changes: {},
      })
      return restored
    })
  }

  // ── Member management ──

  async listMembers(groupId: string) {
    const rows = await this.db
      .select({
        id: userGroupMembership.id,
        userId: userGroupMembership.userId,
        role: userGroupMembership.role,
        created: userGroupMembership.created,
        userName: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        displayName: user.displayName,
      })
      .from(userGroupMembership)
      .innerJoin(user, eq(userGroupMembership.userId, user.id))
      .where(eq(userGroupMembership.groupId, groupId))

    return rows
  }

  async addMember(groupId: string, userId: string, role: string, actor: AuditActor) {
    return this.db.transaction(async (tx) => {
      // A deleted user would hold the role the moment a sysadmin restored them
      const [existingUser] = await tx
        .select({ id: user.id })
        .from(user)
        .where(and(eq(user.id, userId), eq(user.state, 'active')))
        .limit(1)

      if (!existingUser) {
        throw new NotFoundError('User', userId)
      }

      // Check if already a member
      const [existing] = await tx
        .select({ id: userGroupMembership.id, role: userGroupMembership.role })
        .from(userGroupMembership)
        .where(
          and(eq(userGroupMembership.userId, userId), eq(userGroupMembership.groupId, groupId))
        )
        .for('update')
        .limit(1)

      if (existing) {
        // Update role if already a member
        const [updated] = await tx
          .update(userGroupMembership)
          .set({ role })
          .where(eq(userGroupMembership.id, existing.id))
          .returning()
        if (existing.role !== role) {
          await writeAudit(tx, actor, {
            entityType: 'group',
            entityId: groupId,
            action: 'member_update',
            changes: { userId, previousRole: existing.role, role },
          })
        }
        return updated
      }

      const [created] = await tx
        .insert(userGroupMembership)
        .values({
          userId,
          groupId,
          role,
        })
        .returning()
      await writeAudit(tx, actor, {
        entityType: 'group',
        entityId: groupId,
        action: 'member_add',
        changes: { userId, role },
      })
      return created
    })
  }

  async removeMember(groupId: string, userId: string, actor: AuditActor) {
    return this.db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(userGroupMembership)
        .where(
          and(eq(userGroupMembership.userId, userId), eq(userGroupMembership.groupId, groupId))
        )
        .returning()

      if (!deleted) {
        throw new NotFoundError('Membership', `user=${userId} group=${groupId}`)
      }

      await writeAudit(tx, actor, {
        entityType: 'group',
        entityId: groupId,
        action: 'member_remove',
        changes: { userId, role: deleted.role },
      })
      return { success: true }
    })
  }
}
