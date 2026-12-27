/**
 * KUKAN Organization Service
 * Business logic for organization management
 */

import {
  eq,
  ilike,
  and,
  or,
  sql,
  count,
  inArray,
  notExists,
  getTableColumns,
  type SQL,
} from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { organization, userOrgMembership, user, packageTable } from '@kukan/db'
import { orderTerms } from './list-order'
import { SYSTEM_ACTOR, changedFields, purgedName, writeAudit, type AuditActor } from './audit'
import { matchesNameOrId } from './name-or-id'
import {
  NotFoundError,
  ValidationError,
  ConflictError,
  isUuid,
  escapeLike,
  PURGE_ORG_JOB_TYPE,
} from '@kukan/shared'
import type {
  PaginationParams,
  PaginatedResult,
  CreateOrganizationInput,
  UpdateOrganizationInput,
} from '@kukan/shared'
import { readyJobsMatching, requeueStranded, type JobQueue } from '@kukan/queue'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import {
  orgDeletedDatasetCountSql,
  orgMemberCountSql,
  packageVisibilitySql,
  type AuthUser,
} from '../auth/permissions'
import { deleteResourceLakes } from './lake/lake-catalog'
import { listPurgeTargets, purgePackageStorage, purgePackagesSearchDocs } from './package-cleanup'
import { markPackageDocs } from './search/doc-marks'
import { withResourceClaimsOrConflict } from './pipeline/pipeline-claim'
import { deleteOrphanFreeTags } from './tag-service'

/** Concurrency cap for per-package external cleanup during an org purge — keeps
 *  OpenSearch/S3 from being hammered while still finishing a large org promptly. */
const EXTERNALS_CLEANUP_CONCURRENCY = 8

/**
 * An organization's active packages, counted per row of a list query,
 * restricted to what the viewer may see (packageVisibilitySql).
 * Exported because the dashboard lists the viewer's own organizations from a
 * second route (routes/users.ts), and the two counts must not drift apart.
 * The deleted-state sibling lives in permissions.ts (orgDeletedDatasetCountSql)
 * because it is membership-gated rather than visibility-restricted.
 */
export function orgPackageCount(db: Database, visibility?: SQL) {
  return db.$count(
    packageTable,
    and(eq(packageTable.ownerOrg, organization.id), eq(packageTable.state, 'active'), visibility)
  )
}

const EDITABLE_KEYS = ['name', 'title', 'description', 'imageUrl', 'extras'] as const

export class OrganizationService {
  constructor(private db: Database) {}

