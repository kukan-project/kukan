/**
 * KUKAN Package Service
 * Business logic for package (dataset) management
 */

import { randomBytes } from 'node:crypto'
import {
  eq,
  and,
  or,
  sql,
  count,
  countDistinct,
  getTableColumns,
  inArray,
  asc,
  desc,
  ilike,
  isNull,
  ne,
} from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import {
  packageTable,
  tag,
  packageTag,
  organization,
  resource,
  resourcePipeline,
  group,
  packageGroup,
} from '@kukan/db'
import {
  NotFoundError,
  ValidationError,
  ConflictError,
  ServiceUnavailableError,
  isUuid,
  escapeLike,
  draftPublishBlockers,
  type DraftPublishBlocker,
} from '@kukan/shared'
import type {
  PaginationParams,
  PaginatedResult,
  FacetCounts,
  PackageState,
  PackageDbState,
} from '@kukan/shared'
import type {
  SearchFacets,
  MatchedResource,
  MatchedResourcesCount,
  SearchAdapter,
} from '@kukan/search-adapter'
import { isSearchWriteUnavailable } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import type {
  CreatePackageInput,
  CreateDraftPackageInput,
  UpdatePackageInput,
  RestorePackageInput,
} from '@kukan/shared'
import {
  canViewPackage,
  packageVisibilitySql,
  publicPackageSql,
  type AuthUser,
} from '../auth/permissions'
import { changedFields, purgedName, writeAudit, type AuditActor } from './audit'
import { queueVisibilityEvent, type VisibilityChange, type WebhookDeps } from './webhook-service'
import { deleteOrphanFreeTags } from './tag-service'
import { scanBlocksOfServed } from './malware-scan-service'
import {
  latestLiveVersionAgg,
  markPackageResourceDocs,
  publicResourceColumns,
  ResourceService,
} from './resource-service'
import { assertFoundById, matchesNameOrId } from './name-or-id'
import { markPackageDocs } from './search/doc-marks'
import type { JobQueue } from '@kukan/queue'
import { queueResourceLakesDeletion } from './lake/lake-catalog'
import { markPackageResourceEmbeddings } from './search/resource-embedding'
import {
  listPurgeTargets,
  purgePackageExternals,
  purgePackageStorage,
  purgePackagesSearchDocs,
} from './package-cleanup'
import { withResourceClaimsOrConflict } from './pipeline/pipeline-claim'

/** Random placeholder name for a draft (ADR-039) — replaced before publish */
export function generateDraftPackageName(): string {
  return `untitled-${randomBytes(4).toString('hex')}`
}

const PUBLISH_BLOCKER_MESSAGES: Record<DraftPublishBlocker, string> = {
  name: 'Package name must be set before publishing',
  org: 'Package organization must be set before publishing',
  license: 'Package license must be set before publishing',
}

/** Scalar package columns settable via PUT (subset of {@link UpdatePackageInput}) */
const UPDATABLE_SCALAR_KEYS = [
  'name',
  'title',
  'notes',
  'url',
  'version',
  'licenseId',
  'author',
  'authorEmail',
  'maintainer',
  'maintainerEmail',
  'ownerOrg',
  'private',
  'type',
  'extras',
] as const

/** What the audit log says of a dataset beside its id: whose it is, and who may see it */
function ownership({ ownerOrg, private: isPrivate }: Pick<PackageRow, 'ownerOrg' | 'private'>) {
  return { ownerOrg, private: isPrivate }
}

/** Whether two lists, each without duplicates, hold the same ids */
function sameIds(a: string[], b: string[]): boolean {
  const ids = new Set(a)
  return ids.size === b.length && b.every((id) => ids.has(id))
}

/** Pick the given keys from an object, skipping undefined values. */
function pickDefined<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key]
  }
  return out
}

// Whether the search index has caught up is this deployment's business, not a
// reader's — and a column added to the table is public the moment it is added
const {
  docSyncDueAt: _docSyncDueAt,
  // Said by the trash listing alone
  deletedAt: _deletedAt,
  ...packageColumns
} = getTableColumns(packageTable)

/** Rows grouped by the package they belong to, each group in the rows' order */
function byPackage<T extends { packageId: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const row of rows) {
    const list = out.get(row.packageId)
    if (list) list.push(row)
    else out.set(row.packageId, [row])
  }
  return out
}

type PackageRow = Omit<typeof packageTable.$inferSelect, 'docSyncDueAt' | 'deletedAt'>
/** `db` is what to query through: the transaction, where the caller runs inside one */
export type PackageAuthorize = (pkg: PackageRow, db: Pick<Database, 'select'>) => Promise<void>

export interface PackageFilterParams {
  /** Package IDs from SearchAdapter */
  searchMatchIds?: string[]
  /** Total count from SearchAdapter (used instead of DB COUNT) */
  searchTotal?: number
  /** Matched resources from SearchAdapter, keyed by package ID */
  searchMatchedResources?: Record<string, MatchedResource[]>
  searchMatchedResourcesCount?: Record<string, MatchedResourcesCount>
  /** Highlighted fields from SearchAdapter, keyed by package ID */
  searchHighlights?: Record<string, { highlightedTitle?: string; highlightedNotes?: string }>
  /** Package IDs that matched via vector search only (ADR-034) */
  searchSemanticIds?: string[]
  /** The words of q each package lacks, where the search required fewer than all */
  searchMissingWords?: Record<string, string[]>
  /** Package state filter, single or multiple (default: 'active') */
  state?: PackageDbState | PackageDbState[]
  /**
   * Draft visibility restriction (ADR-039): only drafts created by the user or
   * owned by one of the given editor-role orgs. Omit for sysadmins.
   */
  draftAccess?: { userId: string; editorOrgIds: string[] }
  // Direct-DB filters below serve the draft listing (ADR-039); the active
  // list filters via SearchAdapter instead (ADR-013) and leaves them unset.
  /** ILIKE match on name/title/notes */
  q?: string
  /** Exact name match */
  name?: string
  /** Organization names (OR) */
  organizations?: string[]
  /** Group names (AND, as the search adapters read them) */
  groups?: string[]
  isPrivate?: boolean
  sortBy?: 'updated' | 'created' | 'name'
  sortOrder?: 'asc' | 'desc'
}

/**
 * Mark a live package and its resources again, for a publish or restore sent
 * again: its caller's sync is the retry, and the sync writes only what is marked.
 */
