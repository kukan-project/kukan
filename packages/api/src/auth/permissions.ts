/**
 * KUKAN Permission Checks
 * Helpers for authorization logic
 */

import { eq, and, or, inArray, sql, count, exists, type SQL } from 'drizzle-orm'
import { QueryBuilder, type PgColumn, type PgTable } from 'drizzle-orm/pg-core'
import type { Database } from '@kukan/db'
import {
  organization,
  group,
  packageTable,
  userOrgMembership,
  userGroupMembership,
} from '@kukan/db'
import { ForbiddenError, SysadminRequiredError } from '@kukan/shared'

export type MembershipRole = 'admin' | 'editor' | 'member'

/** What a check reads roles through: the pool, or a caller's open transaction */
type RoleReader = Pick<Database, 'select'>

export interface AuthUser {
  id: string
  sysadmin: boolean
}

const ROLE_HIERARCHY: Record<string, number> = {
  admin: 3,
  editor: 2,
  member: 1,
}

interface MembershipConfig {
  table: typeof userOrgMembership | typeof userGroupMembership
  userIdCol: typeof userOrgMembership.userId | typeof userGroupMembership.userId
  entityIdCol: typeof userOrgMembership.organizationId | typeof userGroupMembership.groupId
  roleCol: typeof userOrgMembership.role | typeof userGroupMembership.role
  entityLabel: string
}

const ORG_MEMBERSHIP: MembershipConfig = {
  table: userOrgMembership,
  userIdCol: userOrgMembership.userId,
  entityIdCol: userOrgMembership.organizationId,
  roleCol: userOrgMembership.role,
  entityLabel: 'organization',
}

const GROUP_MEMBERSHIP: MembershipConfig = {
  table: userGroupMembership,
  userIdCol: userGroupMembership.userId,
  entityIdCol: userGroupMembership.groupId,
  roleCol: userGroupMembership.role,
  entityLabel: 'group',
}

/**
 * Core membership check: true when the user has the required role (or higher)
 * in a membership table. Sysadmins always pass.
 */
async function hasMembershipRole(
  db: RoleReader,
  user: AuthUser,
  entityId: string,
  requiredRole: MembershipRole,
  config: MembershipConfig
): Promise<boolean> {
  if (user.sysadmin) return true

  const [membership] = await db
    .select({ role: config.roleCol })
    .from(config.table)
    .where(and(eq(config.userIdCol, user.id), eq(config.entityIdCol, entityId)))
    .limit(1)

  if (!membership) return false
  return (ROLE_HIERARCHY[membership.role] ?? 0) >= (ROLE_HIERARCHY[requiredRole] ?? 0)
}

/** Throwing variant of {@link hasMembershipRole}. */
async function checkMembershipRole(
  db: RoleReader,
  user: AuthUser,
  entityId: string,
  requiredRole: MembershipRole,
  config: MembershipConfig
): Promise<void> {
  if (!(await hasMembershipRole(db, user, entityId, requiredRole, config))) {
    throw new ForbiddenError(
      `Requires ${requiredRole} role or higher in this ${config.entityLabel}`,
      { role: requiredRole, entity: config.entityLabel },
      'role-required'
    )
  }
}

/**
 * Check if a user has a specific role (or higher) in an organization.
 */
export async function checkOrgRole(
  db: RoleReader,
  user: AuthUser,
  organizationId: string,
  requiredRole: MembershipRole
): Promise<void> {
  return checkMembershipRole(db, user, organizationId, requiredRole, ORG_MEMBERSHIP)
}

/**
 * Check if a user has a specific role (or higher) in a group.
 */
export async function checkGroupRole(
  db: Database,
  user: AuthUser,
  groupId: string,
  requiredRole: MembershipRole
): Promise<void> {
  return checkMembershipRole(db, user, groupId, requiredRole, GROUP_MEMBERSHIP)
}

/**
 * Refuse anyone who manages the members of no active organization or group. Looking up
 * other users, addresses included, is for adding members, which takes admin.
 */