  async list(
    params: PaginationParams & {
      q?: string
      state?: 'active' | 'deleted'
      /** `datasetCount` defaults to descending, the rest to ascending */
      orderBy?: 'name' | 'title' | 'datasetCount'
      sortOrder?: 'asc' | 'desc'
      /** Only these, by name */
      names?: string[]
    },
    viewer?: AuthUser
  ) {
    const { offset = 0, limit = 20, q, state = 'active', orderBy, sortOrder, names } = params

    const conditions = [eq(organization.state, state)]
    if (names?.length) conditions.push(inArray(organization.name, names))

    if (q) {
      conditions.push(
        or(
          ilike(organization.name, `%${escapeLike(q)}%`),
          ilike(organization.title, `%${escapeLike(q)}%`),
          ilike(organization.description, `%${escapeLike(q)}%`)
        )!
      )
    }

    const where = and(...conditions)

    const visibility = await packageVisibilitySql(this.db, viewer)
    const datasetCount = orgPackageCount(this.db, visibility).as('dataset_count')

    // Ordered before LIMIT: without it PostgreSQL may return rows in any order,
    // so paging could repeat or skip an organization
    const rows = await this.db
      .select({
        ...getTableColumns(organization),
        total: sql`${count()} over ()`.mapWith(Number).as('total'),
        datasetCount,
        deletedDatasetCount: orgDeletedDatasetCountSql(viewer).as('deleted_dataset_count'),
        memberCount: orgMemberCountSql(viewer).as('member_count'),
      })
      .from(organization)
      .where(where)
      .orderBy(
        ...orderTerms(orderBy, sortOrder, {
          name: organization.name,
          title: organization.title,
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
      .from(organization)
      .where(and(matchesNameOrId(organization, nameOrId), eq(organization.state, state)))
    const [result] = isUuid(nameOrId)
      ? await base
          .orderBy(sql`CASE WHEN ${organization.id} = ${nameOrId} THEN 0 ELSE 1 END`)
          .limit(1)
      : await base.limit(1)

    if (!result) {
      throw new NotFoundError('Organization', nameOrId)
    }

    return result
  }

  /**
   * Count active packages linked to an organization, restricted to what the
   * viewer may see. This backs the soft-delete / purge precondition (both
   * reject while active packages remain), so the UI can proactively disable
   * the delete action instead of relying on a failed request — for the org
   * admins and sysadmins who can delete, the visibility-restricted count
   * equals the full count.
   */
  async countActivePackages(orgId: string, viewer?: AuthUser): Promise<number> {
    return this.db.$count(
      packageTable,
      and(
        eq(packageTable.ownerOrg, orgId),
        eq(packageTable.state, 'active'),
        await packageVisibilitySql(this.db, viewer)
      )
    )
  }

  /** Throws when the name is taken ({@link matchesNameOrId}). */
  private async assertNameFree(db: Pick<Database, 'select'>, name: string) {
    const [taken] = await db
      .select({ id: organization.id })
      .from(organization)
      .where(matchesNameOrId(organization, name))
      .limit(1)

    if (taken) {
      throw new ValidationError(
        'Organization name already exists',
        { name },
        'organization-name-taken'
      )
    }
  }

  async create(input: CreateOrganizationInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      await this.assertNameFree(tx, input.name)

      const [created] = await tx
        .insert(organization)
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
        entityType: 'organization',
        entityId: created.id,
        action: 'create',
        changes: {},
      })

      return created
    })
  }

  /** By ID only: the row the caller checked permission on, not a second lookup. */
  async update(id: string, input: UpdateOrganizationInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      // The name the documents carry now, read under the row's lock: compared
      // with a read before the transaction, a rename that landed in between
      // would leave this one looking like no rename at all. No-key: a dataset
      // write checking its foreign key to the organization does not wait on it
      const [before] = await tx
        .select({
          name: organization.name,
          title: organization.title,
          description: organization.description,
          imageUrl: organization.imageUrl,
          extras: organization.extras,
        })
        .from(organization)
        .where(and(eq(organization.id, id), eq(organization.state, 'active')))
        .for('no key update')
      if (!before) throw new NotFoundError('Organization', id)
      if (input.name !== before.name) {
        await this.assertNameFree(tx, input.name)
        // Its live datasets' search documents carry the name. Marked before the
        // rename takes the row's full lock, so a dataset edit holding its own row
        // while it checks its key here is never waited on from behind that lock
        await markPackageDocs(tx, eq(packageTable.ownerOrg, id))
      }
      const [updated] = await tx
        .update(organization)
        .set({
          name: input.name,
          title: input.title ?? null,
          description: input.description ?? null,
          imageUrl: input.imageUrl ?? null,
          extras: input.extras,
          updated: new Date(),
        })
        .where(eq(organization.id, id))
        .returning()
      // Again, now the rename holds the row whole: a dataset that joined since
      // the first pass took the key share its insert needs, and the update
      // waited for it to commit. One joining from here waits for this commit
      // and reads the new name
      if (input.name !== before.name) {
        await markPackageDocs(tx, eq(packageTable.ownerOrg, id))
      }
      const fields = changedFields(before, updated, EDITABLE_KEYS)
      if (fields.length > 0) {
        await writeAudit(tx, actor, {
          entityType: 'organization',
          entityId: id,
          action: 'update',
          changes: { fields },
        })
      }
      return updated
    })
  }

  /** Throws ConflictError if packages are still linked. Accepts the db or a tx. */
  private async assertNoLinkedPackages(
    db: Pick<Database, 'select'>,
    orgId: string,
    { activeOnly, message }: { activeOnly: boolean; message: string }
  ) {
    const conditions = [eq(packageTable.ownerOrg, orgId)]
    if (activeOnly) conditions.push(eq(packageTable.state, 'active'))

    const [linkedPkg] = await db
      .select({ id: packageTable.id })
      .from(packageTable)
      .where(and(...conditions))
      .limit(1)

    if (linkedPkg) throw new ConflictError(message, undefined, 'organization-has-active-packages')
  }

  /** Soft-delete an organization, by ID as in {@link update}. Rejects if active packages are still linked. */
  async delete(id: string, actor: AuditActor) {
    await this.db.transaction(async (tx) => {
      await this.assertNoLinkedPackages(tx, id, {
        activeOnly: true,
        message: 'Organization has active packages. Delete or reassign them first.',
      })

      const [deleted] = await tx
        .update(organization)
        .set({ state: 'deleted', updated: new Date() })
        .where(and(eq(organization.id, id), eq(organization.state, 'active')))
        .returning({ id: organization.id })
      if (!deleted) throw new NotFoundError('Organization', id)
      await writeAudit(tx, actor, {
        entityType: 'organization',
        entityId: id,
        action: 'delete',
        changes: {},
      })
    })

    return { success: true }
  }

  /**
   * Validate the precondition and enqueue an async purge (see {@link purgeDeletedOrg}).
   * Nothing is deleted here, so a failed enqueue leaves the org intact for retry —
   * unlike a delete-then-enqueue, which could orphan externals behind a deleted org.
   */
  async requestPurge(id: string, deps: { queue: JobQueue; actor: AuditActor }): Promise<void> {
    await this.assertNoLinkedPackages(this.db, id, {
      activeOnly: true,
      message: 'Organization has active packages. Delete or reassign them first.',
    })
    await deps.queue.transaction(this.db, async (tx) => {
      // Who asked; what the job then erased is logged with it
      await writeAudit(tx, deps.actor, {
        entityType: 'organization',
        entityId: id,
        action: 'purge_request',
        changes: {},
      })
      await deps.queue.enqueue(PURGE_ORG_JOB_TYPE, { organizationId: id }, { tx })
    })
  }

  /**
   * Run the purge again for every organization left `purging` with no job on
   * its way: a job that gave up is put back, and one that is gone is queued
   * anew. The claim is the job's own, so once taken nothing else asks for it:
   * the purge route accepts only a `deleted` organization.
   */
  async queueStrandedPurges(queue: JobQueue): Promise<{ queued: number; revived: number }> {
    return queue.transaction(this.db, async (tx) => {
      const stranded = await tx
        .select({ organizationId: organization.id })
        .from(organization)
        .where(
          and(
            eq(organization.state, 'purging'),
            notExists(
              readyJobsMatching(
                tx,
                PURGE_ORG_JOB_TYPE,
                sql`jsonb_build_object('organizationId', ${organization.id}::text)`
              )
            )
          )
        )
        .for('update', { skipLocked: true })
      return requeueStranded(queue, tx, PURGE_ORG_JOB_TYPE, stranded, (s) => s.organizationId)
    })
  }

  /**
   * Worker entry point: permanently erase a soft-deleted organization — externals
   * (search + storage) first, then DB rows.
   *
   * Concurrency-safe via a durable claim: the org is atomically moved 'deleted' →
   * 'purging' BEFORE any external file is touched. While 'purging' it can't be
   * restored ({@link restore} only un-deletes from 'deleted') and no package can be
   * created under it (creation requires an active org), so the package set is frozen
   * and a restore-mid-purge can't resurrect an org whose files are already gone.
   *
   * Idempotent and safe to retry (a job taken again): the claim re-claims its own
   * 'purging' org, an already-purged/active org is a no-op, and the destructive DB
   * delete only runs after every package's external cleanup succeeds — a failure
   * throws first, leaving the org 'purging' for a clean retry.
   */
  async purgeDeletedOrg(
    id: string,
    deps: { search?: SearchAdapter; storage: StorageAdapter }
  ): Promise<{ purged: boolean; packageCount: number }> {
    const [claimed] = await this.db
      .update(organization)
      .set({ state: 'purging', updated: new Date() })
      .where(and(eq(organization.id, id), inArray(organization.state, ['deleted', 'purging'])))
      .returning({ id: organization.id })

    // Restored, already purged, or never deleted — nothing to do.
    if (!claimed) return { purged: false, packageCount: 0 }

    const pkgs = await this.db
      .select({ id: packageTable.id })
      .from(packageTable)
      .where(eq(packageTable.ownerOrg, id))
    const packageIds = pkgs.map((p) => p.id)

    // Read while the rows still exist (deleted below): every resource, to claim
    // it and delete its layer 2.
    const { resourceIds } = await listPurgeTargets(this.db, packageIds)

    // Claimed for the whole erasure (ADR-044). A run in flight writes its
    // preview and version files to storage before the database hears of them,
    // so one crossing the sweep below would leave the content of a purged
    // organization in the bucket with no row that names it. Taken in one
    // statement, so hundreds of resources need no acquisition order and cannot
    // deadlock; one of them held refuses the lot and the job is redelivered,
    // which the 'purging' state was already built for.
    await withResourceClaimsOrConflict(this.db, resourceIds, async () => {
      // Bounded concurrency; Promise.all (not allSettled) so a single failure throws
      // and skips the DB delete below, leaving the org 'purging' for a retry.
      // The search documents one chunk at a time under the sync's lock, taken
      // once per chunk: it serialises them anyway, and a caller per package
      // waiting on it would hold a pooled connection each
      for (let i = 0; i < packageIds.length; i += EXTERNALS_CLEANUP_CONCURRENCY) {
        const chunk = packageIds.slice(i, i + EXTERNALS_CLEANUP_CONCURRENCY)
        await purgePackagesSearchDocs(this.db, chunk, deps.search)
        await Promise.all(chunk.map((pkgId) => purgePackageStorage(pkgId, deps.storage)))
      }
      // Keyed by resource, not package (ADR-067): under the claim, before the rows go
      await deleteResourceLakes(deps.storage, resourceIds)

      await this.db.transaction(async (tx) => {
        // Those this run deleted: another run of the job may have been first
        const gone = await tx.delete(packageTable).where(eq(packageTable.ownerOrg, id)).returning({
          id: packageTable.id,
          state: packageTable.state,
          title: packageTable.title,
          name: packageTable.name,
        })
        if (gone.length > 0) await deleteOrphanFreeTags(tx)
        for (const { id: packageId, state, ...named } of gone) {
          // Logged when its own purge began, which never finished
          if (state === 'purging') continue
          await writeAudit(tx, SYSTEM_ACTOR, {
            entityType: 'package',
            entityId: packageId,
            action: 'purge',
            changes: {
              ownerOrg: id,
              ...(state === 'draft' && { draft: true }),
              ...purgedName(named),
            },
          })
        }
        const [erased] = await tx
          .delete(organization)
          .where(eq(organization.id, id))
          .returning({ title: organization.title, name: organization.name })
        if (erased) {
          await writeAudit(tx, SYSTEM_ACTOR, {
            entityType: 'organization',
            entityId: id,
            action: 'purge',
            changes: { packages: gone.length, ...purgedName(erased) },
          })
        }
      })
    })

    return { purged: true, packageCount: packageIds.length }
  }

  /**
   * Restore a soft-deleted organization back to active. Only un-deletes from
   * 'deleted': an org claimed by an in-flight purge ('purging') must NOT be
   * restorable, since its external files may already be gone.
   */
  async restore(id: string, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      const [restored] = await tx
        .update(organization)
        .set({ state: 'active', updated: new Date() })
        .where(and(eq(organization.id, id), eq(organization.state, 'deleted')))
        .returning()

      if (!restored) throw new NotFoundError('Organization', id)
      await writeAudit(tx, actor, {
        entityType: 'organization',
        entityId: id,
        action: 'restore',
        changes: {},
      })
      return restored
    })
  }

  // ── Member management ──

  async listMembers(orgId: string) {
    const rows = await this.db
      .select({
        id: userOrgMembership.id,
        userId: userOrgMembership.userId,
        role: userOrgMembership.role,
        created: userOrgMembership.created,
        userName: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        displayName: user.displayName,
      })
      .from(userOrgMembership)
      .innerJoin(user, eq(userOrgMembership.userId, user.id))
      .where(eq(userOrgMembership.organizationId, orgId))

    return rows
  }

  async addMember(orgId: string, userId: string, role: string, actor: AuditActor) {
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
        .select({ id: userOrgMembership.id, role: userOrgMembership.role })
        .from(userOrgMembership)
        .where(
          and(eq(userOrgMembership.userId, userId), eq(userOrgMembership.organizationId, orgId))
        )
        .for('update')
        .limit(1)

      if (existing) {
        // Update role if already a member
        const [updated] = await tx
          .update(userOrgMembership)
          .set({ role })
          .where(eq(userOrgMembership.id, existing.id))
          .returning()
        if (existing.role !== role) {
          await writeAudit(tx, actor, {
            entityType: 'organization',
            entityId: orgId,
            action: 'member_update',
            changes: { userId, previousRole: existing.role, role },
          })
        }
        return updated
      }

      const [created] = await tx
        .insert(userOrgMembership)
        .values({
          userId,
          organizationId: orgId,
          role,
        })
        .returning()
      await writeAudit(tx, actor, {
        entityType: 'organization',
        entityId: orgId,
        action: 'member_add',
        changes: { userId, role },
      })
      return created
    })
  }

  async removeMember(orgId: string, userId: string, actor: AuditActor) {
    return this.db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(userOrgMembership)
        .where(
          and(eq(userOrgMembership.userId, userId), eq(userOrgMembership.organizationId, orgId))
        )
        .returning()

      if (!deleted) {
        throw new NotFoundError('Membership', `user=${userId} org=${orgId}`)
      }

      await writeAudit(tx, actor, {
        entityType: 'organization',
        entityId: orgId,
        action: 'member_remove',
        changes: { userId, role: deleted.role },
      })
      return { success: true }
    })
  }
}
