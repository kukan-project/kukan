/**
 * KUKAN Resource Service
 * Business logic for resource management
 */

import { randomUUID } from 'node:crypto'
import { eq, and, or, sql, inArray, notInArray, isNotNull, getTableColumns } from 'drizzle-orm'
import type { PgInsertValue } from 'drizzle-orm/pg-core'
import type { Database, Transaction } from '@kukan/db'
import {
  resource,
  resourceVersion,
  packageTable,
  scrubbedExtras,
  publicSummary,
  publicSummaryMeta,
} from '@kukan/db'
import {
  NotFoundError,
  PayloadTooLargeError,
  ValidationError,
  MAX_ACTIVE_RESOURCES,
  MAX_UPLOAD_SIZE,
  MAX_UPLOAD_SIZE_MB,
  isHtmlFormat,
  normalizeFormat,
  splitSection,
  detectFormat,
  getStorageKey,
  getUploadKey,
  isUuid,
  PURGE_RESOURCE_JOB_TYPE,
} from '@kukan/shared'
import type { JobQueue } from '@kukan/queue'
import { changedFields, purgedName, writeAudit, type AuditActor } from './audit'
import { PURGE_RESOURCE_DELAY_S } from './resource-purge'
import type {
  CreateResourceInput,
  UpdateResourceInput,
  PackageDbState,
  ResourceSectionAssignment,
} from '@kukan/shared'
import type { PendingResourceMetadata } from '@kukan/db'
import { RESOURCE_POSITION_LOCK, lockInTransaction } from './concurrency/advisory-lock'
import { cancelResourceRun } from './pipeline/pipeline-claim'
import { lockedInIdOrder } from './search/doc-marks'
import { embeddingDueIf } from './search/resource-embedding'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { isGone } from './document-text'
import { holdForScan } from './malware-scan-service'
import {
  PARKED_UNTIL,
  UPLOAD_PARKED_UNTIL,
  copyObject,
  ownedByVersion,
} from './pipeline/storage-pointer'
import {
  hasOrgMembership,
  hasDraftAccess,
  packageVisibilitySql,
  type AuthUser,
} from '../auth/permissions'

/** What an update can change */
const UPDATABLE_KEYS = [
  'url',
  'urlType',
  'name',
  'description',
  'format',
  'mimetype',
  'resourceType',
  'section',
  'extras',
] as const

// Package states whose resources are reachable — drafts hold resources before publish (ADR-039)
const RESOURCE_PARENT_STATES: PackageDbState[] = ['active', 'draft']

// Public column set — the storage pointers name objects in the bucket so the
// server can resolve content for a request; no response includes them
// (ADR-043). `healthCheckState` is the health checker's own working state, read
// by the sysadmin health screen and by nothing else. `healthStatus` and
// `healthCheckedAt` stay in on purpose: they are a verdict on a URL anyone can
// fetch, and the resource page marks a link its last check could not reach.
// Projected here rather than scrubbed per route, so an endpoint cannot leak
// them by forgetting.
// `summary` and `summaryMeta` come off for the same reason and go back
// scrubbed below (ADR-053 §4.1): half of the meta object is the worker talking
// to itself, and a hidden abstract must not be served at all.
const {
  // The vector is ~KB per row and the key and hash are the worker's own
  // bookkeeping (ADR-054): no resource row this service returns carries them
  embedding: _embedding,
  embeddingModel: _embeddingModel,
  embeddingHash: _embeddingHash,
  embeddingDueAt: _embeddingDueAt,
  storageKey: _storageKey,
  pendingStorageKey: _pendingStorageKey,
  pendingMetadata: _pendingMetadata,
  healthCheckState: _healthCheckState,
  // An editor's instructions, and they outlive the file they were given for:
  // its column names would stay readable after its last version is purged. What
  // became of them for the table served now is `GET /:id/schema`'s to say, and
  // anything more about columns for the public goes there (ADR-043 §5)
  columnSettings: _columnSettings,
  summary: _summary,
  summaryMeta: _summaryMeta,
  // Whether the search index has caught up is this deployment's business, not
  // a reader's — and a column added here is public the moment it is added
  docSyncDueAt: _docSyncDueAt,
  contentIndexDueAt: _contentIndexDueAt,
  contentIndexSweeps: _contentIndexSweeps,
  // Said by the trash listing alone
  deletedAt: _deletedAt,
  ...projectedResourceColumns
} = getTableColumns(resource)

// The scrubbed forms last, so they win over the columns of the same name.
export const publicResourceColumns = {
  ...projectedResourceColumns,
  extras: scrubbedExtras,
  summary: publicSummary,
  summaryMeta: publicSummaryMeta,
}

/**
 * Mark the search documents of a dataset's live resources stale, for a change
 * to the dataset that changes what the index should hold of them — a delete,
 * a publish, a restore (ADR-053 §9.3). With `embeddings`, their vectors too,
 * in the same statement: a publish or a restore is when they are built.
 */
export async function markPackageResourceDocs(
  db: Pick<Database, 'select' | 'update'>,
  packageId: string,
  { embeddings = false }: { embeddings?: boolean } = {}
): Promise<void> {
  await db
    .update(resource)
    .set({ docSyncDueAt: sql`NOW()`, ...(embeddings && { embeddingDueAt: sql`NOW()` }) })
    .where(
      inArray(
        resource.id,
        // In id order, as the sync clears them (see doc-marks)
        lockedInIdOrder(
          db,
          resource,
          and(eq(resource.packageId, packageId), eq(resource.state, 'active'))
        )
      )
    )
}