export async function checkManagesMembers(db: RoleReader, user: AuthUser): Promise<void> {
  if (user.sysadmin) return
  const adminRoles = rolesSatisfying('admin')
  const [org] = await db
    .select({ id: organization.id })
    .from(userOrgMembership)
    .innerJoin(organization, eq(organization.id, userOrgMembership.organizationId))
    .where(
      and(
        eq(userOrgMembership.userId, user.id),
        inArray(userOrgMembership.role, adminRoles),
        eq(organization.state, 'active')
      )
    )
    .limit(1)
  if (org) return
  const [grp] = await db
    .select({ id: group.id })
    .from(userGroupMembership)
    .innerJoin(group, eq(group.id, userGroupMembership.groupId))
    .where(
      and(
        eq(userGroupMembership.userId, user.id),
        inArray(userGroupMembership.role, adminRoles),
        eq(group.state, 'active')
      )
    )
    .limit(1)
  if (grp) return
  throw new ForbiddenError('Requires admin role in an organization or a group')
}

/**
 * Role that reading a member roster requires. The count summarising that roster
 * on a list is gated on the same constant, so raising the gate moves both.
 */
export const ROSTER_ROLE: MembershipRole = 'member'

/**
 * Role that the dashboard's management listings require (my_org narrows to the
 * orgs where the viewer holds it — drafts, deleted datasets, resource counts).
 * Counts summarising those listings are gated on the same constant, so raising
 * the gate moves both.
 */
export const MANAGE_ROLE: MembershipRole = 'editor'

/** The roles that satisfy `required`, read off ROLE_HIERARCHY so a role added
 *  above admin qualifies without every caller having to name it. */
function rolesSatisfying(required: MembershipRole): string[] {
  return Object.keys(ROLE_HIERARCHY).filter(
    (role) => (ROLE_HIERARCHY[role] ?? 0) >= (ROLE_HIERARCHY[required] ?? 0)
  )
}

/**
 * Builds the subqueries below without a connection — they are composed into a
 * caller's projection, never run on their own.
 */
const qb = new QueryBuilder()

/**
 * Correlated `count(*)` subquery for a projection. Cast kept: a subquery
 * embedded in a projection carries no decoder of its own, so without it the
 * count arrives as the bigint string node-postgres reads. `mapWith(Number)`
 * is not the fix — the gated variants return SQL NULL for a viewer who may
 * not see the value, and Number(null) is 0.
 */
function correlatedCountSql(from: PgTable, where: SQL | undefined): SQL<number> {
  return sql<number>`${qb.select({ n: count() }).from(from).where(where)}::int`
}

/**
 * Per-row member count for a list query, gated the way {@link hasMembershipRole}
 * gates the roster it summarises (see {@link membershipGatedCountSql}).
 */
function memberCountSql(
  config: MembershipConfig,
  entityId: PgColumn,
  viewer: AuthUser | undefined,
  requiredRole: MembershipRole
): SQL<number | null> {
  const roster = correlatedCountSql(config.table, eq(config.entityIdCol, entityId))
  return membershipGatedCountSql(config, entityId, viewer, requiredRole, roster)
}

/**
 * Renders `value` only for viewers holding `requiredRole` (or higher) in the
 * row's entity, with sysadmins bypassing as they do everywhere else. Everyone
 * else — anonymous callers included — gets SQL NULL, so a shared cache only
 * ever holds the valueless variant.
 */
function membershipGatedCountSql(
  config: MembershipConfig,
  entityId: PgColumn,
  viewer: AuthUser | undefined,
  requiredRole: MembershipRole,
  value: SQL<number>
): SQL<number | null> {
  if (!viewer) return sql<number | null>`NULL::int`
  if (viewer.sysadmin) return value

  // CASE WHEN is the one part with no drizzle syntax. It carries no column of
  // its own, so nothing in it can lose a qualifier.
  return sql<number | null>`CASE WHEN ${exists(
    qb
      .select({})
      .from(config.table)
      .where(
        and(
          eq(config.entityIdCol, entityId),
          eq(config.userIdCol, viewer.id),
          inArray(config.roleCol, rolesSatisfying(requiredRole))
        )
      )
  )} THEN ${value} END`
}

/** {@link memberCountSql} for a row of the organization list. */
export function orgMemberCountSql(viewer?: AuthUser): SQL<number | null> {
  return memberCountSql(ORG_MEMBERSHIP, organization.id, viewer, ROSTER_ROLE)
}

/** {@link memberCountSql} for a row of the group list. */
export function groupMemberCountSql(viewer?: AuthUser): SQL<number | null> {
  return memberCountSql(GROUP_MEMBERSHIP, group.id, viewer, ROSTER_ROLE)
}

