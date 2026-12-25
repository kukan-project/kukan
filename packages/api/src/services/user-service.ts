/**
 * KUKAN User Service
 * Business logic for user lifecycle management (update, delete, restore, purge)
 */

import { and, asc, desc, eq, exists, gt, ilike, ne, not, or, sql, type SQL } from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import {
  user,
  account,
  session,
  apiToken,
  packageTable,
  activity,
  auditLog,
  resourceVersion,
  organization,
  group,
  userOrgMembership,
  userGroupMembership,
  ssoLinkReservation,
} from '@kukan/db'
import {
  PasswordTooWeakError,
  NotFoundError,
  ConflictError,
  ValidationError,
  checkPasswordGuessability,
  escapeLike,
  type PaginationParams,
  type UserRole,
} from '@kukan/shared'
import { writeAudit, type AuditActor } from './audit'

export type UserUpdates = Partial<
  Pick<typeof user.$inferInsert, 'name' | 'email' | 'displayName' | 'role'>
>

/** Whether another user than `exceptUserId` has `name` */
export function userNameTaken(db: Database | Transaction, name: string, exceptUserId?: string) {
  return userHolds(db, eq(user.name, name), exceptUserId)
}

/**
 * Refuse a name or an email (as `userEmailSchema` gives it) another user has,
 * whether creating a user or changing one. The unique indexes refuse them
 * anyway, but as a failed insert the screen can say nothing about; two requests
 * racing for one still meet the index.
 */
export async function refuseTaken(
  db: Database | Transaction,
  { name, email }: Pick<UserUpdates, 'name' | 'email'>,
  exceptUserId?: string
): Promise<void> {
  if (name && (await userNameTaken(db, name, exceptUserId))) {
    throw new ConflictError('Username already taken')
  }
  if (email && (await userHolds(db, eq(user.email, email), exceptUserId))) {
    throw new ConflictError('Email already taken', undefined, 'user-email-taken')
  }
}

async function userHolds(
  db: Database | Transaction,
  condition: SQL,
  exceptUserId?: string
): Promise<boolean> {
  const [taken] = await db
    .select({ id: user.id })
    .from(user)
    .where(and(condition, exceptUserId ? ne(user.id, exceptUserId) : undefined))
    .limit(1)
  return Boolean(taken)
}

/** Whether the user has an account with this provider */
function signsInWith(db: Database, providerId: string) {
  return exists(
    db
      .select({})
      .from(account)
      .where(and(eq(account.userId, user.id), eq(account.providerId, providerId)))
  )
}

/** A membership row's organization is active; for $count over the user's memberships */
function inActiveOrg(db: Database) {
  return and(
    eq(userOrgMembership.userId, user.id),
    exists(
      db
        .select({})
        .from(organization)
        .where(
          and(
            eq(organization.id, userOrgMembership.organizationId),
            eq(organization.state, 'active')
          )
        )
    )
  )
}

function inActiveGroup(db: Database) {
  return and(
    eq(userGroupMembership.userId, user.id),
    exists(
      db
        .select({})
        .from(group)
        .where(and(eq(group.id, userGroupMembership.groupId), eq(group.state, 'active')))
    )
  )
}

/** A member of the active organization of this name */
function inOrganization(db: Database, name: string) {
  return exists(
    db
      .select({})
      .from(userOrgMembership)
      .innerJoin(organization, eq(organization.id, userOrgMembership.organizationId))
      .where(
        and(
          eq(userOrgMembership.userId, user.id),
          eq(organization.name, name),
          eq(organization.state, 'active')
        )
      )
  )
}

/**
 * End everything that lets the user act without signing in again. Sessions
 * first: that delete waits for a token being issued from one of them
 * (ApiTokenService.create), which the second delete then finds.
 */
export async function revokeAccess(tx: Database | Transaction, userId: string) {
  await tx.delete(session).where(eq(session.userId, userId))
  await tx.delete(apiToken).where(eq(apiToken.userId, userId))
}

/** The admin user list's filters; each narrows the list and the counts alike */
export interface UserListFilters {
  /** Part of the name or email */
  q?: string
  /** Deleted users are left out unless asked for */
  includeDeleted?: boolean
  role?: UserRole
  /** A member of this organization, by name */
  organization?: string
  /** Can (true) or cannot (false) sign in with a password now */
  password?: boolean
  /** Linked (true) or not (false) to the site's IdP, on or off, whatever the account's state */
  ssoLinked?: boolean
}