/** Where a resource's stored content is served (ADR-017) */
export function resourceDownloadPath(id: string): string {
  return `/api/v1/resources/${id}/download`
}

/** What a matched resource shows on a search card — and the part of its search
 *  document a card reads back. */
export const resourceCardColumns = {
  id: resource.id,
  packageId: resource.packageId,
  name: resource.name,
  description: resource.description,
  format: resource.format,
  section: resource.section,
  // Null where an editor hid it, by the same projection the page reads: hidden
  // is one decision with three effects, and the index is the third (ADR-053)
  summary: publicSummary,
}

/** What a resource's search document is built from (see search-index.ts) — one
 *  list, so a field added to the index reaches every select that feeds it. */
export const resourceDocColumns = {
  ...resourceCardColumns,
  // As the public read has them, so a filter matches what a reader sees (ADR-062)
  extras: scrubbedExtras,
}

/**
 * Latest version number a resource still serves (ADR-043); null until the first
 * create.
 *
 * To be joined laterally to `resource`, whose row it reads the versions of. As
 * a grouped subquery joined by id it was right and slow: the planner summarises
 * every resource's versions before the join takes the few a dataset has.
 *
 * Shared with the package detail read, which reports the same number on the
 * same rows — stated twice, the two screens can disagree about a resource the
 * moment a state is added or reclassified.
 *
 * Purged and superseded are both excluded, for the same reason: neither is what
 * the resource serves. The scheme before a revert published forward left the
 * content it stepped off numbered above live (ADR-044 §4), and those rows are
 * still here — **taking them out of the data is the migration's job**, not this
 * predicate's.
 */
export function latestLiveVersionAgg(db: Database) {
  return db
    .select({
      maxVersion: sql<number>`MAX(${resourceVersion.version})`.as('max_version'),
      // A version whose reading waits on a person (ii-c §8.4): the list's dot
      typeReviewDue:
        sql<boolean>`bool_or(${resourceVersion.typeChanges} IS NOT NULL AND ${resourceVersion.typeReview} IS NULL)`.as(
          'type_review_due'
        ),
      // Whether the version counted in `maxVersion` — the one the preview
      // serves — was read as a table: a workbook's page picks table or original
      // from this, before its schema is fetched (ADR-057 decision 9)
      hasTable:
        sql<boolean>`(array_agg(coalesce(jsonb_array_length(${resourceVersion.schema}->'columns'), 0) > 0 ORDER BY ${resourceVersion.version} DESC))[1]`.as(
          'has_table'
        ),
    })
    .from(resourceVersion)
    .where(
      and(
        eq(resourceVersion.resourceId, resource.id),
        notInArray(resourceVersion.state, ['purged', 'superseded'])
      )
    )
    .as('version_agg')
}

/**
 * Scrub the pointers off a row from {@link ResourceService.getByIdWithAccessCheck}
 * — the one read that must carry them, because the content endpoints resolve
 * the live object from it. Everything else that read returns comes through
 * {@link publicResourceColumns}, so this has only the pointers to take off.
 */
export function omitStoragePointers<T extends object>(
  row: T
): Omit<T, 'storageKey' | 'pendingStorageKey' | 'pendingMetadata'> {
  const {
    storageKey: _k,
    pendingStorageKey: _p,
    pendingMetadata: _m,
    ...rest
  } = row as T & Record<string, unknown>
  return rest as Omit<T, 'storageKey' | 'pendingStorageKey' | 'pendingMetadata'>
}

/** One cap for every way in: the streamed upload and the presigned one answer alike. */
export const UPLOAD_TOO_LARGE = `File exceeds the maximum upload size of ${MAX_UPLOAD_SIZE_MB}MB`
const UPLOAD_OBJECT_MISSING = 'Uploaded object not found in storage'

export class ResourceService {
  constructor(private db: Database) {}

  /**
   * List resources for a specific package
   * Ordered by position
   */
  async listByPackage(packageId: string) {
    // Verify package exists
    const [pkg] = await this.db
      .select({ id: packageTable.id })
      .from(packageTable)
      .where(
        and(eq(packageTable.id, packageId), inArray(packageTable.state, RESOURCE_PARENT_STATES))
      )
      .limit(1)

    if (!pkg) {
      throw new NotFoundError('Package', packageId)
    }

    const versionAgg = latestLiveVersionAgg(this.db)

    const resources = await this.db
      .select({
        ...publicResourceColumns,
        latestVersion: versionAgg.maxVersion,
      })
      .from(resource)
      .leftJoinLateral(versionAgg, sql`true`)
      .where(and(eq(resource.packageId, packageId), eq(resource.state, 'active')))
      .orderBy(resource.position)

    return resources
  }

  /**
   * The package's resources as a search rebuild needs them: enough to build
   * each doc, plus whether there is content to rebuild from.
   *
   * `hasStoredContent` is read from the storage pointer, the same rule
   * {@link ResourceVersionService.queueRebuild} applies per resource, and not
   * from the version rows: Version is non-critical, so a resource whose create
   * failed still holds an object and its content is still indexed. The pointer
   * itself never leaves this service (ADR-043) — only the boolean does.
   */
  async listForSearchRebuild(packageId: string) {
    return await this.db
      .select({
        id: resource.id,
        url: resource.url,
        hasStoredContent: isNotNull(resource.storageKey),
      })
      .from(resource)
      .where(and(eq(resource.packageId, packageId), eq(resource.state, 'active')))
  }