async function markForSyncRetry(tx: Transaction, packageId: string): Promise<void> {
  await markPackageDocs(tx, eq(packageTable.id, packageId))
  await markPackageResourceDocs(tx, packageId)
}

export class PackageService {
  /**
   * @param webhook what tells the outside a dataset was published or withdrawn
   *   (ADR-089). Needed to create, edit, delete, restore or publish one: those
   *   throw without it, rather than leave the outside untold.
   */
  constructor(
    private db: Database,
    private webhook?: WebhookDeps
  ) {}

  private webhookDeps(): WebhookDeps {
    if (!this.webhook) throw new Error('This PackageService was made without its webhook deps')
    return this.webhook
  }

  /** A transaction that can queue an event, and wakes the worker after it */
  private async transaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.webhookDeps().queue.transaction(this.db, fn)
  }

  private tellVisibility(tx: Transaction, change: VisibilityChange): Promise<void> {
    return queueVisibilityEvent(tx, this.webhookDeps(), change)
  }

  /**
   * WHERE condition for one or more package states. 'purging' is a draft's purge
   * to finish: an expired dataset's is the worker's alone (ADR-082), and draft
   * access would show it to a creator who has left the organization.
   */
  private stateCondition(state: PackageDbState | PackageDbState[]): SQL {
    const states = Array.isArray(state) ? state : [state]
    if (states.includes('purging')) {
      return and(
        inArray(packageTable.state, states),
        or(ne(packageTable.state, 'purging'), isNull(packageTable.deletedAt))
      )!
    }
    return states.length === 1
      ? eq(packageTable.state, states[0])
      : inArray(packageTable.state, states)
  }

  /** Build WHERE conditions for package list query */
  private buildConditions(params: PackageFilterParams, states: PackageDbState[]): SQL[] {
    const conditions: SQL[] = [this.stateCondition(states)]

    // When search results are provided, filter by matched IDs
    if (params.searchMatchIds && params.searchMatchIds.length > 0) {
      conditions.push(inArray(packageTable.id, params.searchMatchIds))
    }

    if (states.includes('draft') && params.draftAccess) {
      const { userId, editorOrgIds } = params.draftAccess
      conditions.push(
        editorOrgIds.length > 0
          ? or(
              eq(packageTable.creatorUserId, userId),
              inArray(packageTable.ownerOrg, editorOrgIds)
            )!
          : eq(packageTable.creatorUserId, userId)
      )
    }

    if (params.q) {
      const pattern = `%${escapeLike(params.q)}%`
      conditions.push(
        or(
          ilike(packageTable.name, pattern),
          ilike(packageTable.title, pattern),
          ilike(packageTable.notes, pattern)
        )!
      )
    }
    if (params.name) {
      conditions.push(eq(packageTable.name, params.name))
    }
    if (params.organizations && params.organizations.length > 0) {
      // organization is left-joined in list(); org-less packages never match
      conditions.push(inArray(organization.name, params.organizations))
    }
    // One subquery however many names are asked for: a join each takes seconds to plan
    const groupNames = [...new Set(params.groups)]
    if (groupNames.length > 0) {
      conditions.push(
        inArray(
          packageTable.id,
          this.db
            .select({ id: packageGroup.packageId })
            .from(packageGroup)
            .innerJoin(group, and(eq(group.id, packageGroup.groupId), eq(group.state, 'active')))
            .where(inArray(group.name, groupNames))
            .groupBy(packageGroup.packageId)
            .having(eq(countDistinct(group.name), groupNames.length))
        )
      )
    }
    if (params.isPrivate !== undefined) {
      conditions.push(eq(packageTable.private, params.isPrivate))
    }

    return conditions
  }

  /** `viewer` is required: the index that chose `searchMatchIds` can lag a
   *  write, so the database has the last word on visibility. Drafts go by
   *  `draftAccess` instead (ADR-039). */
  async list(params: PaginationParams & PackageFilterParams & { viewer: AuthUser | undefined }) {
    const { offset = 0, limit = 20 } = params

    // When search was used but returned no matches, return empty result immediately
    if (params.searchMatchIds !== undefined && params.searchMatchIds.length === 0) {
      return {
        items: [],
        total: params.searchTotal ?? 0,
        offset,
        limit,
      } as PaginatedResult<never>
    }

    const hasSearchResults = params.searchMatchIds && params.searchMatchIds.length > 0

    const states = Array.isArray(params.state) ? params.state : [params.state ?? 'active']
    const isDraftListing =
      states.length > 0 && states.every((s) => s === 'draft' || s === 'purging')
    // The draft rule stands in for visibility only where it is given; closed otherwise
    if (isDraftListing && !params.draftAccess && !params.viewer?.sysadmin) {
      throw new Error('A draft listing needs draftAccess unless the viewer is a sysadmin')
    }
    const visibility = isDraftListing
      ? undefined
      : await packageVisibilitySql(this.db, params.viewer)
    const where = and(...this.buildConditions(params, states), visibility)

    const selectFields = {
      ...packageColumns,
      ...(states.includes('deleted') && { deletedAt: packageTable.deletedAt }),
      total: sql`${count()} over ()`.mapWith(Number).as('total'),
      formats: sql<string>`${this.db
        .select({
          agg: sql`COALESCE(string_agg(DISTINCT UPPER(${resource.format}), ',' ORDER BY UPPER(${resource.format})), '')`,
        })
        .from(resource)
        .where(and(eq(resource.packageId, packageTable.id), eq(resource.state, 'active')))}`.as(
        'formats'
      ),
      resourceCount: this.db
        .$count(
          resource,
          and(eq(resource.packageId, packageTable.id), eq(resource.state, 'active'))
        )
        .as('resource_count'),
      tags: sql<string>`${this.db
        .select({ agg: sql`COALESCE(string_agg(${tag.name}, ',' ORDER BY ${tag.name}), '')` })
        .from(packageTag)
        .innerJoin(tag, eq(tag.id, packageTag.tagId))
        .where(eq(packageTag.packageId, packageTable.id))}`.as('tags_agg'),
      groups: sql<string>`${this.db
        .select({
          agg: sql`COALESCE(string_agg(${group.name} || ':' || COALESCE(${group.title}, ${group.name}), ',' ORDER BY ${group.title}), '')`,
        })
        .from(packageGroup)
        .innerJoin(group, and(eq(group.id, packageGroup.groupId), eq(group.state, 'active')))
        .where(eq(packageGroup.packageId, packageTable.id))}`.as('groups_agg'),
      orgName: organization.name,
      orgTitle: organization.title,
    }

    const baseQuery = this.db
      .select(selectFields)
      .from(packageTable)
      .leftJoin(organization, eq(packageTable.ownerOrg, organization.id))
      .where(where)

    // SearchAdapter results: IDs are already paginated and scored
    // DB-only results: apply pagination and ordering (defaults mirror the adapter)
    const sortCol = {
      updated: packageTable.updated,
      created: packageTable.created,
      name: packageTable.name,
    }[params.sortBy ?? 'updated']
    const dir = params.sortOrder === 'asc' ? asc : desc
    // Ends on the id, as the search adapters do (SearchQuery.sortBy)
    // The matched resources are known before the packages are, so both read at once
    const [rows, tableIds] = await Promise.all([
      hasSearchResults
        ? baseQuery
        : baseQuery.orderBy(dir(sortCol), dir(packageTable.id)).limit(limit).offset(offset),
      this.tableResourceIds(
        Object.values(params.searchMatchedResources ?? {}).flatMap((mrs) => mrs.map((mr) => mr.id))
      ),
    ])

    if (hasSearchResults) {
      // Preserve SearchAdapter score order
      const rowById = new Map(rows.map((r) => [r.id, r]))
      const semanticIds = new Set(params.searchSemanticIds)
      const items = params
        .searchMatchIds!.map((id) => rowById.get(id))
        .filter((r): r is NonNullable<typeof r> => r != null)
        .map(({ total: _, ...row }) => ({
          ...row,
          ...(params.searchMatchedResources?.[row.id] && {
            matchedResources: params.searchMatchedResources[row.id].map((mr) =>
              tableIds.has(mr.id) ? { ...mr, hasTable: true } : mr
            ),
            matchedResourcesCount: params.searchMatchedResourcesCount?.[row.id],
          }),
          ...(params.searchHighlights?.[row.id] && params.searchHighlights[row.id]),
          ...(semanticIds.has(row.id) && { matchSource: 'semantic' as const }),
          ...(params.searchMissingWords?.[row.id] && {
            missingWords: params.searchMissingWords[row.id],
          }),
        }))

      return {
        items,
        total: params.searchTotal ?? items.length,
        offset,
        limit,
      } as PaginatedResult<(typeof items)[0]>
    }

    const total = rows[0]?.total ?? 0
    const items = rows.map(({ total: _, ...rest }) => rest)

    return { items, total, offset, limit } as PaginatedResult<(typeof items)[0]>
  }

  /**
   * The titles of the organizations and groups a search counted, by name — what
   * CKAN's facets show as `display_name`. Only the named ones: the counts came
   * from the search under the caller's visibility, so nothing else is read.
   */
  async facetTitles(facets: Pick<SearchFacets, 'organizations' | 'groups'>) {
    const titles = async (table: typeof organization | typeof group, names: string[]) =>
      new Map(
        names.length === 0
          ? []
          : (
              await this.db
                .select({ name: table.name, title: table.title })
                .from(table)
                .where(and(inArray(table.name, names), eq(table.state, 'active')))
            ).map((r) => [r.name, r.title] as const)
      )
    const [organizations, groups] = await Promise.all([
      titles(
        organization,
        facets.organizations.map((b) => b.name)
      ),
      titles(
        group,
        facets.groups.map((b) => b.name)
      ),
    ])
    return { organizations, groups }
  }

  /**
   * Enrich SearchAdapter facets with all possible values from DB.
   * SearchAdapter only returns non-zero buckets; this supplements with
   * all active orgs/groups/tags/formats/licenses (count=0 for missing).
   */
  async enrichFacets(facets: SearchFacets, viewer: AuthUser | undefined): Promise<FacetCounts> {
    // The list is rebuilt from the DB below, so the count order has to be
    // applied here or an empty organization outranks a busy one. Stable
    // sort, so equal counts keep the DB's order.
    const byCount = (a: { count: number }, b: { count: number }) => b.count - a.count

    const orgCountMap = new Map(facets.organizations.map((o) => [o.name, o.count]))
    const groupCountMap = new Map(facets.groups.map((g) => [g.name, g.count]))
    const tagCountMap = new Map(facets.tags.map((t) => [t.name, t.count]))
    const formatCountMap = new Map(facets.formats.map((f) => [f.name, f.count]))
    const licenseCountMap = new Map(facets.licenses.map((l) => [l.name, l.count]))

    // Values only other viewers' private datasets carry are not named, even at 0
    const visibility = await packageVisibilitySql(this.db, viewer)
    const [allOrgs, allGroups, allTags, allFormats, allLicenses] = await Promise.all([
      this.db
        .select({ name: organization.name, title: organization.title })
        .from(organization)
        .where(eq(organization.state, 'active'))
        .orderBy(organization.title),
      this.db
        .select({ name: group.name, title: group.title })
        .from(group)
        .where(eq(group.state, 'active'))
        .orderBy(group.title),
      // Tags/formats join their package so draft-only values never leak into
      // the public facets (ADR-039)
      this.db
        .selectDistinct({ name: tag.name })
        .from(tag)
        .innerJoin(packageTag, eq(packageTag.tagId, tag.id))
        .innerJoin(packageTable, eq(packageTable.id, packageTag.packageId))
        .where(and(sql`${tag.vocabularyId} IS NULL`, eq(packageTable.state, 'active'), visibility))
        .orderBy(tag.name),
      this.db
        .selectDistinct({ format: sql<string>`UPPER(${resource.format})`.as('format') })
        .from(resource)
        .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
        .where(
          and(
            eq(resource.state, 'active'),
            eq(packageTable.state, 'active'),
            visibility,
            sql`${resource.format} IS NOT NULL AND ${resource.format} != ''`
          )
        )
        .orderBy(sql`UPPER(${resource.format})`),
      this.db
        .selectDistinct({ licenseId: packageTable.licenseId })
        .from(packageTable)
        .where(
          and(
            eq(packageTable.state, 'active'),
            visibility,
            sql`${packageTable.licenseId} IS NOT NULL AND ${packageTable.licenseId} != ''`
          )
        )
        .orderBy(packageTable.licenseId),
    ])

    return {
      organizations: allOrgs
        .map((o) => ({
          name: o.name,
          title: o.title,
          count: orgCountMap.get(o.name) ?? 0,
        }))
        .sort(byCount),
      groups: allGroups
        .map((g) => ({
          name: g.name,
          title: g.title,
          count: groupCountMap.get(g.name) ?? 0,
        }))
        .sort(byCount),
      tags: allTags
        .map((t) => ({
          name: t.name,
          count: tagCountMap.get(t.name) ?? 0,
        }))
        .sort(byCount),
      formats: allFormats
        .map((r) => r.format)
        .filter(Boolean)
        .map((f) => ({
          name: f,
          count: formatCountMap.get(f) ?? 0,
        }))
        .sort(byCount),
      licenses: allLicenses
        .map((l) => l.licenseId!)
        .filter(Boolean)
        .map((l) => ({
          name: l,
          count: licenseCountMap.get(l) ?? 0,
        }))
        .sort(byCount),
      // Only what holds them: a list of every place a country has, at 0, is no
      // filter. Named by the route, which knows the site's packs (ADR-073)
      areas: [...facets.areas].sort(byCount),
      areaPlaces: [...facets.areaPlaces].sort(byCount),
      meanings: [...facets.meanings].sort(byCount),
    }
  }

  async getByNameOrId(
    nameOrId: string,
    state: PackageDbState | PackageDbState[] = 'active',
    opts?: { tx?: Pick<Database, 'select'>; forUpdate?: boolean }
  ) {
    const base = (opts?.tx ?? this.db)
      .select(packageColumns)
      .from(packageTable)
      .where(and(matchesNameOrId(packageTable, nameOrId), this.stateCondition(state)))
    // When both id and name match different rows, prefer the id match (CKAN compat)
    const qb = isUuid(nameOrId)
      ? base.orderBy(sql`CASE WHEN ${packageTable.id} = ${nameOrId} THEN 0 ELSE 1 END`).limit(1)
      : base.limit(1)

    const [result] = opts?.forUpdate ? await qb.for('update') : await qb

    if (!result) {
      throw new NotFoundError('Package', nameOrId)
    }

    return result
  }

  /**
   * Get package by name or ID with the visibility check ({@link canViewPackage}).
   * Throws NotFoundError if the viewer may not see it, as if it did not exist.
   */
  async getByNameOrIdWithAccessCheck(
    nameOrId: string,
    viewer?: AuthUser,
    state: PackageDbState | PackageDbState[] = 'active'
  ) {
    const pkg = await this.getByNameOrId(nameOrId, state)
    // Restore/purge operations are separately guarded by editor+/admin+ role checks
    if (!(await canViewPackage(this.db, pkg, viewer))) {
      throw new NotFoundError('Package', nameOrId)
    }
    return pkg
  }

  /** Names of the active public datasets, by name — CKAN's `package_list` */
  async listPublicNames(limit?: number, offset = 0): Promise<string[]> {
    const query = this.db
      .select({ name: packageTable.name })
      .from(packageTable)
      .where(publicPackageSql())
      .orderBy(packageTable.name)
      .offset(offset)
      .$dynamic()
    const rows = await (limit === undefined ? query : query.limit(limit))
    return rows.map((r) => r.name)
  }

  async getDetailByNameOrId(
    nameOrId: string,
    viewer?: AuthUser,
    state: PackageState | PackageState[] = 'active'
  ) {
    const pkg = await this.getByNameOrIdWithAccessCheck(nameOrId, viewer, state)
    const [[detail], scanBlocks] = await Promise.all([
      this.withDetails([pkg]),
      scanBlocksOfServed(this.db, { packageId: pkg.id }),
    ])
    const resources = detail!.resources.map((r) => ({
      ...r,
      fileScan: scanBlocks.get(r.id) ?? null,
    }))
    return { ...detail!, resources }
  }

  /**
   * The active datasets among `ids` that `viewer` may see, each as
   * {@link getDetailByNameOrId} returns it, in the order of `ids` — for a page
   * of search results served whole (CKAN `package_search`). Like {@link list},
   * visibility is checked again here, as the index can lag a write.
   */
  async getDetailsByIds(ids: string[], viewer: AuthUser | undefined) {
    if (ids.length === 0) return []
    const visibility = await packageVisibilitySql(this.db, viewer)
    const rows = await this.db
      .select(packageColumns)
      .from(packageTable)
      .where(and(inArray(packageTable.id, ids), eq(packageTable.state, 'active'), visibility))
    const rowById = new Map(rows.map((r) => [r.id, r]))
    return this.withDetails(ids.flatMap((id) => rowById.get(id) ?? []))
  }

  /** Which of `ids` were read as a table at their latest version */
  private async tableResourceIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set()
    const versionAgg = latestLiveVersionAgg(this.db)
    const rows = await this.db
      .select({ id: resource.id })
      .from(resource)
      .innerJoinLateral(versionAgg, eq(versionAgg.hasTable, true))
      .where(inArray(resource.id, ids))
    return new Set(rows.map((r) => r.id))
  }

  /** Resources, tags, groups and the owner organization of each of `pkgs`,
   *  in one query each however many there are */
  private async withDetails<P extends { id: string; ownerOrg: string | null }>(pkgs: P[]) {
    const ids = pkgs.map((p) => p.id)
    const orgIds = [...new Set(pkgs.flatMap((p) => (p.ownerOrg ? [p.ownerOrg] : [])))]
    const versionAgg = latestLiveVersionAgg(this.db)

    const [resources, tags, groups, orgs] = await Promise.all([
      this.db
        .select({
          ...publicResourceColumns,
          pipelineStatus: resourcePipeline.status,
          latestVersion: versionAgg.maxVersion,
          typeReviewDue: sql<boolean>`coalesce(${versionAgg.typeReviewDue}, false)`,
          hasTable: sql<boolean>`coalesce(${versionAgg.hasTable}, false)`,
        })
        .from(resource)
        .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
        .leftJoinLateral(versionAgg, sql`true`)
        .where(and(inArray(resource.packageId, ids), eq(resource.state, 'active')))
        .orderBy(resource.position),
      this.db
        .select({ packageId: packageTag.packageId, id: tag.id, name: tag.name })
        .from(packageTag)
        .innerJoin(tag, eq(packageTag.tagId, tag.id))
        .where(inArray(packageTag.packageId, ids))
        .orderBy(tag.name),
      this.db
        .select({
          packageId: packageGroup.packageId,
          id: group.id,
          name: group.name,
          title: group.title,
          description: group.description,
          imageUrl: group.imageUrl,
          created: group.created,
        })
        .from(packageGroup)
        .innerJoin(group, and(eq(packageGroup.groupId, group.id), eq(group.state, 'active')))
        .where(inArray(packageGroup.packageId, ids)),
      orgIds.length > 0
        ? this.db
            .select({
              id: organization.id,
              name: organization.name,
              title: organization.title,
              description: organization.description,
              imageUrl: organization.imageUrl,
              created: organization.created,
            })
            .from(organization)
            .where(and(inArray(organization.id, orgIds), eq(organization.state, 'active')))
        : Promise.resolve([]),
    ])

    const resourcesBy = byPackage(resources)
    const tagsBy = byPackage(tags)
    const groupsBy = byPackage(groups)
    const orgById = new Map(orgs.map((o) => [o.id, o]))
    return pkgs.map((pkg) => ({
      ...pkg,
      resources: resourcesBy.get(pkg.id) ?? [],
      tags: (tagsBy.get(pkg.id) ?? []).map(({ packageId: _, ...t }) => t),
      groups: (groupsBy.get(pkg.id) ?? []).map(({ packageId: _, ...g }) => g),
      organization: (pkg.ownerOrg && orgById.get(pkg.ownerOrg)) || null,
    }))
  }

  /** Throws when the name is taken ({@link matchesNameOrId}). */
  private async assertNameFree(tx: Transaction, name: string) {
    const [taken] = await tx
      .select({ id: packageTable.id })
      .from(packageTable)
      .where(matchesNameOrId(packageTable, name))
      .limit(1)

    if (taken) {
      throw new ValidationError('Package name already exists', { name }, 'package-name-taken')
    }
  }

  /**
   * Shared INSERT path for {@link create} and {@link createDraft}: name
   * uniqueness check, ownerOrg validation, row insert, tag/group linking, and
   * the resources sent with the package (the CKAN `package_create` shape) in
   * the same transaction — all or nothing, so a bulk importer never has to
   * find out which half arrived. New package columns only need to be added
   * here.
   */
  private async insertPackage(
    tx: Transaction,
    input: CreateDraftPackageInput,
    opts: { name: string; state: 'active' | 'draft'; actor: AuditActor }
  ) {
    await this.assertNameFree(tx, opts.name)

    if (input.ownerOrg) {
      await this.assertOwnerOrgActive(
        tx,
        input.ownerOrg,
        new NotFoundError('Organization', input.ownerOrg)
      )
    }

    const [pkg] = await tx
      .insert(packageTable)
      .values({
        name: opts.name,
        title: input.title,
        notes: input.notes,
        url: input.url,
        version: input.version,
        licenseId: input.licenseId,
        author: input.author,
        authorEmail: input.authorEmail,
        maintainer: input.maintainer,
        maintainerEmail: input.maintainerEmail,
        ownerOrg: input.ownerOrg,
        private: input.private ?? false,
        type: input.type ?? 'dataset',
        extras: input.extras ?? {},
        creatorUserId: opts.actor.id,
        state: opts.state,
        // A draft is written to the index by publish (ADR-039)
        ...(opts.state !== 'draft' && { docSyncDueAt: sql`NOW()` }),
      })
      .returning(packageColumns)

    if (input.tags && input.tags.length > 0) {
      await this.linkTags(tx, pkg.id, input.tags)
    }
    if (input.groups && input.groups.length > 0) {
      await this.linkGroups(tx, pkg.id, input.groups)
    }
    const resources = await new ResourceService(this.db).createMany(
      tx,
      pkg.id,
      input.resources ?? []
    )
    await writeAudit(tx, opts.actor, {
      entityType: 'package',
      entityId: pkg.id,
      action: 'create',
      changes: {
        state: opts.state,
        ...ownership(pkg),
        ...(resources.length > 0 && { resourceIds: resources.map((r) => r.id) }),
      },
    })

    return { ...pkg, resources }
  }

  async create(input: CreatePackageInput, actor: AuditActor) {
    return await this.transaction(async (tx) => {
      const created = await this.insertPackage(tx, input, {
        name: input.name,
        state: 'active',
        actor,
      })
      await this.tellVisibility(tx, { before: null, after: created, trigger: 'create', actor })
      return created
    })
  }

  /** Random 8-hex placeholder; retry the astronomically unlikely collision. */
  private async generateUniquePlaceholderName(tx: Pick<Database, 'select'>): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = generateDraftPackageName()
      const existing = await tx
        .select({ id: packageTable.id })
        .from(packageTable)
        .where(eq(packageTable.name, candidate))
        .limit(1)
      if (existing.length === 0) return candidate
    }
    throw new ConflictError('Failed to generate a unique draft name')
  }

  /**
   * Create a draft package (ADR-039). Everything is optional: a missing name
   * gets a random placeholder, ownerOrg may stay unset until publish.
   */
  async createDraft(input: CreateDraftPackageInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      const name = input.name || (await this.generateUniquePlaceholderName(tx))
      return this.insertPackage(tx, input, { name, state: 'draft', actor })
    })
  }

  async update(
    nameOrId: string,
    input: UpdatePackageInput,
    actor: AuditActor,
    authorize?: PackageAuthorize
  ) {
    return await this.transaction(async (tx) => {
      const existing = await this.getByNameOrId(nameOrId, ['active', 'draft'], {
        tx,
        forUpdate: true,
      })
      if (authorize) await authorize(existing, tx)

      // Only drafts may leave name/ownerOrg unset (ADR-039)
      if (existing.state === 'active' && (!input.name || !input.ownerOrg)) {
        throw new ValidationError('name and ownerOrg are required for a published package')
      }

      if (input.name && input.name !== existing.name) await this.assertNameFree(tx, input.name)

      // Validate ownerOrg if being changed
      if (input.ownerOrg && input.ownerOrg !== existing.ownerOrg) {
        await this.assertOwnerOrgActive(
          tx,
          input.ownerOrg,
          new NotFoundError('Organization', input.ownerOrg)
        )
      }

      // Active: full-replacement PUT — omitted fields are cleared / reset to
      // defaults. Draft: partial update — only keys present in the request are
      // applied (explicit null still clears a field), so a partial PUT cannot
      // wipe work-in-progress metadata (ADR-039)
      const isDraft = existing.state === 'draft'
      // `name: null` on a draft resets it to a fresh placeholder — back to the
      // "unnamed" state that blocks publish (ADR-039)
      const name =
        isDraft && input.name === null
          ? await this.generateUniquePlaceholderName(tx)
          : (input.name ?? undefined)
      const setValues = isDraft
        ? { ...pickDefined(input, UPDATABLE_SCALAR_KEYS), name }
        : {
            name,
            title: input.title ?? null,
            notes: input.notes ?? null,
            url: input.url ?? null,
            version: input.version ?? null,
            licenseId: input.licenseId ?? null,
            author: input.author ?? null,
            authorEmail: input.authorEmail ?? null,
            maintainer: input.maintainer ?? null,
            maintainerEmail: input.maintainerEmail ?? null,
            ownerOrg: input.ownerOrg,
            private: input.private ?? false,
            type: input.type ?? 'dataset',
            extras: input.extras ?? {},
          }

      const [updated] = await tx
        .update(packageTable)
        .set({ ...setValues, updated: sql`NOW()`, docSyncDueAt: sql`NOW()` })
        .where(eq(packageTable.id, existing.id))
        .returning(packageColumns)

      // Drafts relink tags/groups only when the request includes them
      const tags = isDraft ? input.tags : (input.tags ?? [])
      const groups = isDraft ? input.groups : (input.groups ?? [])
      let tagsChanged = false
      let groupsChanged = false
      if (tags) {
        const before = await tx
          .delete(packageTag)
          .where(eq(packageTag.packageId, existing.id))
          .returning({ tagId: packageTag.tagId })
        const after = await this.linkTags(tx, existing.id, tags)
        await deleteOrphanFreeTags(tx)
        // Relinking a name finds the tag it unlinked, so the same names are the same ids
        tagsChanged = !sameIds(
          before.map((t) => t.tagId),
          after
        )
      }
      if (groups) {
        // A deleted group is not shown, so cannot be sent back; its link stays
        // for a restore to bring back
        const before = await tx
          .delete(packageGroup)
          .where(
            and(
              eq(packageGroup.packageId, existing.id),
              inArray(
                packageGroup.groupId,
                tx.select({ id: group.id }).from(group).where(eq(group.state, 'active'))
              )
            )
          )
          .returning({ groupId: packageGroup.groupId })
        const after = await this.linkGroups(tx, existing.id, groups)
        groupsChanged = !sameIds(
          before.map((g) => g.groupId),
          after
        )
      }
      // The title and tags head every resource's embedding text (ADR-054). A
      // draft's resources are built at publish, which marks them all
      if (!isDraft && (tagsChanged || updated.title !== existing.title)) {
        await markPackageResourceEmbeddings(tx, existing.id)
      }

      const fields = [
        ...changedFields(existing, updated, UPDATABLE_SCALAR_KEYS),
        ...(tagsChanged ? ['tags'] : []),
        ...(groupsChanged ? ['groups'] : []),
      ]
      if (fields.length > 0) {
        await writeAudit(tx, actor, {
          entityType: 'package',
          entityId: existing.id,
          action: 'update',
          changes: {
            fields,
            // Who may see it: the two values the log does keep
            ...(updated.private !== existing.private && {
              previousPrivate: existing.private,
              private: updated.private,
            }),
            ...(updated.ownerOrg !== existing.ownerOrg && {
              previousOwnerOrg: existing.ownerOrg,
              ownerOrg: updated.ownerOrg,
            }),
          },
        })
      }
      await this.tellVisibility(tx, { before: existing, after: updated, trigger: 'update', actor })

      return updated
    })
  }

  async delete(nameOrId: string, actor: AuditActor, authorize?: PackageAuthorize) {
    return await this.transaction(async (tx) => {
      const existing = await this.getByNameOrId(nameOrId, 'active', { tx, forUpdate: true })
      if (authorize) await authorize(existing, tx)

      const [deleted] = await tx
        .update(packageTable)
        .set({
          state: 'deleted',
          deletedAt: sql`NOW()`,
          updated: sql`NOW()`,
          docSyncDueAt: sql`NOW()`,
        })
        .where(eq(packageTable.id, existing.id))
        .returning(packageColumns)
      // The sync removes the documents, and a writer that read a resource
      // while the dataset was live can write one back; marked, the next sync
      // removes it again
      await markPackageResourceDocs(tx, existing.id)
      await writeAudit(tx, actor, {
        entityType: 'package',
        entityId: existing.id,
        action: 'delete',
        changes: ownership(deleted!),
      })
      await this.tellVisibility(tx, { before: existing, after: deleted!, trigger: 'delete', actor })

      return deleted!
    })
  }

  /**
   * Purge a soft-deleted package end-to-end: its search documents, the DB
   * rows, then its storage (ADR-043). The same shape as {@link purgeDraft},
   * which is the point — a purge that left its storage sweep to the caller
   * would be the one path where the claim below does not cover the whole
   * erasure.
   *
   * The search documents go first. Once the rows are gone nothing records
   * that the index still holds the package — no mark survives the row — so a
   * removal that failed afterwards would leave its content searchable for good.
   * Failing before, it leaves the package in the trash as it was, and purging
   * it again finishes the job. The storage still comes after the rows: what
   * it holds is served only through them, so once they are gone nothing
   * reaches it.
   *
   * The resources are claimed throughout (ADR-044): a pipeline run in flight
   * writes previews and version files to storage before the database hears of
   * them, so one crossing the sweep would leave the purged content in the
   * bucket with no row that names it.
   */
  async purge(
    nameOrId: string,
    deps: {
      search?: SearchAdapter
      storage: StorageAdapter
      queue: JobQueue
      actor: AuditActor
    },
    authorize?: PackageAuthorize
  ) {
    const target = await this.getByNameOrId(nameOrId, 'deleted')
    assertFoundById('Package', nameOrId, target)
    if (authorize) await authorize(target, this.db)
    // Read while the rows still exist — the delete below takes them with it.
    const { resourceIds } = await listPurgeTargets(this.db, [target.id])

    return withResourceClaimsOrConflict(this.db, resourceIds, async () => {
      try {
        await purgePackagesSearchDocs(this.db, [target.id], deps.search, { whileState: 'deleted' })
      } catch (err) {
        if (!isSearchWriteUnavailable(err)) throw err
        throw new ServiceUnavailableError(
          'The search index is unavailable, so the dataset was left in the trash. Purge it again later.'
        )
      }
      const row = await deps.queue.transaction(this.db, async (tx) => {
        // Atomic claim (ADR-028 shape): the state predicate re-checks 'deleted',
        // so a package restored since the read above is not purged anyway.
        const [deleted] = await tx
          .delete(packageTable)
          .where(and(eq(packageTable.id, target.id), eq(packageTable.state, 'deleted')))
          .returning(packageColumns)
        if (!deleted)
          throw new ConflictError(
            'Package is no longer deleted',
            undefined,
            'package-state-changed'
          )
        await writeAudit(tx, deps.actor, {
          entityType: 'package',
          entityId: deleted.id,
          action: 'purge',
          changes: { ownerOrg: deleted.ownerOrg, ...purgedName(deleted) },
        })
        await deleteOrphanFreeTags(tx)
        await queueResourceLakesDeletion(deps.queue, tx, resourceIds)
        return deleted
      })
      await purgePackageStorage(target.id, deps.storage)
      return row
    })
  }

  /**
   * Find-or-create tags by name and link them to a package. Returns their ids.
   * The same few statements however many tags, each list one array parameter:
   * a parameter per name could pass PostgreSQL's 65,535.
   */
  private async linkTags(tx: Transaction, packageId: string, tags: { name: string }[]) {
    const names = [...new Set(tags.map((t) => t.name))]
    if (names.length === 0) return []
    // Locked until this commits: deleteOrphanFreeTags passes over a tag being
    // linked, and one it is deleting is waited for and then made anew below
    const found = await tx
      .select({ id: tag.id, name: tag.name })
      .from(tag)
      .where(and(isNull(tag.vocabularyId), sql`${tag.name} = ANY(${sql.param(names)}::text[])`))
      .orderBy(tag.name, tag.id)
      .for('key share')
    // No unique key covers free tags (vocabulary_id is NULL), so a name can have two rows
    const known = new Map<string, string>()
    for (const t of found) if (!known.has(t.name)) known.set(t.name, t.id)
    const ids = [...known.values()]

    const missing = names.filter((name) => !known.has(name))
    if (missing.length > 0) {
      const { rows } = await tx.execute<{ id: string }>(sql`
        INSERT INTO tag (name) SELECT unnest(${sql.param(missing)}::text[]) RETURNING id
      `)
      ids.push(...rows.map((r) => r.id))
    }

    await tx.execute(sql`
      INSERT INTO package_tag (package_id, tag_id)
      SELECT ${packageId}::uuid, unnest(${sql.param(ids)}::uuid[])
    `)
    return ids
  }

  /** Look up active groups by name and link them to a package. Returns their ids; throws if any group is missing. */
  private async linkGroups(tx: Transaction, packageId: string, groups: { name: string }[]) {
    const names = [...new Set(groups.map((g) => g.name))]
    if (names.length === 0) return []
    const found = await tx
      .select({ id: group.id, name: group.name })
      .from(group)
      .where(and(eq(group.state, 'active'), sql`${group.name} = ANY(${sql.param(names)}::text[])`))
    const known = new Set(found.map((g) => g.name))
    const missing = names.find((name) => !known.has(name))
    if (missing !== undefined) throw new NotFoundError('Group', missing)

    const ids = found.map((g) => g.id)
    await tx.execute(sql`
      INSERT INTO package_group (package_id, group_id)
      SELECT ${packageId}::uuid, unnest(${sql.param(ids)}::uuid[])
    `)
    return ids
  }

  /**
   * A package's owner org must be active. Throws the caller-supplied error when it
   * isn't — used by create/update (org being set must exist & be active) and
   * restore (can't resurrect a package under a deleted/purging org). Accepts db or tx.
   */
  private async assertOwnerOrgActive(
    db: Pick<Database, 'select'>,
    ownerOrgId: string,
    error: Error
  ): Promise<void> {
    const [activeOrg] = await db
      .select({ id: organization.id })
      .from(organization)
      .where(and(eq(organization.id, ownerOrgId), eq(organization.state, 'active')))
      .limit(1)
    if (!activeOrg) throw error
  }

  /**
   * Restore a soft-deleted package back to active state. An omitted
   * `input.private` keeps the visibility the package was deleted with.
   *
   * Idempotent, like {@link publish} and for the same reason: the transition
   * commits before the caller's search sync runs, so re-sending the request is
   * what retries a sync that failed. Answering 404 for a package already back
   * would leave that failure with no way to recover.
   */
  async restore(
    nameOrId: string,
    input: RestorePackageInput,
    actor: AuditActor,
    authorize?: PackageAuthorize
  ) {
    return await this.transaction(async (tx) => {
      const existing = await this.getByNameOrId(nameOrId, ['deleted', 'active'], {
        tx,
        forUpdate: true,
      })
      if (authorize) await authorize(existing, tx)
      // The input is ignored: a retry must not become a way to change the
      // visibility of a package that is no longer in the trash
      if (existing.state === 'active') {
        await markForSyncRetry(tx, existing.id)
        return existing
      }

      // Closes a purge race: restoring a package under a 'purging' org would let the
      // in-flight org purge delete the just-restored package and wipe its files.
      if (existing.ownerOrg) {
        await this.assertOwnerOrgActive(
          tx,
          existing.ownerOrg,
          new ConflictError(
            'Cannot restore a package whose organization is not active',
            undefined,
            'restore-organization-inactive'
          )
        )
      }

      const [restored] = await tx
        .update(packageTable)
        .set({
          state: 'active',
          deletedAt: null,
          ...input,
          updated: sql`NOW()`,
          docSyncDueAt: sql`NOW()`,
        })
        .where(eq(packageTable.id, existing.id))
        .returning(packageColumns)
      // In the same transaction: committed without it, a crash before the
      // caller's sync leaves live resources with no document and nothing to
      // say so (ADR-053 §9.3). Their vectors likewise: built, if ever, from
      // what the dataset said before it went
      await markPackageResourceDocs(tx, existing.id, { embeddings: true })
      await writeAudit(tx, actor, {
        entityType: 'package',
        entityId: existing.id,
        action: 'restore',
        changes: ownership(restored!),
      })
      await this.tellVisibility(tx, {
        before: existing,
        after: restored!,
        trigger: 'restore',
        actor,
      })

      return restored!
    })
  }

  /**
   * Publish a draft: one-way draft → active transition (ADR-039).
   * Requires a real name (not the auto-generated placeholder), an ownerOrg
   * and a licenseId.
   * Search-index / embed / content-index side effects belong to the caller.
   * Idempotent: an already-active package is returned as it is, marked again,
   * so the caller can re-run the publish-time sync (retry after a search-sync
   * failure) — the sync writes only what is marked.
   */
  async publish(nameOrId: string, actor: AuditActor, authorize?: PackageAuthorize) {
    return await this.transaction(async (tx) => {
      const existing = await this.getByNameOrId(nameOrId, ['draft', 'active'], {
        tx,
        forUpdate: true,
      })
      if (authorize) await authorize(existing, tx)

      if (existing.state === 'active') {
        await markForSyncRetry(tx, existing.id)
        return existing
      }

      // Shared precondition check (ADR-039) — the license requirement keeps the
      // UI invariant that active packages always carry a license
      const blockers = draftPublishBlockers(existing)
      if (blockers.length > 0) {
        throw new ValidationError(
          blockers.map((b) => PUBLISH_BLOCKER_MESSAGES[b]).join('; '),
          { blockers },
          'publish-blocked'
        )
      }
      // Same guard as restore: never activate a package under a deleted/purging org
      await this.assertOwnerOrgActive(
        tx,
        existing.ownerOrg!,
        new ConflictError(
          'Cannot publish a package whose organization is not active',
          undefined,
          'publish-organization-inactive'
        )
      )

      // Atomic claim (ADR-028 shape): the state predicate re-checks 'draft' so a
      // concurrent publish/purge that already moved the row cannot be double-applied
      const [published] = await tx
        .update(packageTable)
        .set({
          state: 'active',
          updated: sql`NOW()`,
          docSyncDueAt: sql`NOW()`,
        })
        .where(and(eq(packageTable.id, existing.id), eq(packageTable.state, 'draft')))
        .returning(packageColumns)

      if (!published) {
        throw new ConflictError(
          'Package is no longer in draft state',
          undefined,
          'package-state-changed'
        )
      }
      // In the same transaction, as for restore. A draft's resources have
      // no vectors yet: their marks were cleared unbuilt (ADR-039)
      await markPackageResourceDocs(tx, existing.id, { embeddings: true })
      await writeAudit(tx, actor, {
        entityType: 'package',
        entityId: published.id,
        action: 'publish',
        changes: ownership(published),
      })
      await this.tellVisibility(tx, {
        before: existing,
        after: published,
        trigger: 'publish',
        actor,
      })

      return published
    })
  }

  /**
   * Atomic draft → purging claim (ADR-028 shape); see {@link purgeDraft}.
   * Also re-claims 'purging' rows left half-cleaned by a crashed purge, so
   * re-running the DELETE completes the recovery.
   */
  async claimDraftForPurge(nameOrId: string, actor: AuditActor, authorize?: PackageAuthorize) {
    return await this.db.transaction(async (tx) => {
      const existing = await this.getByNameOrId(nameOrId, ['draft', 'purging'], {
        tx,
        forUpdate: true,
      })
      assertFoundById('Package', nameOrId, existing)
      if (authorize) await authorize(existing, tx)

      const [claimed] = await tx
        .update(packageTable)
        .set({ state: 'purging' })
        .where(
          and(eq(packageTable.id, existing.id), inArray(packageTable.state, ['draft', 'purging']))
        )
        .returning(packageColumns)
      if (!claimed) {
        throw new ConflictError(
          'Package is no longer in draft state',
          undefined,
          'package-state-changed'
        )
      }
      // One already 'purging' was logged by the attempt that crashed
      if (existing.state === 'draft') {
        await writeAudit(tx, actor, {
          entityType: 'package',
          entityId: claimed.id,
          action: 'purge',
          changes: { ownerOrg: claimed.ownerOrg, draft: true, ...purgedName(claimed) },
        })
      }
      return claimed
    })
  }

  /**
   * Delete the DB rows of a claimed draft, queueing the deletion of
   * `resourceIds`' layer 2 with them.
   */
  async finalizeDraftPurge(id: string, queue: JobQueue, resourceIds: string[]) {
    return await queue.transaction(this.db, async (tx) => {
      const [purged] = await tx
        .delete(packageTable)
        .where(and(eq(packageTable.id, id), eq(packageTable.state, 'purging')))
        .returning(packageColumns)
      if (!purged) {
        throw new ConflictError('Package is no longer claimed for purge')
      }
      await deleteOrphanFreeTags(tx)
      await queueResourceLakesDeletion(queue, tx, resourceIds)
      return purged
    })
  }

  /**
   * Purge a draft end-to-end (ADR-039): durable claim, then externals, then
   * the DB rows. Drafts were never published, so this skips the trash; a
   * failure after the claim leaves the row 'purging', and re-running the
   * DELETE re-claims it and finishes the purge.
   */
  async purgeDraft(
    nameOrId: string,
    deps: {
      search?: SearchAdapter
      storage: StorageAdapter
      queue: JobQueue
      actor: AuditActor
    },
    authorize?: PackageAuthorize
  ) {
    const claimed = await this.claimDraftForPurge(nameOrId, deps.actor, authorize)
    return this.finishPurge(claimed.id, deps)
  }

  /** Erase a package already marked 'purging', its row last; see {@link purgeDraft} */
  async finishPurge(
    id: string,
    deps: { search?: SearchAdapter; storage: StorageAdapter; queue: JobQueue }
  ) {
    // Read while the rows still exist — the finalize below takes them with it.
    const { resourceIds } = await listPurgeTargets(this.db, [id])
    // Held across the whole erasure (ADR-044). A refusal leaves the row
    // 'purging', which is exactly the state a re-run recovers from.
    return withResourceClaimsOrConflict(this.db, resourceIds, async () => {
      await purgePackageExternals(this.db, id, deps)
      return this.finalizeDraftPurge(id, deps.queue, resourceIds)
    })
  }
}