/** How the site lets people sign in now (ADR-076), which the sign-in filters follow */
export interface SignInRules {
  /** The site's IdP, on or off: its links outlive turning it off */
  ssoProviderId: string | null
  /** Password sign-in for sysadmins only (ADR-076 §8) */
  passwordSysadminOnly: boolean
}

export class UserService {
  constructor(private db: Database) {}

  /**
   * The admin user list. Each user says which credentials they hold (a
   * password, a link to the site's IdP); the sign-in filter asks which of
   * those the site lets them use now. A link to an IdP the site no longer has
   * is no link.
   */
  async list(
    params: PaginationParams &
      UserListFilters & {
        /** `created` defaults to newest first, `name` to A to Z */
        orderBy?: 'created' | 'name'
        sortOrder?: 'asc' | 'desc'
      },
    rules: SignInRules
  ) {
    const { ssoProviderId } = rules
    const { offset = 0, limit = 20 } = params
    const dir = params.sortOrder ?? (params.orderBy === 'name' ? 'asc' : 'desc')
    const by = dir === 'asc' ? asc : desc
    // The id settles ties on the time, so pages neither repeat nor skip a user
    const order = params.orderBy === 'name' ? [by(user.name)] : [by(user.createdAt), by(user.id)]

    const rows = await this.db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        state: user.state,
        createdAt: user.createdAt,
        emailVerified: user.emailVerified,
        hasPassword: signsInWith(this.db, 'credential'),
        ssoLinked: ssoProviderId ? signsInWith(this.db, ssoProviderId) : sql<boolean>`false`,
        organizationCount: this.db.$count(userOrgMembership, inActiveOrg(this.db)),
        groupCount: this.db.$count(userGroupMembership, inActiveGroup(this.db)),
        ssoReservedEmail: ssoLinkReservation.email,
        ssoReservationExpires: ssoLinkReservation.expires,
        total: sql<number>`COUNT(*) OVER()::int`.as('total'),
      })
      .from(user)
      .leftJoin(
        ssoLinkReservation,
        // As the sign-in reads it: an expired one is no reservation
        and(eq(ssoLinkReservation.userId, user.id), gt(ssoLinkReservation.expires, sql`now()`))
      )
      .where(this.filtered(params, rules))
      .orderBy(...order)
      .limit(limit)
      .offset(offset)

    return {
      items: rows.map(({ total: _, ...rest }) => rest),
      total: rows[0]?.total ?? 0,
      offset,
      limit,
    }
  }

  /**
   * How many users each role's view of the list would show under the same
   * filters, and how many are deleted (counted whether the filters include
   * them or not).
   */
  async counts(filters: Omit<UserListFilters, 'role'>, rules: SignInRules) {
    // One pass, not a query each: the web pool is small
    const shown = filters.includeDeleted ? undefined : eq(user.state, 'active')
    const countOf = (...conditions: (SQL | undefined)[]) =>
      sql<number>`(COUNT(*) FILTER (WHERE ${and(...conditions) ?? sql`true`}))::int`
    const [counts] = await this.db
      .select({
        all: countOf(shown),
        sysadmin: countOf(shown, eq(user.role, 'sysadmin')),
        user: countOf(shown, eq(user.role, 'user')),
        deleted: countOf(eq(user.state, 'deleted')),
      })
      .from(user)
      .where(this.filtered({ ...filters, includeDeleted: true }, rules))
    return counts
  }

  /** The active organizations and groups a user is in, with the role in each */
  async memberships(userId: string) {
    const [[found], organizations, groups] = await Promise.all([
      this.db.select({ id: user.id }).from(user).where(eq(user.id, userId)).limit(1),
      this.db
        .select({
          id: organization.id,
          name: organization.name,
          title: organization.title,
          role: userOrgMembership.role,
        })
        .from(userOrgMembership)
        .innerJoin(
          organization,
          and(
            eq(userOrgMembership.organizationId, organization.id),
            eq(organization.state, 'active')
          )
        )
        .where(eq(userOrgMembership.userId, userId))
        .orderBy(asc(organization.name)),
      this.db
        .select({
          id: group.id,
          name: group.name,
          title: group.title,
          role: userGroupMembership.role,
        })
        .from(userGroupMembership)
        .innerJoin(group, and(eq(userGroupMembership.groupId, group.id), eq(group.state, 'active')))
        .where(eq(userGroupMembership.userId, userId))
        .orderBy(asc(group.name)),
    ])
    if (!found) throw new NotFoundError('User', userId)
    return { organizations, groups }
  }

  private filtered(filters: UserListFilters, rules: SignInRules): SQL | undefined {
    const conditions: (SQL | undefined)[] = []
    if (filters.q) {
      const pattern = `%${escapeLike(filters.q)}%`
      conditions.push(or(ilike(user.name, pattern), ilike(user.email, pattern)))
    }
    if (!filters.includeDeleted) conditions.push(eq(user.state, 'active'))
    if (filters.role) conditions.push(eq(user.role, filters.role))
    if (filters.organization) conditions.push(inOrganization(this.db, filters.organization))
    // A password the site still takes from an active account. `and` of
    // several wraps in parentheses, which `not` needs.
    if (filters.password !== undefined) {
      const can = and(
        eq(user.state, 'active'),
        signsInWith(this.db, 'credential'),
        rules.passwordSysadminOnly ? eq(user.role, 'sysadmin') : undefined
      ) as SQL
      conditions.push(filters.password ? can : not(can))
    }
    // The same link the list shows. A first SSO sign-in may still link one by
    // email or a reservation, so "not linked" is not "cannot sign in".
    if (filters.ssoLinked !== undefined) {
      const linked = rules.ssoProviderId ? signsInWith(this.db, rules.ssoProviderId) : sql`false`
      conditions.push(filters.ssoLinked ? linked : not(linked))
    }
    return and(...conditions)
  }

  /**
   * Record a user the admin API created, once Better Auth's own transaction
   * has: it does not know which sysadmin asked.
   */
  async recordCreated(created: { id: string; role?: string | null }, actor: AuditActor) {
    await writeAudit(this.db, actor, {
      entityType: 'user',
      action: 'create',
      changes: { userId: created.id, role: created.role ?? 'user' },
    })
  }

  /** Update name, email, displayName or role; a role or email change is audited */
  async update(userId: string, updates: UserUpdates, actor: AuditActor) {
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({ role: user.role, email: user.email })
        .from(user)
        .where(eq(user.id, userId))
        // Not FOR UPDATE: the audit row's key share on the actor's own row would
        // deadlock two sysadmins changing each other's roles at once
        .for('no key update')
        .limit(1)
      if (!before) throw new NotFoundError('User')
      await refuseTaken(tx, updates, userId)

      const emailChanged = updates.email !== undefined && updates.email !== before.email
      const [updated] = await tx
        .update(user)
        // `emailVerified` stays as it was: a new address says nothing of who
        // holds the account (ADR-076 §4)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(user.id, userId))
        .returning({
          id: user.id,
          name: user.name,
          email: user.email,
          displayName: user.displayName,
          role: user.role,
          state: user.state,
        })

      if (updates.role !== undefined && updates.role !== before.role) {
        await writeAudit(tx, actor, {
          entityType: 'user',
          action: 'update',
          changes: { userId, previousRole: before.role, role: updated.role },
        })
      }
      if (emailChanged) {
        await writeAudit(tx, actor, {
          entityType: 'user',
          action: 'update',
          changes: { userId, previousEmail: before.email, email: updated.email },
        })
      }
      return updated
    })
  }

  /**
   * Set another user's password, as a sysadmin does for one who forgot theirs.
   * Held to the same strength policy as sign-up, judged against the target's
   * own name and address. Every session and API token the user has is ended,
   * so whoever held the old password keeps nothing it let them make. The audit
   * row says who did it, never what the password is.
   */
  async setPassword(
    userId: string,
    password: string,
    hashPassword: (password: string) => Promise<string>,
    actor: AuditActor
  ) {
    if (userId === actor.id) {
      // Changing one's own needs the current password, through /change-password:
      // a stolen session must not be enough to take the account for good
      throw new ValidationError('Change your own password from your profile')
    }

    const [target] = await this.db
      .select({ email: user.email, name: user.name, displayName: user.displayName })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1)
    if (!target) throw new NotFoundError('User', userId)

    const strength = await checkPasswordGuessability(password, target)
    if (strength && !strength.acceptable) {
      throw new PasswordTooWeakError()
    }
    const hash = await hashPassword(password)

    await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(account)
        .set({ password: hash, updatedAt: new Date() })
        .where(and(eq(account.userId, userId), eq(account.providerId, 'credential')))
        .returning({ id: account.id })
      if (!updated) throw new ValidationError('This user does not sign in with a password')

      await revokeAccess(tx, userId)
      await writeAudit(tx, actor, {
        entityType: 'user',
        action: 'set-password',
        changes: { userId },
      })
    })
  }

  /** Soft-delete a user: set state='deleted' and revoke sessions/tokens */
  async delete(userId: string, actor: AuditActor) {
    // One transaction, so a user is never left deleted with sessions that still sign in
    await this.db.transaction(async (tx) => {
      const [deleted] = await tx
        .update(user)
        .set({ state: 'deleted', updatedAt: new Date() })
        .where(eq(user.id, userId))
        .returning({ id: user.id })

      if (!deleted) throw new NotFoundError('User', userId)

      await revokeAccess(tx, userId)
      await writeAudit(tx, actor, { entityType: 'user', action: 'delete', changes: { userId } })
    })
  }

  /** Restore a soft-deleted user back to active state */
  async restore(userId: string, actor: AuditActor) {
    await this.db.transaction(async (tx) => {
      const [target] = await tx
        .select({ id: user.id, state: user.state })
        .from(user)
        .where(eq(user.id, userId))
        .for('no key update')
        .limit(1)

      if (!target) throw new NotFoundError('User', userId)
      if (target.state !== 'deleted') {
        throw new ValidationError(
          'Only soft-deleted users can be restored',
          undefined,
          'user-not-deleted'
        )
      }

      await tx
        .update(user)
        .set({ state: 'active', updatedAt: new Date() })
        .where(eq(user.id, userId))
      await writeAudit(tx, actor, { entityType: 'user', action: 'restore', changes: { userId } })
    })
  }

  /**
   * Permanently delete a soft-deleted user.
   * Rejects if packages are linked. Nullifies the other references that don't
   * cascade: activity, audit log, and who created or purged a version.
   * Records a purge entry in the audit log.
   */
  async purge(userId: string, actor: AuditActor) {
    await this.db.transaction(async (tx) => {
      // All checks inside transaction to prevent TOCTOU races
      const [target] = await tx
        .select({ id: user.id, email: user.email, name: user.name, state: user.state })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)

      if (!target) throw new NotFoundError('User', userId)
      if (target.state !== 'deleted') {
        throw new ValidationError(
          'Only soft-deleted users can be purged',
          undefined,
          'user-not-deleted'
        )
      }

      const [linkedPkg] = await tx
        .select({ id: packageTable.id })
        .from(packageTable)
        .where(eq(packageTable.creatorUserId, userId))
        .limit(1)

      if (linkedPkg) {
        throw new ConflictError(
          'User has linked packages. Purge or reassign them first.',
          undefined,
          'user-has-linked-packages'
        )
      }

      // Nullify FK references that don't cascade. Versions first: a version
      // purge finishing concurrently then either commits its audit row before
      // audit_log is nulled below, or waits on the version row and records no actor
      await tx
        .update(resourceVersion)
        .set({ purgedBy: null, updated: sql`NOW()` })
        .where(eq(resourceVersion.purgedBy, userId))
      await tx
        .update(resourceVersion)
        .set({ createdBy: null, updated: sql`NOW()` })
        .where(eq(resourceVersion.createdBy, userId))
      // And the reviewer a type review names, which is no foreign key to null
      await tx.execute(sql`
        UPDATE resource_version SET type_review = type_review - 'reviewedBy', updated = NOW()
        WHERE type_review->>'reviewedBy' = ${userId}
      `)
      await tx.update(activity).set({ userId: null }).where(eq(activity.userId, userId))
      await tx.update(auditLog).set({ userId: null }).where(eq(auditLog.userId, userId))

      await writeAudit(tx, actor, {
        entityType: 'user',
        action: 'purge',
        changes: { purgedUserId: userId, purgedEmail: target.email, purgedName: target.name },
      })

      // Delete user (CASCADE handles session, account, apiToken, memberships)
      await tx.delete(user).where(eq(user.id, userId))
    })
  }
}