  /**
   * Get resource by ID
   */
  async getById(id: string) {
    // Not a resource's id at all; querying would fail the uuid cast as a 500
    if (!isUuid(id)) throw new NotFoundError('Resource', id)
    const [res] = await this.db
      .select()
      .from(resource)
      .where(and(eq(resource.id, id), eq(resource.state, 'active')))
      .limit(1)

    if (!res) {
      throw new NotFoundError('Resource', id)
    }

    return res
  }

  /**
   * Get resource by ID with parent package visibility check.
   * Throws NotFoundError if the parent package is private and the viewer lacks access.
   */
  async getByIdWithAccessCheck(id: string, viewer?: AuthUser) {
    return (await this.getByIdWithOwnership(id, viewer)).resource
  }

  /**
   * As {@link getByIdWithAccessCheck}, but also returns the parent's ownership,
   * which the visibility check has already read, and its name and title. Kept off the plain getter so
   * the fields stay out of the responses that serialize a resource directly.
   * `framedUrl` likewise: the page the resource links to, where its preview may
   * show it in a frame (ADR-086), else null.
   *
   * `states` is for the trash's own operations: everything else sees only a live one.
   */
  async getByIdWithOwnership(
    id: string,
    viewer?: AuthUser,
    states: ('active' | 'deleted')[] = ['active']
  ) {
    if (!isUuid(id)) throw new NotFoundError('Resource', id)
    const versionAgg = latestLiveVersionAgg(this.db)
    const [row] = await this.db
      .select({
        // The public projection plus the pointers the content endpoints resolve
        // from — rather than the table, which would carry every column added
        // after this line was written straight into whatever serializes it.
        resource: {
          ...publicResourceColumns,
          storageKey: resource.storageKey,
          pendingStorageKey: resource.pendingStorageKey,
          pendingMetadata: resource.pendingMetadata,
          // The same number `listByPackage` reports, so a reader of one
          // resource can tell a description of v2 from the file it describes
          latestVersion: versionAgg.maxVersion,
        },
        pkgState: packageTable.state,
        pkgPrivate: packageTable.private,
        pkgOwnerOrg: packageTable.ownerOrg,
        pkgCreatorUserId: packageTable.creatorUserId,
        pkgName: packageTable.name,
        pkgTitle: packageTable.title,
        framable: sql<boolean>`coalesce((${resource.healthCheckState}->>'framable')::boolean, false)`,
      })
      .from(resource)
      .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
      .leftJoinLateral(versionAgg, sql`true`)
      .where(
        and(
          eq(resource.id, id),
          inArray(resource.state, states),
          inArray(packageTable.state, RESOURCE_PARENT_STATES)
        )
      )
      .limit(1)

    if (!row) {
      throw new NotFoundError('Resource', id)
    }

    const pkg = {
      state: row.pkgState,
      private: row.pkgPrivate,
      ownerOrg: row.pkgOwnerOrg,
      creatorUserId: row.pkgCreatorUserId,
      name: row.pkgName,
      title: row.pkgTitle,
    }

    const { url, urlType, format } = row.resource
    const framedUrl =
      row.framable && !urlType && isHtmlFormat(format) && url?.startsWith('https:') ? url : null

    // Draft resources (incl. download/preview, ADR-017/039): draft editors only
    if (row.pkgState === 'draft') {
      if (!(await hasDraftAccess(this.db, pkg, viewer))) {
        throw new NotFoundError('Resource', id)
      }
      return { resource: row.resource, pkg, framedUrl }
    }

    if (row.pkgPrivate && !(await hasOrgMembership(this.db, row.pkgOwnerOrg, viewer))) {
      throw new NotFoundError('Resource', id)
    }

    return { resource: row.resource, pkg, framedUrl }
  }

  /** Which of `ids` are active resources of active datasets `viewer` may see —
   *  checked in the database, for ids a caller supplies or an index returned */
  async readableIds(ids: string[], viewer: AuthUser | undefined): Promise<Set<string>> {
    const valid = ids.filter(isUuid)
    if (valid.length === 0) return new Set()
    const rows = await this.db
      .select({ id: resource.id })
      .from(resource)
      .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
      .where(
        and(
          inArray(resource.id, valid),
          eq(resource.state, 'active'),
          eq(packageTable.state, 'active'),
          await packageVisibilitySql(this.db, viewer)
        )
      )
    return new Set(rows.map((r) => r.id))
  }