/**
 * Per-row deleted-package count for the organization list, gated the way the
 * deleted-datasets listing it summarises is (MANAGE_ROLE, via my_org): null
 * unless the viewer is an editor in that row's organization. No visibility
 * predicate on the count itself — for an editor the restricted count equals
 * the full one, their own org's private packages being visible.
 */
export function orgDeletedDatasetCountSql(viewer?: AuthUser): SQL<number | null> {
  const deleted = correlatedCountSql(
    packageTable,
    and(eq(packageTable.ownerOrg, organization.id), eq(packageTable.state, 'deleted'))
  )
  return membershipGatedCountSql(ORG_MEMBERSHIP, organization.id, viewer, MANAGE_ROLE, deleted)
}

/**
 * Boolean variant of {@link checkOrgRole} — true when the user has the required
 * role (or higher) in the organization. Sysadmins always pass.
 */
export async function hasOrgRole(
  db: RoleReader,
  viewer: AuthUser,
  organizationId: string,
  requiredRole: MembershipRole
): Promise<boolean> {
  return hasMembershipRole(db, viewer, organizationId, requiredRole, ORG_MEMBERSHIP)
}

/**
 * Draft package access (view/edit/delete/publish, ADR-039): the creator,
 * sysadmins, and — once ownerOrg is set — that organization's editors.
 */
export async function hasDraftAccess(
  db: RoleReader,
  pkg: { creatorUserId: string | null; ownerOrg: string | null },
  viewer?: AuthUser
): Promise<boolean> {
  if (!viewer) return false
  if (viewer.sysadmin) return true
  if (pkg.creatorUserId && viewer.id === pkg.creatorUserId) return true
  if (pkg.ownerOrg) return hasOrgRole(db, viewer, pkg.ownerOrg, 'editor')
  return false
}

interface PackageOwnership {
  state: string | null
  ownerOrg: string | null
  creatorUserId: string | null
}

/**
 * The package write rule, as the refusal to throw or null when allowed. Draft access
 * is creator-based (ADR-039); org role applies otherwise. 'purging' rows are
 * drafts whose purge crashed mid-flight, so the same draft rule lets the DELETE
 * be re-run to finish the cleanup.
 */
async function packageWriteDenial(
  db: RoleReader,
  user: AuthUser,
  pkg: PackageOwnership,
  role: MembershipRole
): Promise<ForbiddenError | null> {
  if (pkg.state === 'draft' || pkg.state === 'purging') {
    return (await hasDraftAccess(db, pkg, user))
      ? null
      : new ForbiddenError('No access to this draft package', undefined, 'draft-access-denied')
  }
  if (pkg.ownerOrg) {
    return (await hasOrgRole(db, user, pkg.ownerOrg, role))
      ? null
      : new ForbiddenError(
          `Requires ${role} role or higher in this organization`,
          { role, entity: 'organization' },
          'role-required'
        )
  }
  return user.sysadmin
    ? null
    : new SysadminRequiredError('Only sysadmin can modify packages without an organization')
}

/**
 * Boolean variant of {@link checkPackageWrite}, for callers that shape a
 * response rather than reject a request.
 */
export async function canWritePackage(
  db: Database,
  user: AuthUser,
  pkg: PackageOwnership,
  role: MembershipRole
): Promise<boolean> {
  return (await packageWriteDenial(db, user, pkg, role)) === null
}

/** Throwing variant of {@link canWritePackage}. */
export async function checkPackageWrite(
  db: RoleReader,
  user: AuthUser,
  pkg: PackageOwnership,
  role: MembershipRole
): Promise<void> {
  const denial = await packageWriteDenial(db, user, pkg, role)
  if (denial) throw denial
}

/**
 * {@link checkPackageWrite} shaped for PackageService's `authorize` callbacks.
 * The connection comes with the call: inside a transaction, a check through the
 * pool would hold one connection while waiting for a second, and enough writes
 * at once would wait for each other.
 */
export function makePackageAuthorize(user: AuthUser, role: MembershipRole) {
  return (pkg: PackageOwnership, db: RoleReader) => checkPackageWrite(db, user, pkg, role)
}

/**
 * The package read rule: who may see the package at all. Drafts — and
 * 'purging' rows, drafts whose purge crashed — follow draft access (ADR-039);
 * private and deleted packages need membership in the owner org.
 */