  /**
   * Get distinct non-empty formats across active resources the viewer may see.
   * Joins the parent package so draft-only formats never leak (ADR-039), and
   * restricts it with packageVisibilitySql so formats used only by private
   * datasets stay invisible too.
   */
  async getDistinctFormats(viewer?: AuthUser): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ format: resource.format })
      .from(resource)
      .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
      .where(
        and(
          eq(resource.state, 'active'),
          eq(packageTable.state, 'active'),
          await packageVisibilitySql(this.db, viewer),
          sql`${resource.format} IS NOT NULL AND ${resource.format} != ''`
        )
      )
      .orderBy(resource.format)

    return rows.map((r) => r.format!).filter(Boolean)
  }

  /**
   * Serialize per-package position writes for the whole transaction:
   * create()'s MAX + 1 assignment and reorder()'s in-place renumbering
   * race under READ COMMITTED without it
   */
  private async lockResourcePositions(tx: Pick<Database, 'execute'>, packageId: string) {
    await lockInTransaction(tx, RESOURCE_POSITION_LOCK, packageId)
  }

  /** Reject an arrangement in which one section name would head two runs (ADR-050). */
  private assertUnsplit(labels: (string | null)[]) {
    const split = splitSection(labels)
    if (split) {
      throw new ValidationError(
        `Section "${split}" would appear in more than one place`,
        { section: split },
        'section-duplicated'
      )
    }
  }

  /** The package's active rows in order, as far as the arrangement is concerned. */
  private async activeSections(tx: Pick<Database, 'select'>, packageId: string) {
    return await tx
      .select({ id: resource.id, section: resource.section })
      .from(resource)
      .where(and(eq(resource.packageId, packageId), eq(resource.state, 'active')))
      .orderBy(resource.position)
  }

  /** The end of the package's list, refused where it is full. Exact: under the position lock. */
  private async nextPosition(tx: Pick<Database, 'select'>, packageId: string): Promise<number> {
    const [held] = await tx
      .select({
        maxPosition: sql<number>`COALESCE(MAX(${resource.position}), -1)`,
        active: sql`COUNT(*) FILTER (WHERE ${resource.state} = 'active')`.mapWith(Number),
      })
      .from(resource)
      .where(eq(resource.packageId, packageId))

    if ((held?.active ?? 0) >= MAX_ACTIVE_RESOURCES) {
      throw new ValidationError(
        `A dataset can hold at most ${MAX_ACTIVE_RESOURCES} resources`,
        { max: MAX_ACTIVE_RESOURCES },
        'too-many-resources'
      )
    }
    return (held?.maxPosition ?? -1) + 1
  }

  /**
   * Create a new resource
   * Automatically assigns position as max(position) + 1 within the package
   */
  async create(input: CreateResourceInput, actor: AuditActor) {
    return await this.db.transaction(async (tx) => {
      await this.lockResourcePositions(tx, input.packageId)

      // Verify package exists
      const [pkg] = await tx
        .select({ id: packageTable.id })
        .from(packageTable)
        .where(
          and(
            eq(packageTable.id, input.packageId),
            inArray(packageTable.state, RESOURCE_PARENT_STATES)
          )
        )
        .limit(1)

      if (!pkg) {
        throw new NotFoundError('Package', input.packageId)
      }

      const nextPosition = await this.nextPosition(tx, input.packageId)
      if (input.section) {
        const rows = await this.activeSections(tx, input.packageId)
        this.assertUnsplit([...rows.map((r) => r.section), input.section])
      }

      // Create resource
      const [newResource] = await tx
        .insert(resource)
        .values(this.toRow(input.packageId, input, nextPosition))
        .returning(publicResourceColumns)
      await this.audit(tx, actor, 'create', newResource)

      return newResource
    })
  }

  /**
   * Create a package's resources with it, in request order.
   *
   * One statement, on the caller's transaction: the package is new, so there
   * is no arrangement to lock or read and nothing for a position to follow —
   * the index is the position, and the section check runs once over the list.
   * The package's own audit row names them.
   */
  async createMany(
    tx: Transaction,
    packageId: string,
    items: Omit<CreateResourceInput, 'packageId'>[]
  ) {
    if (items.length === 0) return []
    this.assertUnsplit(items.map((item) => item.section ?? null))
    return await tx
      .insert(resource)
      .values(items.map((item, position) => this.toRow(packageId, item, position)))
      .returning(publicResourceColumns)
  }

  /** The row a create writes — one place for a column to be added. */
  private toRow(
    packageId: string,
    item: Omit<CreateResourceInput, 'packageId'>,
    position: number
  ): PgInsertValue<typeof resource> {
    return {
      packageId,
      url: item.url,
      urlType: item.urlType,
      name: item.name,
      description: item.description,
      format: item.format ? normalizeFormat(item.format) : undefined,
      mimetype: item.mimetype,
      position,
      resourceType: item.resourceType,
      section: item.section,
      extras: item.extras ?? {},
      state: 'active',
      // Its document is written after the commit, under the sync's lock like
      // every other (see `update`)
      docSyncDueAt: sql`NOW()`,
      embeddingDueAt: sql`NOW()`,
    }
  }

  /**
   * Update resource
   */
  /**
   * Returns the row as written and the row it had just before — read under
   * the row's lock in the same transaction, so the caller's "did the source
   * change" is about this write. A read taken earlier can be from before another
   * save landed: then a save that puts the source back looks like no change,
   * and the run the new source needs is never queued (ADR-072 decision 6).
   */
  async update(id: string, input: UpdateResourceInput, actor: AuditActor) {
    const url = input.url ?? null
    const urlType = input.urlType ?? null
    // The health columns describe the URL they were recorded against, so they
    // do not survive it changing (see their declaration in `@kukan/db`).
    const urlChanged = sql`(${resource.url} IS DISTINCT FROM ${url} OR ${resource.urlType} IS DISTINCT FROM ${urlType})`
    const name = input.name ?? null
    const description = input.description ?? null
    // What the vector is built from, of what this write can change
    const textChanged = or(
      sql`${resource.name} IS DISTINCT FROM ${name}`,
      sql`${resource.description} IS DISTINCT FROM ${description}`,
      input.section !== undefined
        ? sql`${resource.section} IS DISTINCT FROM ${input.section}`
        : undefined
    )!

    const write = async (db: Pick<Database, 'update'>) => {
      const [updated] = await db
        .update(resource)
        .set({
          url,
          urlType,
          healthStatus: sql`CASE WHEN ${urlChanged} THEN 'unknown' ELSE ${resource.healthStatus} END`,
          healthCheckedAt: sql`CASE WHEN ${urlChanged} THEN NULL ELSE ${resource.healthCheckedAt} END`,
          healthCheckState: sql`CASE WHEN ${urlChanged} THEN '{}'::jsonb ELSE ${resource.healthCheckState} END`,
          name,
          description,
          format: input.format ? normalizeFormat(input.format) : null,
          mimetype: input.mimetype ?? null,
          resourceType: input.resourceType ?? null,
          extras: input.extras ?? {},
          // Absent keeps the label: it is arranged from the reorder side (ADR-050)
          ...(input.section !== undefined && { section: input.section }),
          // size/hash are absent on purpose: they are system-managed
          // (measured or produced by the pipeline) and left untouched. Writing
          // back the values read above would be a read-modify-write that reverts
          // whatever the worker or the health check recorded in between — and an
          // edit that leaves the source and format alone runs nothing (ADR-072),
          // so a stale hash would persist.
          updated: sql`NOW()`,
          // The search document is written by the route straight after, but a
          // sync that read this row before the edit can land after that write
          // and put the old document back. Marked here, that sync's clear
          // misses and the next one writes this (ADR-053 §9.3).
          docSyncDueAt: sql`NOW()`,
          embeddingDueAt: embeddingDueIf(textChanged),
        })
        .where(eq(resource.id, id))
        .returning(publicResourceColumns)
      if (!updated) throw new NotFoundError('Resource', id)
      return updated
    }

    const previousRow = async (tx: Pick<Database, 'select'>) => {
      const [row] = await tx
        .select(publicResourceColumns)
        .from(resource)
        .where(eq(resource.id, id))
        .for('update')
      if (!row) throw new NotFoundError('Resource', id)
      return row
    }

    // A new label — or none, which can cut a run in two just as well — is
    // checked under the package's position lock, the lock every other writer of
    // the arrangement takes, so a concurrent reorder cannot slip a second run of
    // the name in between the check and the write. The row is locked after it,
    // in the order the reorder takes them.
    const section = input.section
    return await this.db.transaction(async (tx) => {
      if (section !== undefined) {
        const [row] = await tx
          .select({ packageId: resource.packageId })
          .from(resource)
          .where(eq(resource.id, id))
          .limit(1)
        if (!row) throw new NotFoundError('Resource', id)
        await this.lockResourcePositions(tx, row.packageId)
        const rows = await this.activeSections(tx, row.packageId)
        this.assertUnsplit(rows.map((r) => (r.id === id ? section : r.section)))
      }
      const previous = await previousRow(tx)
      const updated = await write(tx)
      const fields = changedFields(previous, updated, UPDATABLE_KEYS)
      if (fields.length > 0) await this.audit(tx, actor, 'update', updated, { fields })
      return { updated, previous }
    })
  }

  /**
   * Reorder resources within a package, and relabel the sections that same
   * arrangement changed (ADR-050).
   * Requires the complete list of active resource IDs in the desired order.
   */
  async reorder(
    packageId: string,
    resourceIds: string[],
    sections: ResourceSectionAssignment[] | undefined,
    actor: AuditActor
  ) {
    return await this.db.transaction(async (tx) => {
      await this.lockResourcePositions(tx, packageId)

      const existing = await this.activeSections(tx, packageId)

      const existingIds = new Set(existing.map((r) => r.id))
      // One rule for every id-bearing field: every active resource, once, and nothing else
      const assertCoversActive = (ids: readonly string[], what: string) => {
        if (ids.length !== existingIds.size || new Set(ids).size !== ids.length) {
          throw new ValidationError(
            `${what} must contain all active resource IDs with no duplicates`
          )
        }
        for (const id of ids) {
          if (!existingIds.has(id)) {
            throw new ValidationError(`Resource ${id} does not belong to this package`)
          }
        }
      }
      assertCoversActive(resourceIds, 'resource_ids')
      // Labels come for every resource or not at all, so the later save wins whole (ADR-050)
      if (sections)
        assertCoversActive(
          sections.map((s) => s.resourceId),
          'sections'
        )
      const sectionOf = sections && new Map(sections.map((s) => [s.resourceId, s.section]))
      // The order alone can cut a run in two, so the stored labels are checked in it as well
      const labelOf = sectionOf ?? new Map(existing.map((r) => [r.id, r.section]))
      this.assertUnsplit(resourceIds.map((id) => labelOf.get(id) ?? null))

      const sectionNow = new Map(existing.map((r) => [r.id, r.section ?? null]))
      let relabelledAny = false
      for (let i = 0; i < resourceIds.length; i++) {
        const id = resourceIds[i]
        const section = sectionOf && (sectionOf.get(id) ?? null)
        // A label is in the search document and the vector, the position in
        // neither — so only a label that moved leaves them stale (see `update`)
        const relabelled = sectionOf !== undefined && section !== sectionNow.get(id)
        relabelledAny ||= relabelled
        await tx
          .update(resource)
          .set({
            position: i,
            ...(sectionOf && { section }),
            ...(relabelled && { docSyncDueAt: sql`NOW()`, embeddingDueAt: sql`NOW()` }),
            updated: sql`NOW()`,
          })
          .where(eq(resource.id, id))
      }
      const fields = [
        ...(existing.some((r, i) => r.id !== resourceIds[i]) ? ['resourceOrder'] : []),
        ...(relabelledAny ? ['resourceSections'] : []),
      ]
      if (fields.length > 0) {
        await writeAudit(tx, actor, {
          entityType: 'package',
          entityId: packageId,
          action: 'update',
          changes: { fields },
        })
      }

      return await tx
        .select(publicResourceColumns)
        .from(resource)
        .where(and(eq(resource.packageId, packageId), eq(resource.state, 'active')))
        .orderBy(resource.position)
    })
  }

  /**
   * Put a resource in its dataset's trash: off the list and the site, with its
   * content kept for {@link restore} until {@link purge} erases it. The log
   * takes the id only: its name is looked up, and kept once it is purged.
   */
  async delete(id: string, actor: AuditActor) {
    const existing = await this.getById(id)

    return this.db.transaction(async (tx) => {
      const [deleted] = await tx
        .update(resource)
        .set({
          state: 'deleted',
          deletedAt: sql`NOW()`,
          updated: sql`NOW()`,
          // The route removes the document, but a sync that read the row while it
          // was active can write it back; marked, the next sync removes it again
          docSyncDueAt: sql`NOW()`,
          // And the content chunks, which the route removes too and nothing would
          // remove again if it failed: the content sweep does
          contentIndexDueAt: sql`NOW()`,
          // Raised afresh, as `CONTENT_INDEX_RAISED` does
          contentIndexSweeps: 0,
        })
        .where(and(eq(resource.id, existing.id), eq(resource.state, 'active')))
        .returning(publicResourceColumns)
      if (!deleted) throw new NotFoundError('Resource', id)
      await this.audit(tx, actor, 'delete', deleted)
      return deleted
    })
  }

  private audit(
    tx: Transaction,
    actor: AuditActor,
    action: 'create' | 'update' | 'delete' | 'restore' | 'purge',
    { id, packageId }: { id: string; packageId: string },
    changes: { fields?: string[]; purgedName?: string | null } = {}
  ) {
    return writeAudit(tx, actor, {
      entityType: 'resource',
      entityId: id,
      action,
      changes: { packageId, ...changes },
    })
  }

  /** What a dataset's trash holds, the latest deleted first */
  async listDeleted(packageId: string) {
    return this.db
      .select({
        id: resource.id,
        name: resource.name,
        url: resource.url,
        format: resource.format,
        deletedAt: resource.deletedAt,
      })
      .from(resource)
      .where(and(eq(resource.packageId, packageId), eq(resource.state, 'deleted')))
      .orderBy(sql`${resource.deletedAt} DESC NULLS LAST`, resource.id)
  }

  /**
   * Take a resource out of the trash, to the end of its dataset's list: the
   * list may have been rearranged since. Its section goes with it unless that
   * would head a second run of the name (ADR-050).
   *
   * Idempotent, as the package's restore is and for the same reason: the
   * caller's rebuild runs after the commit, and the same request retries it.
   */
  async restore(id: string, actor: AuditActor) {
    return this.db.transaction(async (tx) => {
      const [found] = await tx
        .select({ packageId: resource.packageId })
        .from(resource)
        .where(eq(resource.id, id))
        .limit(1)
      if (!found) throw new NotFoundError('Resource', id)
      const { packageId } = found
      await this.lockResourcePositions(tx, packageId)
      const [row] = await tx
        .select({ state: resource.state, section: resource.section })
        .from(resource)
        .where(and(eq(resource.id, id), inArray(resource.state, ['deleted', 'active'])))
        .for('update')
      if (!row) throw new NotFoundError('Resource', id)

      const marks = { docSyncDueAt: sql`NOW()`, embeddingDueAt: sql`NOW()` }
      if (row.state === 'active') {
        const [marked] = await tx
          .update(resource)
          .set(marks)
          .where(eq(resource.id, id))
          .returning(publicResourceColumns)
        return marked!
      }

      const position = await this.nextPosition(tx, packageId)
      const labels = (await this.activeSections(tx, packageId)).map((r) => r.section)
      const [restored] = await tx
        .update(resource)
        .set({
          ...marks,
          state: 'active',
          deletedAt: null,
          position,
          ...(splitSection([...labels, row.section]) && { section: null }),
          updated: sql`NOW()`,
        })
        .where(eq(resource.id, id))
        .returning(publicResourceColumns)
      await this.audit(tx, actor, 'restore', restored!)
      return restored!
    })
  }

  /**
   * Erase a resource in the trash for good: out of the trash at once, and
   * erased by the job queued with it (`purgeDeletedResource`).
   */
  async purge(id: string, { actor, queue }: { actor: AuditActor; queue: JobQueue }) {
    return queue.transaction(this.db, async (tx) => {
      const [row] = await tx
        .update(resource)
        .set({ state: 'purging', updated: sql`NOW()` })
        .where(and(eq(resource.id, id), eq(resource.state, 'deleted')))
        .returning({
          id: resource.id,
          packageId: resource.packageId,
          state: resource.state,
          name: resource.name,
          url: resource.url,
        })
      if (!row) throw new NotFoundError('Resource', id)
      const { name, url, ...purging } = row
      await this.audit(tx, actor, 'purge', purging, purgedName({ name, url }))
      await queue.enqueue(
        PURGE_RESOURCE_JOB_TYPE,
        // As the database spells it: the keys and documents are matched by it
        { resourceId: purging.id },
        { tx, priority: 'high', delaySeconds: PURGE_RESOURCE_DELAY_S }
      )
      return purging
    })
  }

  /**
   * Prepare a resource for file upload (new or replacement).
   *
   * Returns the key the caller must upload to.
   *
   * Mints the key the new bytes go to and holds it in `pending_storage_key`
   * rather than moving the live pointer (ADR-043): until the upload actually
   * lands, the resource still has its previous content, and an upload the user
   * abandons must leave it serving — and describing — exactly that. `hash` and
   * `size` therefore keep describing the live object too.
   *
   * A key minted by an earlier call to this endpoint is parked: the client may
   * have written to it before asking for another URL, and nothing points at it
   * once this one replaces it. The key parked is the one the row actually held,
   * read under the row lock in the same statement — a value read beforehand can
   * be stale by the time the update lands, which would leave a concurrent
   * caller's key referenced by nothing and parked by no one.
   *
   * `presigned`: the key goes out in an upload URL, so it is one nothing is
   * served from ({@link completeUpload} copies the object off). Otherwise the
   * server writes the object and publishes it as it lies.
   */
  async prepareForUpload(
    id: string,
    input: { filename: string; contentType: string; format?: string; presigned?: boolean },
    existing?: Awaited<ReturnType<ResourceService['getById']>>
  ) {
    existing ??= await this.getById(id)
    const format =
      (input.format ? normalizeFormat(input.format) : undefined) ||
      detectFormat(input.filename) ||
      existing.format
    const newKey = input.presigned ? getUploadKey : getStorageKey
    const pendingKey = newKey(existing.packageId, existing.id, randomUUID())
    const pendingMetadata: PendingResourceMetadata = {
      url: input.filename,
      urlType: 'upload',
      name: existing.name || input.filename,
      format: format ?? null,
      mimetype: input.contentType,
    }

    const result = await this.db.execute(sql`
      WITH before AS (
        SELECT id, pending_storage_key
        FROM resource
        WHERE id = ${id}::uuid
        FOR UPDATE
      ),
      updated AS (
        UPDATE resource r
        SET pending_storage_key = ${pendingKey}::text,
            pending_storage_key_at = NOW(),
            pending_metadata = ${JSON.stringify(pendingMetadata)}::jsonb,
            updated = NOW()
        FROM before b
        WHERE r.id = b.id
        RETURNING b.pending_storage_key AS previous_key
      ),
      -- Its URL may still be writing it (see UPLOAD_PARKED_UNTIL).
      parked AS (
        INSERT INTO orphaned_object (key, expires_at)
        SELECT previous_key, ${UPLOAD_PARKED_UNTIL} FROM updated
        WHERE previous_key IS NOT NULL
        ON CONFLICT (key) DO NOTHING
      )
      SELECT count(*)::int AS updated FROM updated
    `)

    if ((result.rows[0] as { updated: number } | undefined)?.updated !== 1) {
      throw new NotFoundError('Resource', id)
    }

    // Declaring a replacement stops whatever is processing the content being
    // replaced (ADR-044 §4). Uploads do not take the claim, so without this
    // whether a run notices it was overtaken depends on where it happens to be
    // — and a run that does not notice goes on feeding the content the user is
    // retracting into the search index. The content itself is left alone;
    // reverting it is a separate choice.
    await cancelResourceRun(this.db, id)

    return pendingKey
  }

  /**
   * Publish the uploaded object as the resource's content (ADR-043).
   *
   * The pointer moves and the key it replaced is parked in one statement, so
   * the row can never name an object that is already being deleted. `hash` is
   * cleared rather than taken from the caller: the worker measures the stored
   * bytes, and version create records what it measured.
   *
   * Except an object a version names, as in {@link publishLiveContent}: live
   * points straight at the object its version was made from (ADR-043 §1), so
   * the key an upload replaces is usually the current version's own file.
   *
   * `expectedPendingKey` is the key the caller uploaded to. Promoting whatever
   * happens to be pending would publish a key a concurrent `prepareForUpload`
   * minted — an object nobody has written yet — and describe it with the size
   * measured from a different one.
   *
   * `key` is the object the resource will serve: the pending one itself when
   * the server wrote it, or {@link completeUpload}'s copy of it. A pending key
   * that is not published is parked here, in the same statement as the move,
   * and the published key's write-ahead record is released once the row names
   * it (ADR-045).
   *
   * With `scanQueue`, null where uploads are not scanned for malware, the file is
   * held back and its scan queued with the move (ADR-088).
   *
   * @returns whether the move applied — false when that key is no longer the
   *   pending one: a duplicate `upload-complete`, or an upload a newer one
   *   replaced. Either way the live object must not be re-parked.
   */
  async promoteUpload(
    id: string,
    expectedPendingKey: string,
    input: { size: number; key: string },
    actor: AuditActor,
    scanQueue: JobQueue | null
  ): Promise<boolean> {
    const { key } = input
    const copied = key !== expectedPendingKey
    const promotion = sql`
      WITH before AS (
        SELECT id, storage_key, pending_storage_key, pending_metadata
        FROM resource
        WHERE id = ${id}::uuid AND state = 'active'
          AND pending_storage_key = ${expectedPendingKey}::text
        FOR UPDATE
      ),
      promoted AS (
        UPDATE resource r
        SET storage_key = ${key}::text,
            pending_storage_key = NULL,
            pending_storage_key_at = NULL,
            -- The replacement's name and type land with its bytes, so the row
            -- never describes content it is not serving.
            url = COALESCE(b.pending_metadata ->> 'url', r.url),
            url_type = COALESCE(b.pending_metadata ->> 'urlType', r.url_type),
            name = COALESCE(b.pending_metadata ->> 'name', r.name),
            format = CASE WHEN b.pending_metadata IS NULL THEN r.format
                          ELSE b.pending_metadata ->> 'format' END,
            mimetype = COALESCE(b.pending_metadata ->> 'mimetype', r.mimetype),
            pending_metadata = NULL,
            -- The URL the checker's verdict was about is gone: this row now
            -- serves an upload, which it never checks.
            health_status = 'unknown',
            health_checked_at = NULL,
            health_check_state = '{}'::jsonb,
            size = ${input.size}::bigint,
            hash = NULL,
            -- The live pointer's other writer, so it mints a generation too.
            content_revision = gen_random_uuid(),
            -- The name and format are in the search document (see update)
            doc_sync_due_at = NOW(),
            -- The name is in the vector, the format is not
            embedding_due_at = CASE WHEN COALESCE(b.pending_metadata ->> 'name', r.name) IS DISTINCT FROM r.name
                               THEN NOW() ELSE r.embedding_due_at END,
            updated = NOW()
        FROM before b
        WHERE r.id = b.id
        RETURNING b.storage_key AS previous_key, r.package_id
      ),
      parked AS (
        INSERT INTO orphaned_object (key, expires_at)
        SELECT previous_key, ${PARKED_UNTIL} FROM promoted
        WHERE previous_key IS NOT NULL
          -- A version's object is not garbage (see above).
          AND NOT ${ownedByVersion(sql`promoted.previous_key`)}
        ON CONFLICT (key) DO NOTHING
      ),
      -- The pending object, when the row does not serve it: no version names
      -- it, and its URL may still be writing it.
      parked_pending AS (
        INSERT INTO orphaned_object (key, expires_at)
        SELECT ${expectedPendingKey}::text, ${UPLOAD_PARKED_UNTIL} FROM promoted
        WHERE ${copied}::boolean
        ON CONFLICT (key) DO NOTHING
      ),
      -- The write-ahead record of the published object has done its job (ADR-045).
      released AS (
        DELETE FROM orphaned_object o USING promoted WHERE o.key = ${key}::text
      )
      SELECT package_id AS "packageId" FROM promoted
    `

    const promote = async (tx: Transaction) => {
      const { rows } = await tx.execute<{ packageId: string }>(promotion)
      if (rows.length === 0) return false
      await this.audit(tx, actor, 'update', { id, ...rows[0] }, { fields: ['file'] })
      if (scanQueue) await holdForScan(tx, scanQueue, { resourceId: id, storageKey: key })
      return true
    }
    return scanQueue ? scanQueue.transaction(this.db, promote) : this.db.transaction(promote)
  }

  /**
   * Publish a presigned upload as the resource's content (ADR-043).
   *
   * The object the URL wrote is never published as it lies. The URL stays
   * valid after this call, and a version takes the live object as its own
   * rather than copying it (ADR-043 §1), so publishing the pending key would
   * let the client rewrite a settled version's bytes for as long as the
   * signature lasts. The bytes go to a key only this call names — recorded
   * before the copy (ADR-045), so a promotion that loses, or a crash here,
   * leaves the copy to the sweep — and the pending key is parked by the move.
   *
   * The size comes from storage, never from the client, and is measured from
   * the copy: a PUT that lands between a measurement of the pending object and
   * the copy is what the copy holds. Rejecting removes the objects, never the
   * content the resource is still serving.
   *
   * @returns whether the copy became the live content — false when the key
   *   the client uploaded to is no longer the pending one.
   */
  async completeUpload(
    id: string,
    storage: Pick<StorageAdapter, 'head' | 'copy' | 'delete' | 'deleteMany'>,
    actor: AuditActor,
    existing: Awaited<ReturnType<ResourceService['getById']>>,
    scanQueue: JobQueue | null
  ): Promise<boolean> {
    const pendingKey = existing.pendingStorageKey
    if (!pendingKey) {
      throw new ValidationError(
        'No upload is pending for this resource',
        undefined,
        'upload-not-pending'
      )
    }
    // Asked before the copy, so an object over the cap is not copied first
    const head = await storage.head(pendingKey)
    if (!head) throw new ValidationError(UPLOAD_OBJECT_MISSING)
    if (head.size > MAX_UPLOAD_SIZE) {
      await storage.delete(pendingKey)
      throw new PayloadTooLargeError(UPLOAD_TOO_LARGE)
    }

    const key = getStorageKey(existing.packageId, existing.id, randomUUID())
    try {
      await copyObject(this.db, storage, pendingKey, key)
    } catch (err) {
      if (isGone(err)) throw new ValidationError(UPLOAD_OBJECT_MISSING)
      throw err
    }
    const copied = await storage.head(key)
    if (!copied) throw new ValidationError(UPLOAD_OBJECT_MISSING)
    if (copied.size > MAX_UPLOAD_SIZE) {
      await storage.deleteMany([key, pendingKey])
      throw new PayloadTooLargeError(UPLOAD_TOO_LARGE)
    }
    return this.promoteUpload(id, pendingKey, { size: copied.size, key }, actor, scanQueue)
  }
}