export async function canViewPackage(
  db: Database,
  pkg: PackageOwnership & { private: boolean },
  viewer?: AuthUser
): Promise<boolean> {
  if (pkg.state === 'draft' || pkg.state === 'purging') return hasDraftAccess(db, pkg, viewer)
  if (pkg.state === 'deleted' || pkg.private) return hasOrgMembership(db, pkg.ownerOrg, viewer)
  return true
}

/**
 * Check if a user is the owner (creator) of a resource, or a sysadmin.
 */
export function checkOwnerOrSysadmin(user: AuthUser, ownerId: string | null): void {
  if (user.sysadmin) return
  if (ownerId && user.id === ownerId) return
  throw new ForbiddenError(
    'Only the owner or sysadmin can perform this action',
    undefined,
    'owner-or-sysadmin-required'
  )
}

/**
 * Check if a viewer has membership in a given organization.
 * Sysadmins always pass. Returns false for anonymous viewers or missing ownerOrg.
 */
export async function hasOrgMembership(
  db: Database,
  ownerOrg: string | null,
  viewer?: AuthUser
): Promise<boolean> {
  if (viewer?.sysadmin) return true
  if (!viewer?.id || !ownerOrg) return false

  const [membership] = await db
    .select({ id: userOrgMembership.id })
    .from(userOrgMembership)
    .where(
      and(eq(userOrgMembership.userId, viewer.id), eq(userOrgMembership.organizationId, ownerOrg))
    )
    .limit(1)

  return !!membership
}

/**
 * Resolve organization IDs that the user belongs to, optionally restricted to
 * memberships with `minRole` or higher (e.g. 'editor' for draft visibility, ADR-039).
 * Returns `undefined` for unauthenticated users and sysadmins (no restriction needed).
 */
export async function resolveUserOrgIds(
  db: Database,
  user: AuthUser | undefined,
  minRole?: MembershipRole
): Promise<string[] | undefined> {
  if (!user || user.sysadmin) return undefined
  const roles = minRole
    ? Object.keys(ROLE_HIERARCHY).filter((r) => ROLE_HIERARCHY[r] >= ROLE_HIERARCHY[minRole])
    : undefined
  const memberships = await db
    .select({ organizationId: userOrgMembership.organizationId })
    .from(userOrgMembership)
    .where(
      roles
        ? and(eq(userOrgMembership.userId, user.id), inArray(userOrgMembership.role, roles))
        : eq(userOrgMembership.userId, user.id)
    )
  return memberships.map((m) => m.organizationId)
}

/**
 * Build visibility filters for SearchAdapter based on user context.
 * Mirrors the visibility logic used across packages, resources, search, and CKAN-compat routes.
 */
export function buildVisibilityFilters(
  user: AuthUser | undefined,
  userOrgIds: string[] | undefined
): { excludePrivate?: boolean; allowPrivateOrgIds?: string[] } {
  if (user?.sysadmin) return {}
  return {
    excludePrivate: true,
    ...(userOrgIds?.length && { allowPrivateOrgIds: userOrgIds }),
  }
}

/**
 * What an anonymous viewer may open: an active dataset that is not private. The
 * one definition for public listings (the sitemap, CKAN package_list) and for
 * reading the catalog as the public sees it.
 */
export function publicPackageSql(): SQL {
  return and(eq(packageTable.state, 'active'), eq(packageTable.private, false))!
}

/** {@link publicPackageSql}, of a row in hand */
export function isPublicPackage(pkg: { state: string | null; private: boolean }): boolean {
  return pkg.state === 'active' && !pkg.private
}

/**
 * The same visibility rule as a SQL predicate over `packageTable`, for the
 * direct-DB dataset counts on the group/organization routes. Renders
 * buildVisibilityFilters() so the decision itself is made in one place —
 * the detail pages count through search with those filters, and the two
 * must not drift: sysadmin counts everything (`undefined`, no restriction),
 * a signed-in user additionally their own orgs' private packages, everyone
 * else only public ones.
 */
export async function packageVisibilitySql(
  db: Database,
  user: AuthUser | undefined
): Promise<SQL | undefined> {
  const filters = buildVisibilityFilters(user, await resolveUserOrgIds(db, user))
  if (!filters.excludePrivate) return undefined
  return filters.allowPrivateOrgIds
    ? or(
        eq(packageTable.private, false),
        inArray(packageTable.ownerOrg, filters.allowPrivateOrgIds)
      )
    : eq(packageTable.private, false)
}
