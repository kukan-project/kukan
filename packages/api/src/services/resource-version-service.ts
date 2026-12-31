/**
 * KUKAN Resource Version Service
 * Read + purge-claim logic for immutable canonical file versions (ADR-043, layer 1).
 * Purge *execution* (file deletion, state → purged) runs in the worker via executePurge.
 */

import { writeAudit, type AuditActor, type AuditSource } from './audit'
import { randomUUID } from 'node:crypto'
import { digestStream } from '@kukan/shared/hash-node'
import {
  eq,
  and,
  isNull,
  lt,
  count,
  countDistinct,
  desc,
  exists,
  inArray,
  ne,
  not,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import {
  resource,
  resourceVersion,
  resourcePipeline,
  schemaColumnNames,
  pipelineObjectKeys,
  clearPipelineObjectKeys,
  publicSummary,
} from '@kukan/db'
import {
  canIdentifyRows,
  ConflictError,
  frozenKeyFault,
  getStorageKey,
  keyColumnsOf,
  primaryKeyOf,
  canOverrideRole,
  canSettleColumn,
  roleOverridesOf,
  sameKeyColumns,
  sameColumnValues,
  sameSettledReads,
  settledTypesOf,
  readTypeOf,
  sameVersionIdentity,
  typeChangesOf,
  typeReviewChoicesFor,
  LAKE_INGEST_JOB_TYPE,
  PIPELINE_JOB_TYPE,
  PURGE_VERSION_JOB_TYPE,
  NotFoundError,
  ValidationError,
  MAX_PARQUET_SOURCE_SIZE,
  versionOrigin,
} from '@kukan/shared'
import type {
  ColumnSettings,
  ColumnSettingsView,
  KeyCheck,
  NoTableReason,
  ReadingProposal,
  PreviewUnusable,
  VersionIdentity,
  VersionOrigin,
  VersionState,
  VersionView,
  LakeIngestReason,
  TypeChange,
  TypeReview,
  TypeReviewChoice,
  ResourceSummaryMeta,
} from '@kukan/shared'
import type { LakeConfig } from '@kukan/lake'
import { keyFault, lakeStorageUrl } from '@kukan/lake'
import type { AuditAction, Logger, ResourceColumn, ResourceSchema } from '@kukan/shared'
import { createLogger } from '@kukan/shared'
import type { StorageAdapter } from '@kukan/storage-adapter'
import type { SearchAdapter } from '@kukan/search-adapter'
import { readyJobsFor, readyJobsMatching, requeueStranded, type JobQueue } from '@kukan/queue'
import {
  lakeLoadable,
  rebuildResourceLake,
  versionAlias,
  type LakeVersionReader,
} from './lake/lake-rebuild'
import { SERVING_STATES, servedVersions } from './served-version'
import { assertOriginalServed, copyScanHold } from './malware-scan-service'
import { copyVersionFileMetadata, deleteVersionFileMetadata } from './version-file-metadata'
import { clearLakeLeftovers } from './lake/lake-catalog'
import { embeddingDueIf } from './search/resource-embedding'
import {
  CLAIM_STALE_AFTER_MS,
  onRevision,
  staleClaim,
  stillHeld,
  withClaimFromRun,
  withResourceClaims,
  withResourceClaimsOrConflict,
  type ResourceClaim,
} from './pipeline/pipeline-claim'
import { leasePassed as leasePassedWithin } from './concurrency/lease'
import {
  copyObject,
  publishLiveContent,
  PARKED_UNTIL,
  ownedByVersion,
} from './pipeline/storage-pointer'
import {
  PipelineService,
  profiledColumns,
  schemaDescribesLiveContent,
} from './pipeline/pipeline-service'
import { scanBucket } from './query/lake-scan'
import type { Caller } from './query/duckdb-slot'
import { markContentIndexDue, markContentUnindexed } from './search/content-index-record'

/** The row creating a version adds, minus everything the table fills in. */
export interface CreatedVersion {
  resourceId: string
  version: number
  storageKey: string
  size: number
  hash: string
  origin: VersionOrigin
  /**
   * Null from the pipeline, which settles the version from its bytes alone and
   * interprets it afterwards (ADR-046). The backfill is the one caller with a
   * schema in hand: it is building v1 out of content that was already
   * interpreted, and carries that interpretation across.
   */
  schema: ResourceSchema | null
  /**
   * The version a revert named, for the one creator whose content comes from
   * inside the resource (ADR-044 §4). Omitted by the other two.
   */
  restoredFrom?: number | null
  /**
   * The format {@link schema} was produced under, when the schema comes from
   * another version's row.
   *
   * **A version is those bytes read that way** (ADR-046 §6), and this row takes
   * its own format off the resource as it stands. Carrying a schema across
   * those two is only right while the readings agree: a resource relabelled
   * since the schema was settled would otherwise record "today's format,
   * yesterday's columns", and relabelled to something non-tabular it also
   * leaves the layer-2 sweep, so nothing corrects it. Given, the schema is
   * written only where the formats match; omitted, it is written as passed.
   */
  schemaFormat?: string | null
}

/**
 * Record a created version, but only while `claim` still holds the resource
 * (ADR-044 §4).
 *
 * The one write creating a version makes that outlives its run. Everything else a run
 * produces is its own record, which the tracker already conditions on the
 * claim; this is a row the resource keeps, and a run that was stopped adding
 * one leaves the resource describing itself as half-done when it is not — the
 * step that would have reported the version is the same one the kill cut off.
 *
 * The row references the version's object once this lands, so the write-ahead
 * record goes with it (ADR-045 §4) — in this statement, like every other write
 * that comes to reference a key. Left to a second statement, a process that
 * died in between left a record for a key something already referenced; the
 * sweep repairs that, since it asks before deleting, but the repair is an hour
 * away and the rule reads better with no exceptions in it.
 *
 * The format is read off the resource here rather than passed in: it is the
 * condition this version's interpretation is made under (ADR-046), and a value
 * read before the insert can already be stale — nothing stops a metadata edit
 * while a run holds the claim.
 *
 * @returns false when the claim is gone. The caller has been displaced and
 *   should stop rather than carry on producing derivatives of this content.
 */
export async function insertVersionIfHeld(
  db: Pick<Database, 'execute'>,
  claim: ResourceClaim | null,
  v: CreatedVersion
): Promise<boolean> {
  const result = await db.execute(sql`
    WITH inserted AS (
      INSERT INTO resource_version (resource_id, version, storage_key, size, hash, origin, format,
                                    schema, restored_from, lake_key_columns, settled_types)
      SELECT ${v.resourceId}::uuid, ${v.version}, ${v.storageKey}::text, ${v.size}::bigint,
             ${v.hash}::text, ${v.origin}, r.format,
             ${
               'schemaFormat' in v
                 ? sql`CASE WHEN r.format IS NOT DISTINCT FROM ${v.schemaFormat}::varchar
                            THEN ${v.schema ? JSON.stringify(v.schema) : null}::jsonb END`
                 : sql`${v.schema ? JSON.stringify(v.schema) : null}::jsonb`
             },
             ${v.restoredFrom ?? null}::integer,
             r.column_settings -> 'primaryKey',
             r.column_settings -> 'types'
      FROM resource r
      WHERE r.id = ${v.resourceId}::uuid AND ${stillHeld(claim)}
      RETURNING id, storage_key
    ),
    released AS (
      DELETE FROM orphaned_object o USING inserted WHERE o.key = inserted.storage_key
    )
    SELECT id FROM inserted
  `)
  return result.rows.length > 0
}

/**
 * The resource as it stands right now, for the backfill to re-check before it
 * makes a v1 — whether anything has versioned it since the scan, and which
 * object it points at.
 *
 * Its own function so the emitted SQL can be pinned: the correlation is the
 * kind drizzle drops the qualifier from when it is written out by hand, and
 * this query is otherwise reachable only from inside a claimed,
 * storage-backed path.
 */
export function readBeforeFirstVersion(db: Database, resourceId: string) {
  return db
    .select({
      storageKey: resource.storageKey,
      versioned: exists(
        db.select({}).from(resourceVersion).where(eq(resourceVersion.resourceId, resource.id))
      ),
    })
    .from(resource)
    .where(eq(resource.id, resourceId))
    .limit(1)
}

/**
 * Whether some version already owns this object.
 *
 * A version owns the bytes it names: purging one deletes them, which is only
 * safe while nothing else is describing the same file (ADR-046 §3). Creating a
 * version therefore takes an object nothing owns, and copies one that is
 * already owned.
 *
 * That happens whenever live does not move between versions. An upload keeps
 * its key across runs, and a revert puts live back onto a version's own object
 * — so changing the interpretation of content that did not move would otherwise
 * file a second version against the first one's file.
 *
 * Tombstones do not own anything. A purged row keeps its key because the column
 * cannot be null, and the object it named is already gone.
 */
export async function objectAlreadyVersioned(
  db: Pick<Database, 'execute'>,
  key: string
): Promise<boolean> {
  const result = await db.execute(sql`SELECT ${ownedByVersion(sql`${key}::text`)} AS owned`)
  return (result.rows[0] as { owned: boolean } | undefined)?.owned === true
}

/**
 * Whether the version owning this object is on its way out.
 *
 * Not answerable with {@link objectAlreadyVersioned}: that one asks whether
 * anything owns the object, and its predicate counts a `purging` owner as an
 * owner — the opposite of the question here.
 *
 * Two callers, and they have to agree by construction, because both are asking
 * whether the bytes under this key are about to be destroyed. The version gate
 * asks before copying an object into a new version (copying content someone
 * asked to have destroyed files it under a number the purge does not
 * recognise), and a revert asks before answering that a resend is already where
 * it wanted to be.
 */
export async function objectOwnerIsPurging(
  db: Pick<Database | Transaction, 'select'>,
  key: string
): Promise<boolean> {
  const [owner] = await db
    .select({ id: resourceVersion.id })
    .from(resourceVersion)
    .where(and(eq(resourceVersion.storageKey, key), eq(resourceVersion.state, 'purging')))
    .limit(1)
  return owner !== undefined
}

/**
 * Record the interpretation of a version that is already created (ADR-046).
 *
 * The create no longer carries one. A version is settled from its bytes, and
 * what those bytes mean is worked out after — so a version with no schema is a
 * normal state rather than a failure, and one that stays that way can always be
 * interpreted again, because its file never changes.
 *
 * Under the claim for the same reason the insert is: this is a row the resource
 * keeps, and a run that has been displaced must not write onto it.
 *
 * @returns false when the claim is gone, or the version is not there.
 */
export async function setVersionSchemaIfHeld(
  db: Pick<Database, 'execute'>,
  claim: ResourceClaim | null,
  v: {
    resourceId: string
    version: number
    schema: ResourceSchema
    noTableReason: NoTableReason | null
    /** A workbook's every reason with the first (Excel-tables spec §8.3.1); null clears one an earlier reading left. */
    readingProposal: ReadingProposal | null
  }
): Promise<boolean> {
  // What needs review, against the version before that read to a table (§8.4).
  // Found here, where every reading of a version is written, and kept: the
  // list's dot reads it without comparing two schemas per version
  const changes = v.noTableReason
    ? null
    : await previousTableVersion(db, v.resourceId, v.version).then(
        (previous) =>
          typeChangesOf(
            v.schema,
            previous?.schema ?? null,
            Object.entries(previous?.typeReview?.choices ?? {}).flatMap(([column, choice]) =>
              choice === 'settle-previous' ? [column] : []
            )
          )?.map((change) =>
            change.kind === 'type' ? { ...change, against: previous?.version } : change
          ) ?? null
      )
  // Only by the first reading: a later one may compare with another version —
  // the one before purged — and the judgement made then is what stands
  const result = await db.execute(sql`
    UPDATE resource_version
    SET type_changes = CASE WHEN schema IS NULL
          THEN ${changes && JSON.stringify(changes)}::jsonb ELSE type_changes END,
        schema = ${JSON.stringify(v.schema)}::jsonb,
        no_table_reason = ${v.noTableReason}::varchar,
        reading_proposal = ${v.readingProposal ? JSON.stringify(v.readingProposal) : null}::jsonb,
        updated = NOW()
    WHERE resource_id = ${v.resourceId}::uuid
      AND version = ${v.version}
      AND ${stillHeld(claim)}
    RETURNING id
  `)
  return result.rows.length > 0
}

/** The newest active version below `version` that read to a table: its number, schema, and review. */
async function previousTableVersion(
  db: Pick<Database, 'execute'>,
  resourceId: string,
  version: number
): Promise<{ version: number; schema: ResourceSchema; typeReview: TypeReview | null } | null> {
  const before = await db.execute<{
    version: number
    schema: ResourceSchema
    type_review: TypeReview | null
  }>(sql`
    SELECT version, schema, type_review FROM resource_version
    WHERE resource_id = ${resourceId}::uuid AND version < ${version}
      AND state = 'active' AND schema IS NOT NULL AND no_table_reason IS NULL
    ORDER BY version DESC LIMIT 1
  `)
  const row = before.rows[0]
  return row ? { version: row.version, schema: row.schema, typeReview: row.type_review } : null
}

/**
 * What every rung of the ladder leaves behind (ADR-044 §4).
 *
 * Stopping, reverting and repairing all end the same way: some derivatives had
 * to go, and some work had to be queued to put them back. Answering in one
 * shape is what keeps the rule for reading it out of the client — otherwise it
 * has to remember which endpoint it called to know which field means done.
 *
 * The two halves never merge. Queueing a rebuild is not doing one, so `queued`
 * says a job is on its way and nothing more, while `cleared` says work actually
 * finished; folded together, a caller takes an enqueue for a repair.
 *
 * **Null is "nothing to do here", never a failure.** An emptied resource has
 * nothing to rebuild from, a resend has nothing left to clear — and both are
 * outcomes that stand. So one predicate covers the whole ladder:
 *
 * ```ts
 * const done = cleared !== false && queued !== false
 * ```
 */
export interface LadderOutcome {
  /** A job is on its way, or null when none was needed. */
  queued: boolean | null
  /** The derivatives are gone, or null when none needed to go. */
  cleared: boolean | null
}

/**
 * What a revert answers with, on top of the ladder's own halves.
 *
 * Two version numbers, because a revert now names one and creates another
 * (ADR-044 §4). `restored` is the destination the caller asked for and keeps
 * the meaning it has always had; `published` is the version carrying that
 * content forward, which did not exist before. Moving `restored` onto the new
 * number instead would leave the same response shape pointing at a different
 * version, with nothing for an older caller to notice.
 */
export interface RevertOutcome extends LadderOutcome {
  cancelled: boolean
  /** The version whose content is now live, as the caller named it. */
  restored: number | null
  /** The version issued to carry it, or null when nothing was issued. */
  published: number | null
}

/** What a purge needs to reach: layer 1, the search index, the queue, layer 2. */
interface PurgeDeps {
  storage: StorageAdapter
  search?: SearchAdapter
  queue: JobQueue
  lake?: LakeConfig
  /** Reads a version's table again, for the rebuild a purge of a tabular version is (ADR-067) */
  readVersion?: LakeVersionReader
}

/**
 * Bounded concurrency for the one-time migration's units of work.
 *
 * A migration is background work: it shares the worker's connection pool
 * (`WORKER_DB_POOL_MAX`) and its object store with the jobs running beside it,
 * the crons and the health check, and none of them should wait on it. No longer a
 * pool reservation — since the version lock went (ADR-044 §5) a unit holds a
 * connection only for each statement, not across the object it measures.
 */
const MIGRATION_CONCURRENCY = 2

/**
 * The interpretation the pipeline recorded, as the row holds it.
 *
 * A function, though it takes nothing and the fragment it builds is immutable:
 * as a `const` it reads `resourcePipeline` while this module is being imported,
 * and a unit test that mocks `@kukan/db` without that table then fails on the
 * import rather than on anything it meant to exercise.
 */
function pipelineSchema() {
  return sql<ResourceSchema | null>`${resourcePipeline.metadata} -> 'schema'`
}

/**
 * The number the next version of this resource takes.
 *
 * Counted across **all** rows, tombstones included: a purged version keeps its
 * number, and reusing it collides on the unique index. Read inside the caller's
 * transaction, which is what makes it good by the time the insert lands — the
 * resource claim keeps other writers off, and the two callers here hold one.
 */
async function nextVersionNumber(tx: Transaction, resourceId: string): Promise<number> {
  const [maxRow] = await tx
    .select({ version: resourceVersion.version })
    .from(resourceVersion)
    .where(eq(resourceVersion.resourceId, resourceId))
    .orderBy(desc(resourceVersion.version))
    .limit(1)
  return (maxRow?.version ?? 0) + 1
}

/**
 * Versions the revert before ADR-044 §4 stepped off, in one place.
 *
 * The count, the scan and the flip all ask for them, and the count is what the
 * dashboard reads: let it drift from the scan and the migration reports itself
 * finished with rows still to convert.
 */
function setAside() {
  return eq(resourceVersion.state, 'superseded')
}

// A migration copying the schema unchecked would pin an older content's
// columns onto a version of different bytes — worse where the stale value is
// a schema with no columns: the layer-2 sweep passes over those for good
// (`pendingLakeIngestQuery`), so the version would never be loaded and
// nothing would say why. Unproven, a migration writes no schema and leaves it
// to the ordinary re-interpretation, which is a path that exists.
// The check itself lives with the pipeline reads: `schemaDescribesLiveContent`
// (pipeline-service), shared with the queryable predicate (ADR-032).

/**
 * Versions that layer 2 has not loaded yet (ADR-043 layer 2, ADR-046).
 *
 * A version is outstanding when it is an active version of an active resource
 * with no snapshot. The rest is `lakeLoadable`, the rule a rebuild loads by, and
 * is about not queueing work that can never succeed:
 *
 * - a format an interpretation makes no table from, and a file too large for
 *   one, or every PDF and oversized CSV would sit here and be re-enqueued every
 *   hour for good. The version's format, not the resource's: relabelling a
 *   resource must not make bytes that were settled as a PDF eligible to be read
 *   as a table.
 *
 *   Both are re-read every pass rather than recorded on the row, and that is the
 *   point for the size: it is a cap, not a property of the bytes, so raising it
 *   makes what it excluded eligible again for free. Recorded as an empty schema
 *   instead, a version settled under the old cap would stay settled, and moving
 *   the cap would need an `UPDATE` nobody would think to run. The interpretation
 *   refuses over-cap versions too (ADR-046) — that is what makes both callers
 *   give one answer, not a second gate this one has to agree with
 * - a version already interpreted to nothing — an empty CSV has no table to
 *   load and never will, and its schema says so (ADR-046). Absent, rather than
 *   empty, means nothing has interpreted it yet
 * - a version the ingest has already refused over its key (`lake_ingest_reason`,
 *   spec §6.6). The reasons are the answer to reading the content, not a
 *   predicate over the row — a composite key's uniqueness is not in the frozen
 *   schema — so the refusal is recorded where this can see it. Written once and
 *   never cleared: the same bytes under the same key reach the same answer, and
 *   changing the key makes a version of its own for this to pick up
 *
 * What it replaces is two disjoint branches over `lake_source_key` and the
 * resource's current preview, plus a proof that the preview described *that*
 * version: the preview was mutable and outlived the run that made it, so
 * pointing layer 2 at it meant establishing which content it held. Reading the
 * version file needs none of that.
 *
 * A version a newer one has overtaken stays outstanding. Its ingest does not
 * load it on top of the newer one: the resource is rebuilt from layer 1 with
 * every version in order (`lakeNeedsRebuild`, ADR-067 §6).
 *
 * Re-evaluated by the ingest under the resource's claim, so a version loaded
 * between a scan and the attempt is refused there.
 *
 * @param only - narrow to one version, for the handler's own pre-check.
 */
function pendingLakeIngestQuery(only?: { resourceId: string; version?: number }) {
  const forVersion =
    only === undefined
      ? sql``
      : sql`
    AND rv.resource_id = ${only.resourceId}::uuid${
      only.version === undefined ? sql`` : sql` AND rv.version = ${only.version}`
    }`
  const rv = versionAlias('rv')
  // Interpolated at the end of a line, not on one of its own: empty, a line of
  // its own leaves the indentation behind as trailing whitespace in the SQL
  // this pins.
  return sql`
  SELECT rv.resource_id AS "resourceId", rv.version, rv.storage_key AS "storageKey", rv.size,
         rv.format, rv.lake_ingest_queued_at AS "queuedAt"
  FROM ${resourceVersion} rv
  JOIN resource r ON r.id = rv.resource_id
  WHERE r.state = 'active'${forVersion}
    AND rv.lake_snapshot_id IS NULL
    AND ${lakeLoadable(rv)}
`
}

/**
 * The version file to interpret, or null when this version is not outstanding.
 *
 * The same predicate the sweep uses, narrowed to one version — not a second
 * opinion. Asked by the handler before it reads anything: every worker task
 * runs the hourly sweep, so the same version arrives several times over, and
 * all but one of those would otherwise download and interpret up to 100MB to
 * find out the work was already done.
 */
export async function pendingLakeVersionSource(
  db: Pick<Database, 'execute'>,
  row: { resourceId: string; version: number }
): Promise<{
  storageKey: string
  format: string
  size: number
  settledTypes: Record<string, string> | null
  schema: ResourceSchema | null
  previousSchema: ResourceSchema | null
} | null> {
  const result = await db.execute(pendingLakeIngestQuery(row))
  const [found] = result.rows as unknown as { storageKey: string; format: string; size: number }[]
  if (!found) return null
  // Apart from the sweep's query, which lists every outstanding version and has
  // no use for a schema apiece: what the version is read again with (ii-c §8.3)
  const reading = await db.execute(sql`
    SELECT settled_types AS "settledTypes", schema FROM ${resourceVersion}
    WHERE resource_id = ${row.resourceId}::uuid AND version = ${row.version}
  `)
  const [read] = reading.rows as unknown as {
    settledTypes: Record<string, string> | null
    schema: ResourceSchema | null
  }[]
  const settledTypes = read?.settledTypes ?? null
  const schema = read?.schema ?? null
  // Read for the first time: what the newest version below that was read to a
  // table decided, as the pipeline's first reading falls back on
  let previousSchema: ResourceSchema | null = null
  if (settledTypes && !schema) {
    previousSchema = (await previousTableVersion(db, row.resourceId, row.version))?.schema ?? null
  }
  return { ...found, settledTypes, schema, previousSchema }
}

/**
 * How many counted failures a version's load may have before it is given up
 * on (`lake_ingest_reason = 'ingest-failed'`, spec §6.6.1).
 *
 * Counted by the handler that failed, at most once per {@link
 * LAKE_INGEST_LEASE_MS}: the pipeline's own retry lands seconds after the
 * failure it retries, and every throw counted would spend two of these at
 * once — three within the hour if the sweep followed — so a fault of minutes
 * would end in a terminal state. Spaced, the count reaches this only through a
 * fault that has held across that many sweeps. Not counted by the sweep
 * either: a hand-out is not an attempt while a backlog holds the message,
 * and a queue measured hours deep would give up on versions nothing had run.
 */
export const LAKE_INGEST_FAILURE_LIMIT = 3

/**
 * How long a version handed out by the sweep is left to whoever took it —
 * and the shortest gap between two failures that both count.
 *
 * Under the hour between sweeps (`LAKE_INGEST_SWEEP_CRON` in the worker), so
 * the next one sees an unfinished version again; long enough that a sweep on
 * another task the same minute does not. The lease is a row, not a lock: every
 * worker task schedules the sweep, and a lock held only while enqueuing lets a
 * task that starts a second later hand the same rows out again.
 */
export const LAKE_INGEST_LEASE_MS = 50 * 60 * 1000

/**
 * How many versions the hourly sweep hands out at most (`LAKE_INGEST_SWEEP_CRON`
 * in the worker). Its hand-outs run at normal priority, and after the move to
 * catalogs of each resource's own (ADR-067 §6) every resource the shared one
 * held is outstanding at once, each a rebuild that reads all its versions
 * again: uncapped, the first sweep would put them all ahead of the next
 * upload. The administrator's control hands out the rest at low priority;
 * without it the move still ends, this many an hour.
 */
export const LAKE_INGEST_SWEEP_LIMIT = 200

/** The reason recorded on giving up, bound to the readers' type. */
const INGEST_FAILED = 'ingest-failed' satisfies LakeIngestReason

/** The lake lease has run out, or was never taken. */
const leasePassed = (column: string) => leasePassedWithin(column, LAKE_INGEST_LEASE_MS)

/**
 * The row-level half of "outstanding for layer 2", for an UPDATE to re-check
 * after waiting on the row. A statement that chose its rows through
 * `pendingLakeIngestQuery` and then blocks on one re-evaluates only its own
 * WHERE against what the other writer left, so without this a lease lands on
 * a version a handler has just refused, or one an ingest has just loaded.
 */
const stillOutstanding = (alias: string) =>
  sql`(${sql.raw(alias)}.state = 'active' AND ${sql.raw(alias)}.lake_snapshot_id IS NULL AND ${sql.raw(alias)}.lake_ingest_reason IS NULL)`

/** What recording a failed attempt left on the version. */
export interface LakeIngestFailure {
  /** Failures counted so far, this one included if it was. */
  failures: number
  /** Whether this one was counted, or fell inside the spacing of the last. */
  counted: boolean
  /** Whether the count reached the limit and the version is now out of the sweep. */
  gaveUp: boolean
}

/**
 * Count a load that threw against its version, and give up on it at the
 * limit, in one statement — so no row reaches the limit without the reason
 * that takes it out of the sweep. Only an outstanding version is counted; null
 * says the version was loaded, refused or purged in the meantime.
 */
export async function recordLakeIngestFailure(
  db: Pick<Database, 'update'>,
  row: { resourceId: string; version: number }
): Promise<LakeIngestFailure | null> {
  const spaced = leasePassed('"resource_version"."lake_ingest_failed_at"')
  const [updated] = await db
    .update(resourceVersion)
    .set({
      lakeIngestFailures: sql`${resourceVersion.lakeIngestFailures} + CASE WHEN ${spaced} THEN 1 ELSE 0 END`,
      lakeIngestFailedAt: sql`CASE WHEN ${spaced} THEN now() ELSE ${resourceVersion.lakeIngestFailedAt} END`,
      lakeIngestReason: sql`CASE WHEN ${spaced} AND ${resourceVersion.lakeIngestFailures} + 1 >= ${LAKE_INGEST_FAILURE_LIMIT}::int THEN ${INGEST_FAILED} END`,
      updated: new Date(),
    })
    .where(
      and(
        eq(resourceVersion.resourceId, row.resourceId),
        eq(resourceVersion.version, row.version),
        stillOutstanding('"resource_version"')
      )
    )
    .returning({
      failures: resourceVersion.lakeIngestFailures,
      reason: resourceVersion.lakeIngestReason,
      counted: sql<boolean>`${resourceVersion.lakeIngestFailedAt} = now()`,
    })
  if (!updated) return null
  return { failures: updated.failures, counted: updated.counted, gaveUp: updated.reason !== null }
}

interface PendingLakeIngest {
  resourceId: string
  version: number
}

/**
 * Why this version has no table — read off the row, or worked out from the cap.
 *
 * Nothing interprets an over-cap version, so the row has nothing to say about
 * it; the size and the cap do, and they answer freshly, which is what lets a
 * raised cap change the answer without touching a single row.
 */
function noTableReason(row: typeof resourceVersion.$inferSelect): NoTableReason | null {
  if (row.noTableReason) return row.noTableReason
  const oversized = row.size !== null && row.size > MAX_PARQUET_SOURCE_SIZE
  return oversized && row.schema === null ? 'too-large' : null
}

/** A version's type changes, less how the version before read once that one is purged. */
function typeChangesShown(
  changes: TypeChange[] | null,
  comparedPurged: boolean
): TypeChange[] | null {
  if (!changes) return null
  return changes.map((change) => {
    if (change.kind !== 'type') return change
    const { against: _against, ...shown } = change
    return comparedPurged ? { ...shown, from: null } : shown
  })
}

/**
 * Whether the version `row`'s type changes were found against has since been
 * purged. A row from before that was recorded cannot say which it was, and
 * versions may have been read otherwise since: any purged after it was made counts.
 */
function comparedIsPurged(
  row: typeof resourceVersion.$inferSelect,
  others: readonly (typeof resourceVersion.$inferSelect)[]
): boolean {
  const against = row.typeChanges?.find((change) => change.kind === 'type')?.against
  return (
    row.typeChanges !== null &&
    others.some(
      (other) =>
        other.state === 'purged' &&
        (against !== undefined
          ? other.version === against
          : other.version < row.version && !(other.purgedAt && other.purgedAt <= row.created))
    )
  )
}

/**
 * @param serving - what the resource is standing on and where it would fall to,
 * both read once per snapshot and handed in rather than derived per row: see
 * {@link VersionView.isLive}. `standing` is the surviving versions a restore may
 * land on, newest first ({@link ResourceVersionService.newestActiveVersion}'s
 * rule over the same rows).
 * @param purgedOther - whether the version this one re-published (`source`),
 * and the one its reading was compared with (`compared`), are tombstones. Its
 * own parameter and required, unlike the redactions above it: those are settled
 * by the row in hand, these by another row, and a default would make a new call
 * site disclose them by saying nothing.
 */
function toView(
  row: typeof resourceVersion.$inferSelect,
  serving: { live: number | null; standing: readonly number[] },
  purgedOther: { source: boolean; compared: boolean }
): VersionView {
  const purged = row.state === 'purged'
  const isLive = row.version === serving.live
  return {
    version: row.version,
    origin: row.origin,
    state: row.state,
    isLive,
    // Only for the version being served: purging any other one leaves serving
    // where it is, so an answer there would name a move that does not happen.
    // Excluding this version itself, which is the one on its way out.
    purgeFallsBackTo: isLive ? (serving.standing.find((v) => v !== row.version) ?? null) : null,
    format: row.format,
    // Withhold content metadata for purged tombstones — the key among it, for
    // the reason on the field: its columns are the content's.
    keyColumns: purged ? null : keyColumnsOf(row.lakeKeyColumns),
    size: purged ? null : row.size,
    hash: purged ? null : row.hash,
    schema: purged ? null : row.schema,
    noTableReason: purged ? null : noTableReason(row),
    // Who reviewed stays off the public list (§8.4)
    typeChanges: purged ? null : typeChangesShown(row.typeChanges, purgedOther.compared),
    reviewedAt: row.typeReview?.reviewedAt ?? null,
    // Withheld when *either* end is a tombstone, unlike the fields above, which
    // are settled by this row alone. "v8 re-published v5" states the two held
    // identical content — and with v5 purged and v8 alive, that hands over the
    // erased content, since v8 can still be downloaded (spec §9.4).
    restoredFrom: purged || purgedOther.source ? null : row.restoredFrom,
    // Serialized here rather than left to `c.json` a step later, because the
    // client shares this declaration and reads the value as a string.
    created: row.created.toISOString(),
    // No `purgeReason`: the row carries one, this view deliberately does not.
    purgedAt: row.purgedAt?.toISOString() ?? null,
  }
}

/** What `summary_meta` says about the abstract's text, and goes with it (ADR-053 §4.1) */
const SUMMARY_TEXT_META_KEYS = [
  'source',
  'version',
  'material',
  'coverage',
  'generatedAt',
  'genKey',
  'model',
  'grounded',
] satisfies (keyof ResourceSummaryMeta)[]

/**
 * The one-purge-per-resource index refusing a second claim.
 *
 * Read through `cause` as well: the driver's error is what carries the code, and
 * the query builder wraps it.
 */
function isOnePurgingViolation(err: unknown): boolean {
  for (let e = err; e; e = (e as { cause?: unknown }).cause) {
    const { code, constraint } = e as { code?: string; constraint?: string }
    if (code === '23505' && (constraint ?? '').includes('one_purging')) return true
  }
  return false
}

/** A schema's columns by name, for the key checks that ask about one by name. */
function columnsByName(schema: ResourceSchema): Map<string, ResourceColumn> {
  return new Map(schema.columns.map((column) => [column.name, column]))
}

/**
 * The key's columns resting on a type that cannot identify a row
 * ({@link canIdentifyRows}, spec §6.4).
 *
 * One function because two paths decide it — the check answers with it and the
 * apply refuses with it — and a rule that is written out twice is one that can
 * be extended past `float` in one place only.
 *
 * The columns must be known to exist: both callers answer `key-missing` first.
 */
function unusableKeyColumns(
  key: string[],
  columns: Map<string, ResourceColumn>,
  types: Record<string, string> | null
): string[] {
  return key.filter((column) => !canIdentifyRows(readTypeOf(columns.get(column)!, types)))
}

/**
 * Whether the newest standing version was read under the setting: the key and
 * the settled types it froze are the ones set. A setting reaches no version
 * until the rebuild it queues lands.
 */
function readingCarried(
  latest: { lakeKeyColumns: string[] | null; settledTypes: Record<string, string> | null } | null,
  key: string[] | null,
  types: Record<string, string> | null
): boolean {
  return (
    latest === null ||
    (sameKeyColumns(latest.lakeKeyColumns, key) &&
      sameColumnValues(settledTypesOf(latest.settledTypes), types))
  )
}

/** Content put back to an earlier version's, or taken away; `version` is the one issued for it */
function auditRevert(
  tx: Transaction,
  actor: AuditActor,
  resourceId: string,
  packageId: string,
  outcome: { restoredFrom: number | null; version: number | null }
) {
  return writeAudit(tx, actor, {
    entityType: 'resource',
    entityId: resourceId,
    action: 'revert',
    changes: { packageId, ...outcome },
  })
}

/**
 * An audit row for something done to a version, with the dataset it was in:
 * once the resource is purged, nothing else says so.
 */
async function recordVersionAudit(
  tx: Transaction,
  resourceId: string,
  actor: AuditSource,
  action: AuditAction,
  changes: Record<string, unknown>
): Promise<void> {
  const [parent] = await tx
    .select({ packageId: resource.packageId })
    .from(resource)
    .where(eq(resource.id, resourceId))
  await writeAudit(tx, actor, {
    entityType: 'resource_version',
    entityId: resourceId,
    action,
    changes: { ...parent, ...changes },
  })
}

export class ResourceVersionService {
  constructor(private db: Database) {}

  /**
   * Why the version the resource serves was not read as a table: every reason a
   * workbook missed the plain-table conditions (ADR-057), or the one reason
   * there is. Null when it was read as one, not read yet, or when no version
   * holds what is served — a new file the Version step has not reached, or a
   * resource reverted to nothing: an older version's reason is not its.
   */
  async noTableReasonsOfServed(resourceId: string): Promise<NoTableReason[] | null> {
    const served = await this.liveVersionNumber(this.db, resourceId)
    if (served === null) return null
    const [row] = await this.db
      .select()
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, served)))
      .limit(1)
    const reason = row && noTableReason(row)
    if (!reason) return null
    return row.readingProposal?.reasons.length ? row.readingProposal.reasons : [reason]
  }

  /**
   * Count active resources that have content but no version yet — the work left
   * for a one-time backfill (ADR-043). Zero means the migration is complete.
   */
  async countUnversioned(): Promise<number> {
    return this.db.$count(resource, this.unversionedWhere())
  }

  /**
   * Active resources that have content but no version yet — the migration work set.
   *
   * Resources whose pipeline is in flight are excluded: that run creates v1
   * itself, so counting them as outstanding migration work would misreport the
   * progress the dashboard shows. Whichever of the two arrives second at the
   * version lock finds the version already there and steps aside.
   */
  private unversionedWhere() {
    return and(
      eq(resource.state, 'active'),
      sql`${resource.hash} IS NOT NULL`,
      sql`NOT EXISTS (SELECT 1 FROM ${resourceVersion} rv WHERE rv.resource_id = ${resource.id})`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${resourcePipeline} rp
        WHERE rp.resource_id = ${resource.id} AND rp.status IN ('queued', 'processing')
      )`
    )
  }

  /**
   * Count the resources with a version layer 2 has not loaded — the layer-2
   * half of the migration (ADR-043 Phase ii), and the move off the shared
   * catalog (ADR-067 §6), whose versions count until their resource is
   * rebuilt. Resources, as the notice says, not versions: the move counts every
   * version a resource had.
   */
  async countPendingLakeIngest(): Promise<number> {
    const result = await this.db.execute(sql`
      SELECT count(DISTINCT "resourceId")::int AS count FROM (${pendingLakeIngestQuery()}) t
    `)
    return (result.rows[0] as { count: number } | undefined)?.count ?? 0
  }

  /**
   * Count resources still holding versions the revert before ADR-044 §4 set
   * aside. Zero is what lets `superseded` leave the language: while any remain,
   * code written for three states counts them as content being served.
   *
   * By resource rather than by row, because that is the unit converted — one
   * resource is one claim, one issue and one flip however many rows it holds.
   */
  async countUnconvertedReverts(): Promise<number> {
    const [row] = await this.db
      .select({ count: countDistinct(resourceVersion.resourceId) })
      .from(resourceVersion)
      .where(setAside())
    return row?.count ?? 0
  }

  /**
   * One-time migration: give every unversioned resource a v1 naming the file it
   * already holds (ADR-043 §1). Nothing is copied, fetched, re-indexed or
   * re-embedded — the live key is the content, and no other version owns it.
   * Idempotent (skips resources that already have a version). Runs in the
   * worker.
   *
   * Layer 2 is not loaded here. Each v1 is queued for the worker to interpret
   * and ingest (ADR-046), which is the same path a pipeline run takes — so the
   * lake never receives anything this process derived on the side.
   */
  async createFirstVersions(deps: { storage: StorageAdapter; queue: JobQueue }): Promise<{
    created: number
    /** Created or replaced by something else since the scan — retry-safe. */
    skipped: number
    failed: number
    /** Versions handed to the worker to interpret and load (ADR-046). */
    queued: number
  }> {
    // Fetch every unversioned resource once (small rows), then process each
    // exactly once — no re-query, so a failure isn't retried into a success.
    const rows = await this.db
      .select({
        id: resource.id,
        packageId: resource.packageId,
        urlType: resource.urlType,
        hash: resource.hash,
        size: resource.size,
        storageKey: resource.storageKey,
        schema: pipelineSchema(),
        schemaTrusted: schemaDescribesLiveContent(this.db),
      })
      .from(resource)
      .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
      .where(this.unversionedWhere())

    // Skipped: something created, replaced or is holding the resource.
    const { done, skipped, failed } = await this.runMigrationUnits(rows, (r) =>
      this.createFirstVersion(r, deps.storage)
    )

    const { queued } = await this.queuePendingLakeIngests(deps.queue)
    return { created: done, skipped, failed, queued }
  }

  /**
   * Run one unit per row, bounded, and tally the outcome.
   *
   * The protocol every migration unit here speaks: **true** did the work,
   * **false** left it for the next pass (something else holds the resource, or
   * moved it under this one), **throwing** failed. Per row rather than one
   * batched statement, so one unconvertible resource costs only itself.
   *
   * Shared because the accounting is the part that has to mean the same thing
   * across migrations — the dashboard reads "outstanding" from a count, and a
   * unit tallied as done when it was skipped shows an install as migrated when
   * it is not.
   */
  private async runMigrationUnits<T>(
    rows: T[],
    unit: (row: T) => Promise<boolean>
  ): Promise<{ done: number; skipped: number; failed: number }> {
    let done = 0
    let skipped = 0
    let failed = 0
    for (let i = 0; i < rows.length; i += MIGRATION_CONCURRENCY) {
      const results = await Promise.allSettled(rows.slice(i, i + MIGRATION_CONCURRENCY).map(unit))
      for (const res of results) {
        if (res.status === 'rejected') failed++
        else if (res.value) done++
        else skipped++
      }
    }
    return { done, skipped, failed }
  }

  /**
   * Snapshot one resource's live file as v1, or report that nothing was done.
   *
   * Claimed for the duration (ADR-044): a run holding this resource is
   * creating that same v1, and a migration is never worth waiting for — a
   * refused resource counts as skipped and the next run of the job picks it up.
   * Since the version lock went (ADR-044 §5), the claim is the only thing
   * keeping the migration and a live run off the same resource.
   */
  private async createFirstVersion(
    r: {
      id: string
      packageId: string
      urlType: string | null
      hash: string | null
      size: number | null
      storageKey: string | null
      schema: ResourceSchema | null
      schemaTrusted: boolean
    },
    storage: StorageAdapter
  ): Promise<boolean> {
    return this.withClaimOrSkip(r.id, async (claim) => {
      // Against the row as it is *now*: the scan happened earlier, and since
      // then a pipeline run may have created v1, or a newer run may have moved
      // the pointer — which means the object this row described is no longer
      // the content, and v1 must not be made to name it.
      const [current] = await readBeforeFirstVersion(this.db, r.id)
      if (!current || current.versioned) return false
      if (!current.storageKey || current.storageKey !== r.storageKey) return false

      // Measured rather than taken from the row: this is pre-existing data,
      // and `upload-complete` used to accept any string as a hash. Read off the
      // live object, which v1 is about to name (ADR-043 §1) — there is no copy
      // of it to read instead.
      const created = await digestStream(await storage.download(current.storageKey))

      // Normalize the row to the measurement when the stored values were never
      // the real ones; refusing those rows instead would leave the migration
      // permanently incomplete. Guarded on the pointer, since a pipeline run
      // may have published newer content while this measured — its hash
      // describes that content and must not be overwritten with a measurement
      // of the object it replaced.
      if (created.hash !== r.hash || created.size !== r.size) {
        await this.db
          .update(resource)
          .set({ hash: created.hash, size: created.size })
          .where(and(eq(resource.id, r.id), eq(resource.storageKey, current.storageKey)))
      }

      const inserted = await insertVersionIfHeld(this.db, claim, {
        resourceId: r.id,
        version: 1,
        storageKey: current.storageKey,
        size: created.size,
        hash: created.hash,
        origin: versionOrigin(r.urlType),
        schema: r.schemaTrusted ? (r.schema ?? null) : null,
      })
      return inserted
    })
  }

  /**
   * Do a unit of migration work with the resource claimed, treating one held by
   * a run as work not done rather than as a failure — the job is re-runnable,
   * and a migration has no business waiting on a live pipeline.
   */
  private async withClaimOrSkip(
    resourceId: string,
    fn: (claim: ResourceClaim | null) => Promise<boolean>
  ): Promise<boolean> {
    // One resource in, so at most one claim out. None means the resource is
    // gone, which is not a refusal — there is nothing left to give a v1 to.
    const outcome = await withResourceClaims(this.db, [resourceId], (claims) =>
      fn(claims[0] ?? null)
    )
    return outcome.status === 'ran' ? outcome.result : false
  }

  /**
   * Convert what the revert before ADR-044 §4 left behind (that section).
   *
   * That revert set the versions above its destination aside as `superseded`
   * and pointed live at the destination's own object. A revert now issues the
   * destination's content as a new version and moves no other row, so those
   * rows are the only place the old shape still exists — and every predicate
   * over version state has to be right about both worlds for as long as they
   * do. Six attempts at such a predicate opened six holes: it is a property of
   * the data, not of the predicate.
   *
   * **Every resource holding one is converted, with no shape left out.** One
   * exclusion keeps its rows for good, and the three states never arrive. That
   * includes deleted resources, whose rows are just as much rows.
   *
   * Idempotent and resumable: what to do is read off the rows as they stand, so
   * a converted resource asks for nothing and an interrupted pass resumes by
   * looking again.
   */
  async convertSetAsideVersions(deps: { storage: StorageAdapter; queue: JobQueue }): Promise<{
    /** Reached the new shape, whether or not that took issuing a version. */
    converted: number
    /** Held by a run, or overtaken mid-way — the next pass finds it again. */
    skipped: number
    failed: number
    /** Versions this pass issued, handed to the worker to load (ADR-046). */
    queued: number
  }> {
    const rows = await this.db
      .selectDistinct({ resourceId: resourceVersion.resourceId })
      .from(resourceVersion)
      .where(setAside())

    const { done, skipped, failed } = await this.runMigrationUnits(rows, (r) =>
      this.convertSetAside(r.resourceId, deps.storage)
    )

    // The versions issued above are tabular content layer 2 has never seen, and
    // the flip makes set-aside rows candidates as well. Queued here rather than
    // left to the hourly sweep, and by this job rather than the backfill's own
    // call: the two run side by side, so a backfill that finished its scan
    // first would leave this pass's versions for the next hour.
    const { queued } = await this.queuePendingLakeIngests(deps.queue)
    return { converted: done, skipped, failed, queued }
  }

  /**
   * Convert one resource: issue what it is serving as a version, then flip.
   *
   * **The issue goes first**, in a transaction of its own. The other order
   * shows the resource as "the label says the higher version, the content says
   * the lower" until the second write lands — the very breakage being removed.
   * This order opens no such window: once the content is issued the topmost
   * version owns live, and rows still saying `superseded` are only counted as
   * content being served, which is true of them.
   *
   * Nothing is re-read between the two. The question the issue answered — does
   * the topmost version own the live object — is one the flip cannot change,
   * since it moves neither version numbers nor tombstones, so a pass cut off in
   * between resumes by asking it again and finds only the flip outstanding.
   */
  private async convertSetAside(resourceId: string, storage: StorageAdapter): Promise<boolean> {
    return this.withClaimOrSkip(resourceId, async (claim) => {
      if (!(await this.issueLiveAsVersion(resourceId, claim, storage))) return false

      const flipped = await this.db
        .update(resourceVersion)
        .set({ state: 'active', updated: sql`NOW()` })
        .where(and(eq(resourceVersion.resourceId, resourceId), setAside(), stillHeld(claim)))
        .returning({ version: resourceVersion.version })
      // Nothing flipped means the claim went stale and was taken between the
      // issue and here — the rows are still set aside. Reported as work not
      // done, so the count the dashboard reads and the number this returns do
      // not disagree about the same resource.
      return flipped.length > 0
    })
  }

  /**
   * Put the live object under the newest version, whichever way it takes.
   *
   * Which way is decided by **who owns the live object**, and by nothing else:
   *
   * - the topmost version owns it, or nothing is being served — already the
   *   shape a revert leaves, so the flip is the whole conversion
   * - a lower version owns it — its content is issued as a new version, the
   *   same write a revert makes, by the same function
   * - no version owns it — the new version **takes that object** rather than
   *   copying it, which is what the rule says to do with an object nobody owns
   *   (ADR-043 §1-2). The pointer does not move either
   *
   * The third is the ordinary outcome of re-fetching an unchanged URL, so it is
   * not a legacy shape and cannot be skipped: leaving it out would leave the
   * `superseded` rows of every resource that reaches it, which is any of them
   * given time.
   *
   * @returns false when the resource was taken out from under this — the next
   *   pass converts it.
   */
  private async issueLiveAsVersion(
    resourceId: string,
    claim: ResourceClaim | null,
    storage: StorageAdapter
  ): Promise<boolean> {
    const [current] = await this.db
      .select({
        packageId: resource.packageId,
        storageKey: resource.storageKey,
        hash: resource.hash,
        size: resource.size,
        urlType: resource.urlType,
        schema: pipelineSchema(),
        schemaTrusted: schemaDescribesLiveContent(this.db),
      })
      .from(resource)
      .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
      .where(eq(resource.id, resourceId))
      .limit(1)
    // Serving nothing has nothing to issue — the shape an emptying revert
    // leaves, where flipping the rows back is the whole of it.
    if (!current?.storageKey) return true

    // Ownership is asked of the object, never of the hash: several versions can
    // hold the same bytes (ADR-046 §3), and the one that owns the object is the
    // one whose purge would destroy it. Tombstones own nothing, so they neither
    // answer this nor stand as the topmost row.
    const [topmost] = await this.db
      .select({ version: resourceVersion.version, storageKey: resourceVersion.storageKey })
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), ne(resourceVersion.state, 'purged')))
      .orderBy(desc(resourceVersion.version))
      .limit(1)
    // Already the shape a revert leaves.
    if (topmost?.storageKey === current.storageKey) return true

    const [owner] = await this.db
      .select({ version: resourceVersion.version })
      .from(resourceVersion)
      .where(
        and(
          eq(resourceVersion.resourceId, resourceId),
          eq(resourceVersion.storageKey, current.storageKey),
          ne(resourceVersion.state, 'purged')
        )
      )
      .limit(1)

    if (owner) {
      try {
        // The destination's object is the live one — the same key by the WHERE
        // above, which is why it is not read back off the row.
        const destination = { version: owner.version, storageKey: current.storageKey }
        // Not retracting: the destination already owns what is served, so the
        // bytes do not change and neither may the resource's label or its
        // interpretation.
        await this.publishVersionContent(resourceId, claim, destination, current, storage, null)
        return true
      } catch (error) {
        // The destination was claimed for purge, or the pointer moved, while
        // this ran. Both leave the copy to the sweep and the resource to the
        // next pass — neither is a failure of the migration.
        if (error instanceof ConflictError) return false
        throw error
      }
    }

    // Measured, not taken from the row, for the reason the v1 pass gives: this
    // is pre-existing data, `upload-complete` used to accept any string as a
    // hash, and `promoteUpload` writes the size the client claimed. **There is
    // no copy to read instead** — this branch files the live object itself, and
    // the numbers it records are what `sameVersionIdentity` and the live guess
    // then compare against.
    const measured = await digestStream(await storage.download(current.storageKey))

    return this.adoptLiveObject(resourceId, claim, {
      storageKey: current.storageKey,
      ...measured,
      stale: measured.hash !== current.hash || measured.size !== current.size,
      origin: versionOrigin(current.urlType),
      schema: current.schemaTrusted ? (current.schema ?? null) : null,
    })
  }

  /**
   * Record the live object as the newest version, without copying it.
   *
   * The pointer is locked and re-read first. An upload takes no claim (ADR-044
   * §4), so it is the one write that can move the pointer while this holds the
   * resource, and this version would then name content the resource no longer
   * serves. Locking the row puts the two in an order, since moving the pointer
   * updates it. **The object itself is not at risk either way**: the sweep asks
   * `resource_version.storage_key` before deleting anything (ADR-045), so a
   * version that lands takes the key back off the reclamation list whatever
   * order the two committed in.
   *
   * `stale` says the measurement disagreed with the row. The row is then
   * corrected under the same lock: the live hash is what the version gate and
   * the live guess compare against, so leaving the version truthful and the
   * resource wrong would answer "different content" forever.
   */
  private async adoptLiveObject(
    resourceId: string,
    claim: ResourceClaim | null,
    live: {
      storageKey: string
      hash: string
      size: number
      stale: boolean
      origin: VersionOrigin
      schema: ResourceSchema | null
    }
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ storageKey: resource.storageKey })
        .from(resource)
        .where(eq(resource.id, resourceId))
        .limit(1)
        .for('update')
      if (locked?.storageKey !== live.storageKey) return false

      if (live.stale) {
        await tx
          .update(resource)
          .set({ hash: live.hash, size: live.size })
          .where(eq(resource.id, resourceId))
      }

      return insertVersionIfHeld(tx, claim, {
        resourceId,
        version: await nextVersionNumber(tx, resourceId),
        storageKey: live.storageKey,
        size: live.size,
        hash: live.hash,
        // How the bytes got here, which is what `origin` records — a fetch or
        // an upload published this object, and the migration only gives it a
        // number. Calling it a revert would put a claim in the history that
        // nothing supports: `restoredFrom` has to stay null here, because
        // repeated bytes mean no comparison says which version this content
        // came from.
        origin: live.origin,
        schema: live.schema,
      })
    })
  }

  /**
   * Take the purged version out of layer 2 (ADR-067 §4).
   *
   * A version the resource's catalog holds has that catalog rebuilt from layer
   * 1 without it, in a new generation. The rebuild's commit clears every snapshot first, this
   * row's with them, so a retry after it finds nothing left to rebuild and
   * goes straight to the deletion below.
   *
   * Every other generation under the resource's prefix is then deleted, and on
   * every attempt — including one with nothing to rebuild — so a retry after a
   * commit whose deletion failed finishes it.
   *
   * Failures propagate: the version stays in `purging` and the worker retries,
   * rather than the purge completing while its rows are still in the bucket.
   */
  private async purgeFromLake(
    resourceId: string,
    row: { lakeSnapshotId: number | null },
    deps: PurgeDeps,
    claim: ResourceClaim | null
  ): Promise<void> {
    if (!deps.lake) return
    if (row.lakeSnapshotId !== null) {
      // Reading versions again is the worker's (ADR-046); a purge that cannot
      // must not complete as if it had
      if (!deps.readVersion) {
        throw new Error(`Purging a version of resource ${resourceId} needs a version reader`)
      }
      await rebuildResourceLake(
        this.db,
        {
          lake: deps.lake,
          store: deps.storage,
          storage: deps.storage,
          readVersion: deps.readVersion,
        },
        resourceId,
        { claim }
      )
      return
    }
    await clearLakeLeftovers(this.db, deps.storage, resourceId, claim)
  }

  /**
   * Queue every version layer 2 has not loaded yet (ADR-043 layer 2, ADR-046).
   *
   * The migration's second pass, and the standing repair for every version that
   * did not reach the lake the first time. The intent to ingest is already in
   * the database — an active version with no `lake_snapshot_id` — so a run
   * whose Lake step failed *and* whose retry could not be enqueued is not lost
   * work, it is a row this pass will find. That is what makes an enqueue
   * failure survivable without an outbox of its own.
   *
   * Queues rather than ingests. Loading a version now means interpreting its
   * file (ADR-046), which is the worker's job — reaching for it here would pull
   * encoding detection, DuckDB and object storage into this package. What this
   * knows is which versions are outstanding; what to do about one belongs with
   * the code that already does it for the pipeline.
   *
   * Each version is handed out on a lease (spec §6.6.1): the statement below
   * stamps `lake_ingest_queued_at`, and a version still on lease is passed
   * over, whichever task asks. `LAKE_INGEST_LEASE_MS` says why a lease rather
   * than a lock. The lease is dispatch only — what became of the attempt is
   * the handler's to record (`recordLakeIngestFailure`), since a message a
   * backlog holds for hours is not an attempt. The handler still asks whether
   * the version is outstanding before it interprets anything
   * (`pendingLakeVersionSource`), for the copies the pipeline's own retry
   * still produces.
   */
  async queuePendingLakeIngests(
    queue: JobQueue,
    opts: { limit?: number } = {}
  ): Promise<{ queued: number }> {
    // **One version per resource, the oldest.** A resource can have several
    // outstanding at once — the conversion flips rows into the eligible set and
    // issues a version above them in the same pass (ADR-044 §4) — and the queue
    // is not ordered. Handed out together, whichever the worker takes first
    // wins: ingest a newer one and the older ones are overtaken, which the
    // ingest refuses for good, so they keep no snapshot and drop out of this
    // very query. Oldest first, and the next pass hands out the next. The
    // lease is tested after the choice, so a leased oldest holds its resource
    // back rather than letting the next version overtake it.
    //
    // The lease and the row's standing are tested again on the row itself: two
    // sweeps the same second both compute `due` from their snapshots, and the
    // one that blocks on the row lock re-checks only its own WHERE against what
    // the other writer left (`stillOutstanding`).
    //
    // The jobs in the same transaction as the leases (ADR-058): a lease never
    // holds a version back for an hour with no job behind it.
    const pending = await queue.transaction(this.db, async (tx) => {
      const result = await tx.execute(sql`
        WITH due AS (
          SELECT "resourceId", version FROM (
            SELECT DISTINCT ON ("resourceId") * FROM (${pendingLakeIngestQuery()}) pending
            ORDER BY "resourceId", version
          ) oldest
          WHERE ${leasePassed('"queuedAt"')}${
            // Never handed out first, then the longest waiting
            opts.limit === undefined
              ? sql``
              : sql` ORDER BY "queuedAt" NULLS FIRST, "resourceId" LIMIT ${opts.limit}`
          }
        )
        UPDATE resource_version rv
        SET lake_ingest_queued_at = now(), updated = now()
        FROM due
        WHERE rv.resource_id = due."resourceId" AND rv.version = due.version
          AND ${stillOutstanding('rv')} AND ${leasePassed('rv.lake_ingest_queued_at')}
        RETURNING rv.resource_id AS "resourceId", rv.version
      `)
      const rows = result.rows as unknown as PendingLakeIngest[]
      // One INSERT: the leases' row locks are held until the commit, and the
      // migration pass has a version per tabular resource in it
      await queue.enqueueMany(
        LAKE_INGEST_JOB_TYPE,
        rows.map((row) => ({ resourceId: row.resourceId, version: row.version })),
        { tx }
      )
      return rows
    })
    return { queued: pending.length }
  }

  /**
   * Queue the next version of one resource layer 2 has not loaded.
   *
   * **What keeps a backlog draining.** A sweep hands out one version per
   * resource (see {@link queuePendingLakeIngests}), so without this the rest
   * wait an hour each — long enough for ordinary content to arrive, take a
   * snapshot above them, and overtake the lot for good. Called when an ingest
   * finishes, it walks a resource's backlog in seconds instead.
   *
   * Self-terminating, and `handled` is what makes that true rather than nearly
   * true. An attempt usually leaves its version holding a snapshot or an empty
   * schema, either of which takes it out of the set — but one that interpreted
   * nothing records neither, and chaining would then hand the same version
   * straight back, forever. Excluded here, it waits for the sweep instead.
   *
   * @param handled - the version this attempt dealt with, whatever came of it.
   * @returns whether anything was queued.
   */
  async queueNextPendingLakeIngest(
    queue: JobQueue,
    resourceId: string,
    handled: number
  ): Promise<boolean> {
    // Takes the sweep's lease, so the sweep does not hand out a version this
    // has just queued.
    return queue.transaction(this.db, async (tx) => {
      const result = await tx.execute(sql`
        UPDATE resource_version rv
        SET lake_ingest_queued_at = now(), updated = now()
        WHERE (rv.resource_id, rv.version) = (
          SELECT "resourceId", version FROM (${pendingLakeIngestQuery({ resourceId })}) pending
          WHERE version <> ${handled} ORDER BY version LIMIT 1
        ) AND ${stillOutstanding('rv')} AND ${leasePassed('rv.lake_ingest_queued_at')}
        RETURNING rv.version
      `)
      const [next] = result.rows as unknown as { version: number }[]
      if (!next) return false
      // With the lease, so a failure hands the version straight back
      await queue.enqueue(LAKE_INGEST_JOB_TYPE, { resourceId, version: next.version }, { tx })
      return true
    })
  }

  /** List a resource's versions, newest first. */
  async listByResource(resourceId: string): Promise<VersionView[]> {
    return this.readSnapshot(async (tx) => {
      const rows = await tx
        .select()
        .from(resourceVersion)
        .where(eq(resourceVersion.resourceId, resourceId))
        .orderBy(desc(resourceVersion.version))
      // The standing versions are in `rows` already, in the order this needs.
      const serving = {
        live: await this.liveVersionNumber(tx, resourceId),
        standing: rows.filter((r) => r.state === 'active').map((r) => r.version),
      }
      // Which sources are tombstones, read off the list rather than per row.
      const purgedVersions = new Set(rows.filter((r) => r.state === 'purged').map((r) => r.version))
      return rows.map((row) =>
        toView(row, serving, {
          source: row.restoredFrom !== null && purgedVersions.has(row.restoredFrom),
          compared: comparedIsPurged(row, rows),
        })
      )
    })
  }

  /**
   * The package's resources that keep files other than the one they serve, with
   * how many versions hold one: what publishing opens to everyone beside the
   * current files. Versions over the same bytes as now (a changed key or type)
   * are not counted, nor those no longer downloadable. Until an external URL has
   * been fetched, the hash still describes what the URL before it served, so
   * every version counts.
   */
  async listEarlierFiles(
    packageId: string
  ): Promise<{ resourceId: string; name: string | null; versions: number }[]> {
    return this.db
      .select({ resourceId: resource.id, name: resource.name, versions: count() })
      .from(resource)
      .innerJoin(resourceVersion, eq(resourceVersion.resourceId, resource.id))
      .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
      .where(
        and(
          eq(resource.packageId, packageId),
          eq(resource.state, 'active'),
          inArray(resourceVersion.state, ['active', 'superseded']),
          or(
            sql`${resourceVersion.hash} IS DISTINCT FROM ${resource.hash}`,
            sql`${resource.urlType} IS DISTINCT FROM 'upload' AND ${resourcePipeline.status} IS DISTINCT FROM 'complete'`
          )
        )
      )
      .groupBy(resource.id)
      .orderBy(resource.position, resource.id)
  }

  /** Get a single version (tombstone view when purged). */
  async getVersion(resourceId: string, version: number): Promise<VersionView> {
    return this.readSnapshot(async (tx) => {
      const row = await this.getRow(tx, resourceId, version)
      return toView(row, await this.serving(tx, resourceId), {
        source: await this.sourceIsPurged(tx, resourceId, row.restoredFrom),
        compared: await this.comparedPurged(tx, row),
      })
    })
  }

  /** {@link comparedIsPurged}, for a path that holds one row. */
  private async comparedPurged(
    db: Database | Transaction,
    row: typeof resourceVersion.$inferSelect
  ): Promise<boolean> {
    if (!row.typeChanges) return false
    const purged = await db
      .select()
      .from(resourceVersion)
      .where(
        and(
          eq(resourceVersion.resourceId, row.resourceId),
          eq(resourceVersion.state, 'purged'),
          lt(resourceVersion.version, row.version)
        )
      )
    return comparedIsPurged(row, purged)
  }

  /**
   * Whether the version a revert re-published has since been purged.
   *
   * Its own read because the single-version paths hold one row: the list
   * answers it from the rows it already has.
   */
  private async sourceIsPurged(
    db: Database | Transaction,
    resourceId: string,
    restoredFrom: number | null
  ): Promise<boolean> {
    if (restoredFrom === null) return false
    const [row] = await db
      .select({ state: resourceVersion.state })
      .from(resourceVersion)
      .where(
        and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, restoredFrom))
      )
      .limit(1)
    return row?.state === 'purged'
  }

  /**
   * What the resource is standing on, and what it could stand on instead.
   *
   * For the paths that hold one row rather than the list: `standing` is read as
   * the two newest versions a restore may land on, which is all a fallback can
   * ever be — the newest that is not the row in hand.
   */
  private async serving(
    db: Database | Transaction,
    resourceId: string
  ): Promise<{ live: number | null; standing: number[] }> {
    const standing = await db
      .select({ version: resourceVersion.version })
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.state, 'active')))
      .orderBy(desc(resourceVersion.version))
      .limit(2)
    return {
      live: await this.liveVersionNumber(db, resourceId),
      standing: standing.map((r) => r.version),
    }
  }

  /**
   * Read the rows and the pointer as one snapshot.
   *
   * **A view has to answer from one moment.** The two halves — which versions
   * there are, and which of them is live — are separate statements, and a revert
   * committing between them yields a list from before it with a pointer from
   * after: the version it stepped off still reads `active`, so the screen names
   * it as where serving will land while the purge would land on the one below.
   * `repeatable read` is what makes both statements read the same instant;
   * `read only` says the transaction exists for that and nothing else.
   */
  private async readSnapshot<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(fn, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  /**
   * Which version the resource is serving, or null when no version owns the live
   * object — content uploaded but never versioned, or every version purged.
   *
   * The pointer's owner, which is the only thing that answers it: see
   * {@link VersionView.isLive}. Every non-purged state counts, `purging`
   * included — a purge in flight is still what is being served until it moves the
   * pointer, and this is exactly the read `executePurge` decides from.
   *
   * **Where no version owns the live object it is a guess, and the purge shares
   * it.** Rows from before a version owned its bytes leave the pointer named by
   * nobody, and {@link liveVersion} then falls back to the newest version whose
   * hash matches — which is not necessarily the one the content came from. It
   * is still the right answer to show, but only half of what the screen says
   * survives it: **what the purge will do** is right, since it acts on this
   * same answer, while **"this version is what is being served"** can land on
   * another version holding the same bytes.
   */
  private async liveVersionNumber(
    db: Database | Transaction,
    resourceId: string
  ): Promise<number | null> {
    const served = servedVersions(db, eq(resource.id, resourceId))
    const [row] = await db.select({ version: served.version }).from(served)
    return row?.version ?? null
  }

  /**
   * The key columns the rows this resource is serving were taken into layer 2
   * under, or null where they are not in it.
   *
   * **A verdict about this content, not a copy of the setting.** A version
   * whose key repeats or holds a missing value is refused at ingest
   * (`key-not-unique` / `key-null`, spec §6.6) and carries no snapshot, so a
   * key recorded beside one has been checked against the interpreted Parquet —
   * the same rows the OData feed serves (ADR-055 残課題 2). Matched on the
   * content hash, so an ingest belonging to older bytes cannot answer for what
   * is served now, and the newest such version wins: re-interpreting unchanged
   * bytes makes another version over the same hash.
   */
  async liveLakeKey(resourceId: string): Promise<string[] | null> {
    // The newest version over these bytes, **whether or not it reached layer
    // 2** — then its own verdict. Asking only among ingested versions would
    // answer with an older one whenever a re-interpretation of unchanged bytes
    // is still queued (ADR-046 §3 makes that a new version under the same
    // hash), and that answer is about rows this feed is no longer serving: the
    // reading moved, so a key unique under the old one need not be under this.
    const [row] = await this.db
      .select({
        keyColumns: resourceVersion.lakeKeyColumns,
        // Recorded by a rebuild that could not load it again (ADR-067)
        refused: resourceVersion.lakeIngestReason,
        snapshot: resourceVersion.lakeSnapshotId,
      })
      .from(resourceVersion)
      .innerJoin(resource, eq(resource.id, resourceVersion.resourceId))
      .where(
        and(
          eq(resourceVersion.resourceId, resourceId),
          ne(resourceVersion.state, 'purged'),
          eq(resourceVersion.hash, resource.hash)
        )
      )
      .orderBy(desc(resourceVersion.version))
      .limit(1)
    return row?.snapshot == null || row.refused !== null ? null : keyColumnsOf(row.keyColumns)
  }

  /**
   * Resolve the storage key for downloading a version's content.
   * Throws NotFoundError when the version is missing, purged, or claimed for
   * purge: what is left until the worker runs is not to be handed out. Refuses
   * one its malware scan does not let be served (ADR-088).
   */
  async getDownloadTarget(
    resourceId: string,
    version: number
  ): Promise<{ storageKey: string; size: number | null }> {
    const row = await this.getRow(this.db, resourceId, version)
    if (row.state === 'purged' || row.state === 'purging') {
      throw new NotFoundError('Resource version', `${resourceId}/v${version}`)
    }
    const { storageKey, size, hash } = row
    await assertOriginalServed(this.db, { resourceId, storageKey, hash })
    return { storageKey, size }
  }

  /**
   * Claim a version for purge: active → purging, recording who/why durably on
   * the row (ADR-028 pattern). Idempotent — a version already purging/purged is
   * returned unchanged and should not be re-enqueued.
   *
   * Every surviving version can be claimed, including one a revert moved off. A
   * revert destroys nothing: content from a file that should never have been
   * served outlives it as an ordinary version, and purging that version is the
   * rung above (ADR-044 §4). Refusing it would make the version most likely to
   * need destroying the one that cannot be.
   *
   * The worker's job is written with the claim (ADR-058): a version left
   * `purging` with no job behind it would stay there, since a repeat request
   * finds it claimed and queues nothing.
   */
  async claimPurge(
    resourceId: string,
    version: number,
    actor: AuditActor,
    reason: string,
    queue: JobQueue
  ): Promise<{ claimed: boolean; view: VersionView }> {
    // Two steps on purpose. The claim is a write and takes only the row it
    // changes, so reading the rest of the resource inside it reads whatever
    // commits alongside — a revert moves the pointer and steps versions off
    // without touching this row, and its `FOR UPDATE` does not hold that back.
    // The view is therefore built afterwards, from one snapshot
    // ({@link readSnapshot}), which is the only way its halves agree; it includes
    // this claim, since that has committed by then.
    const claimed = await queue.transaction(this.db, async (tx) => {
      const [row] = await tx
        .select()
        .from(resourceVersion)
        .where(
          and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, version))
        )
        .limit(1)
        .for('update')

      if (!row) throw new NotFoundError('Resource version', `${resourceId}/v${version}`)

      // Refused by what is already gone or going, not by what is `active`: a
      // row still saying `superseded` from before a revert published forward
      // (ADR-044 §4) holds content like any other, and is the version most
      // likely to be the one someone needs destroyed.
      if (row.state === 'purging' || row.state === 'purged') return false

      // One at a time per resource, refused by the partial unique index rather
      // than by looking first: a look and a write are two steps, and two claims
      // for different versions take different rows, so both would look before
      // either wrote. Refused rather than queued — a purge is a rare and
      // deliberate act, and "another version of this resource is being purged"
      // is something the person asking can act on.
      try {
        await tx
          .update(resourceVersion)
          .set({
            state: 'purging',
            purgedBy: actor.id,
            purgeReason: reason,
            updated: sql`NOW()`,
          })
          .where(eq(resourceVersion.id, row.id))
      } catch (err) {
        if (isOnePurgingViolation(err)) {
          throw new ConflictError(
            `Another version of ${resourceId} is being purged; retry when it has finished`
          )
        }
        throw err
      }

      await recordVersionAudit(tx, resourceId, actor, 'purge_request', { version, reason })

      // The editor waits, and so does the rebuild the purge may queue from it
      await queue.enqueue(PURGE_VERSION_JOB_TYPE, { resourceId, version }, { tx, priority: 'high' })
      return true
    })

    // Read back rather than returned from the write: the row this reports is the
    // one the claim left, and it has to be described by the same snapshot as the
    // rest of the resource.
    return { claimed, view: await this.getVersion(resourceId, version) }
  }

  /**
   * Run the purge again for every version left `purging` with no job on its
   * way: one whose job gave up is put back (its retries had run out while the
   * search index or the storage was down, and the version's content stays
   * searchable until it runs), and one whose job is gone — deleted from the
   * admin screen, or pruned after it gave up — is queued anew. Nothing else
   * would: a repeat request finds the version claimed and queues nothing.
   * Rows another pass has locked are skipped, so two workers act once.
   */
  async queueStrandedPurges(queue: JobQueue): Promise<{ queued: number; revived: number }> {
    return queue.transaction(this.db, async (tx) => {
      const stranded = await tx
        .select({ resourceId: resourceVersion.resourceId, version: resourceVersion.version })
        .from(resourceVersion)
        .where(
          and(
            eq(resourceVersion.state, 'purging'),
            notExists(
              readyJobsMatching(
                tx,
                PURGE_VERSION_JOB_TYPE,
                sql`jsonb_build_object('resourceId', ${resourceVersion.resourceId}::text, 'version', ${resourceVersion.version})`
              )
            )
          )
        )
        .for('update', { skipLocked: true })
      return requeueStranded(
        queue,
        tx,
        PURGE_VERSION_JOB_TYPE,
        stranded,
        (s) => `${s.resourceId}:${s.version}`
      )
    })
  }

  /**
   * Execute a claimed purge (state must be 'purging'). Runs in the worker so it
   * retries on failure. Idempotent: a row not in 'purging' is a no-op.
   *
   * Deletes the object the version owns — one version, one object (ADR-046 §3),
   * so nothing else is describing it. If it was the live version, rolls the
   * current key back to the previous active version (or empties the resource when
   * none remains), invalidates derivatives, and re-enqueues the pipeline to
   * regenerate preview/index from the restored content. Finally marks the row
   * 'purged' (tombstone) and writes the audit entry.
   */
  async executePurge(
    resourceId: string,
    version: number,
    deps: PurgeDeps
  ): Promise<{ purged: boolean; rolledBack: boolean }> {
    // Held for the whole purge (ADR-044). Interpret writes its preview to storage
    // before the database learns of it, and a version built from an object
    // another already owns copies it before inserting the row; a run inside
    // either window would write those
    // objects back *after* this purge had swept them, with no row left to make
    // them reachable and nothing to reclaim them. A purge cannot end with the
    // content still in the bucket. A refusal leaves the version in
    // 'purging', so the redelivered job finishes it.
    return withResourceClaimsOrConflict(this.db, [resourceId], (claims) =>
      this.purgeVersion(resourceId, version, deps, claims[0] ?? null)
    )
  }

  private async purgeVersion(
    resourceId: string,
    version: number,
    deps: PurgeDeps,
    claim: ResourceClaim | null
  ): Promise<{ purged: boolean; rolledBack: boolean }> {
    const [row] = await this.db
      .select()
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, version)))
      .limit(1)

    if (!row || row.state !== 'purging') {
      return { purged: false, rolledBack: false }
    }

    const [pkgRow] = await this.db
      .select({
        packageId: resource.packageId,
        storageKey: resource.storageKey,
        // Read so the mover can tell a genuine content change from a re-fetch
        // of the same bytes, and move `lastModified` accordingly.
        hash: resource.hash,
      })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .limit(1)

    // Whether the live pointer is standing on this version — the only reason
    // it has to move, and the only reason the object it names has to be
    // destroyed along with the version file. Asked of the pointer rather than
    // inferred from version order: a revert leaves the live content below rows
    // that outrank it, so "nothing active sits above this" answered yes for
    // versions that were not live and no for ones that were.
    const isLive =
      pkgRow !== undefined &&
      (await this.liveVersion(this.db, resourceId, pkgRow, SERVING_STATES)) === version

    // The object this version owns, destroyed before the pointer is moved off
    // it. A purge falls the safe way round: interrupted here, live names an
    // object that is gone — unservable — rather than one that is not.
    await deps.storage.delete(row.storageKey)

    // With the file it was read from. Under the claim, so no run writes it back
    await deleteVersionFileMetadata(this.db, row.id)

    // By the abstract's own version, not `isLive` — see discardSummaryOf.
    await this.discardSummaryOf(resourceId, version)

    let rolledBack = false
    if (isLive && pkgRow) {
      // Everything this purge owes about the content happens before the pointer
      // moves. The pointer is what `isLive` reads, so moving it is what hides
      // that any of it is still owed: a purge interrupted after came back
      // reading itself as a middle version and took the branch that does none of
      // it — leaving the preview, the search index and the lake's current
      // contents serving what the purge had just made unobtainable, under a row
      // that then said 'purged'. Done first, an interruption can only leave work
      // already finished.
      await this.discardDerivedArtifacts(resourceId, deps.storage)
      if (deps.search) await deps.search.deleteContent(resourceId)
      // Said on the row as well: the regeneration reads it to decide whether it
      // has anything to derive, and clearing the preview alone leaves that
      // answer resting on a side effect of another statement.
      await markContentUnindexed(this.db, { resourceId })
      await this.setPurgeRebuildPending(resourceId, true)

      // Then layer 2, still before the pointer moves. **Not hoisted above this
      // branch**, identical as the two calls are: the lake is the one step here
      // that can fail, and failing it before the preview and the search index are
      // gone leaves them serving content whose layer-1 object has already been
      // deleted — retrievable from the derivatives alone, for as long as the lake
      // stays down. Spec §9.1 orders it the same way, step 3 before step 4.
      await this.purgeFromLake(resourceId, row, deps, claim)

      // The pointer's own target, which it reads for itself: this row is already
      // out of the active set (`purging`), so it cannot restore itself, and
      // nothing left to stand on empties the resource. Layer 2 used to be handed
      // the same row to keep the two on one version — the lake left on a version
      // nothing pointed at was a version the next purge read as a middle one and
      // never took out. Layer 2 reads its own target now, whether or not the two
      // agree.
      rolledBack = (await this.restoreLiveFromVersions(this.db, resourceId, pkgRow)) !== null

      // The object the purged content was being served from, deleted now rather
      // than left to the sweep: cutting off a reader that already resolved that
      // key is the point.
      //
      // Unless it is the version file already deleted above: live standing on
      // the version being purged is exactly what `isLive` means now that the
      // pointer answers it (ADR-043 §1), so the two keys are the same one.
      if (pkgRow.storageKey && pkgRow.storageKey !== row.storageKey) {
        await deps.storage.delete(pkgRow.storageKey)
      }
    } else {
      // A middle version: what the resource serves is already free of it, and its
      // derivatives describe content this purge does not touch — unless the
      // content that replaced it was never read. A failed interpretation keeps
      // the previous preview, text and index, so they are this version's still,
      // and go as the live version's do, in the same order before layer 2.
      if (await this.derivativesReadFrom(resourceId, row)) {
        await this.discardDerivedArtifacts(resourceId, deps.storage)
        if (deps.search) await deps.search.deleteContent(resourceId)
        await markContentUnindexed(this.db, { resourceId })
        await this.setPurgeRebuildPending(resourceId, true)
        // The cached columns are this version's too, and the rebuild replaces
        // them only if it can read the live content. Last, since `sourceHash`
        // may be what told a retry the derivatives were this version's.
        await this.adoptVersionInterpretation(this.db, resourceId, null)
      } else if (deps.search && !(await this.pipelineFlag(resourceId, 'contentIndexed'))) {
        // No run says the index holds what is served now, so what it does hold
        // may be this version's: a content that gave the index nothing (a ZIP
        // that would not open) leaves the last one's there. Marked first, as it
        // may also be the live content's, from before a run that failed
        await markContentIndexDue(this.db, { resourceId })
        await deps.search.deleteContent(resourceId)
      }
      // Layer 2 need not be free of it either — it stands on the newest version
      // it took, which is this one whenever nothing above it reached the lake —
      // so the same call runs, and decides for itself from the recorded
      // snapshots (spec §9.1).
      await this.purgeFromLake(resourceId, row, deps, claim)
    }

    // Regenerate preview/index from whatever the resource serves now. The
    // Version step's change gate sees that content as the latest active version
    // and skips, so no spurious version is created.
    //
    // A rebuild, never an ordinary run: Fetch re-reads an external URL, and the
    // URL a resource is purged over is the one still serving what was purged —
    // an ordinary run would publish it straight back and file it as a new
    // version. ADR-044 §4 makes the same point about reverts.
    //
    // Asked of the row rather than of this attempt: the one that has to finish
    // an interrupted purge is a later one, which rolled nothing back and would
    // conclude it owes nothing. Its own marker rather than `contentIndexed`,
    // which an unsupported format or a failed Index sets for reasons that have
    // nothing to do with a purge.
    //
    // The rebuild's job and the marker's clearing commit together (ADR-058):
    // apart, an attempt that died between them would leave the marker for the
    // next one to queue the rebuild a second time.
    if (await this.pipelineFlag(resourceId, 'purgeRebuildPending')) {
      const rebuild = await this.hasLiveContent(resourceId)
      await deps.queue.transaction(this.db, async (tx) => {
        if (rebuild) {
          await new PipelineService(this.db, deps.queue).enqueue(resourceId, {
            rebuildOnly: true,
            tx,
          })
        }
        await this.setPurgeRebuildPending(resourceId, false, tx)
      })
    }

    // One transaction, with the actor read back from the locked row rather than
    // `row.purgedBy`: a user purge since the read has cleared it, and the
    // cached id would fail the audit insert after the state had already moved,
    // leaving a retry nothing to finish.
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(resourceVersion)
        .set({
          state: 'purged',
          purgedAt: sql`NOW()`,
          updated: sql`NOW()`,
          // The tombstone must not point at content. A rebuild has cleared this
          // row's number already; without layer 2 configured there was none
          lakeSnapshotId: null,
        })
        .where(eq(resourceVersion.id, row.id))
        .returning({ purgedBy: resourceVersion.purgedBy })

      const actor = { id: done?.purgedBy ?? null, authMethod: undefined }
      await recordVersionAudit(tx, resourceId, actor, 'purge', {
        version,
        reason: row.purgeReason,
        rolledBack,
      })
    })

    return { purged: true, rolledBack }
  }

  /**
   * Stop the run and put the content back (ADR-044 §4, the middle rung).
   *
   * For the case the claim cannot fix on its own: the wrong file was uploaded,
   * and stopping the run leaves it live. Killing first is what makes the rest
   * safe — from there nothing is writing derivatives from the content being
   * retracted.
   *
   * The retracted object is parked, not deleted: it is unwanted, not illegal,
   * and a reader that already resolved the key deserves to finish. Destroying
   * it is the rung above (purge), which also takes the version rows with it —
   * so a version already created from the wrong content survives this and has
   * to be purged on its own. That is the ladder working as intended, not a gap.
   *
   * The stop and the claim are one statement. Released and then re-taken, the
   * resource is free for the moment in between, and a job already waiting on it
   * would start writing over the very content being retracted.
   *
   * **Absolute, and guarded by what the caller saw.** Two separate problems, two
   * separate fields.
   *
   * `restoreTo` is where the content goes, not how many rungs to step. Relative,
   * the operation run twice is not the operation run once — the second pass
   * steps off what the first restored — and a response lost after the pointer
   * moved leaves a caller who cannot tell which they are about to do. Stating
   * the destination makes a resend land in the same place, with nothing
   * remembered between attempts and no operation ledger to keep.
   *
   * `ifLiveRevision` is what stops a request delayed past a newer upload from
   * retracting content its caller never saw. Idempotency would not give that:
   * "have I already done this" and "is this still the thing I was shown" are
   * different questions, and answering only the first turns a stale request into
   * a silent overwrite.
   *
   * - already at `restoreTo` → answered by {@link settledRevert}, which does
   *   not take the claim and states there what a resend does and does not redo
   * - the generation matches → do the work
   * - otherwise → 409
   *
   * **It goes forward.** The destination's content is issued as a new version
   * rather than the versions above it being taken out of the running (ADR-044
   * §4). The history only grows, so "live is the highest surviving version"
   * needs no state to arrange it, and the content the resource steps off stays
   * an ordinary version — purgeable, downloadable, and reachable by naming it
   * again. What it costs is a version number and a copy of the bytes per
   * revert.
   *
   * @returns the destination and the version issued to carry it — see
   *   {@link RevertOutcome} — plus the {@link LadderOutcome} halves:
   *   `cleared: false` when the content was retracted but its derivatives
   *   outlived it, `queued: false` when the rebuild that puts them back never
   *   reached the queue. Either is repaired by {@link repairDerivatives}, never
   *   by reverting again.
   */
  async revertLiveContent(
    resourceId: string,
    target: { restoreTo: number | null; ifLiveRevision: string },
    deps: {
      storage: StorageAdapter
      search?: SearchAdapter
      queue: JobQueue
      logger?: Logger
      actor: AuditActor
    }
  ): Promise<RevertOutcome> {
    const log = deps.logger ?? createLogger({ name: 'api' })

    // Everything that can end in "do not proceed" is settled before the claim,
    // because taking it stops whatever is running (ADR-044 §4). A refusal that
    // waits until after has already cost a run its work.
    //
    // The destination has to be a version whose content still exists. Naming a
    // missing or purged one would otherwise move the pointer and then publish
    // nothing — or somebody else's bytes — and report success. **Any surviving
    // version qualifies, including one an earlier revert stepped off**: going
    // forward, "issue that content again" says exactly one thing, so there is
    // no redo to refuse (ADR-044 §4).
    //
    // Read again under the claim before anything is written: a purge takes the
    // row in its own transaction, so the destination can be claimed between
    // here and there.
    // Through `getRow` so the "which version" predicate and its not-found error
    // have one spelling. The key it reads is what the copy below is made from:
    // a version file never changes, so reading it here rather than again later
    // costs nothing and saves a round trip.
    let sourceKey: string | null = null
    if (target.restoreTo !== null) {
      const row = await this.getRow(this.db, resourceId, target.restoreTo)
      if (row.state === 'purged' || row.state === 'purging') {
        throw new ConflictError(
          `Version ${target.restoreTo} of ${resourceId} is ${row.state}; it cannot be restored`
        )
      }
      sourceKey = row.storageKey
    }

    // A resend can land while the rebuild its own first attempt queued is still
    // going, so this too is answered without taking the claim.
    const settled = await this.settledRevert(resourceId, target, deps, log)
    if (settled) return settled

    const { cancelled, published, cleared } = await withClaimFromRun(
      this.db,
      resourceId,
      'revert',
      async (claim, cancelled) => {
        // Read as the generation the caller named, not just by id. The takeover
        // checked it, but an upload takes no claim (ADR-044 §6) and can publish
        // in the moment after — and then this would read the new object as the
        // content to retract, with the pointer CAS below agreeing, retracting an
        // upload the caller never saw.
        const [current] = await this.db
          .select({
            packageId: resource.packageId,
            storageKey: resource.storageKey,
            hash: resource.hash,
          })
          .from(resource)
          .where(
            and(eq(resource.id, resourceId), eq(resource.contentRevision, target.ifLiveRevision))
          )
          .limit(1)
        if (!current) {
          throw new ConflictError(
            `Resource ${resourceId} has changed since it was read; retry from its current state`
          )
        }

        const published =
          target.restoreTo === null
            ? await this.db.transaction(async (tx) => {
                await this.clearLiveContent(tx, resourceId, current, claim)
                await auditRevert(tx, deps.actor, resourceId, current.packageId, {
                  restoredFrom: null,
                  version: null,
                })
                return null
              })
            : await this.publishVersionContent(
                resourceId,
                claim,
                { version: target.restoreTo, storageKey: sourceKey! },
                current,
                deps.storage,
                { actor: deps.actor }
              )

        // The retraction has happened: the pointer names the published content.
        // Layer 2 is not moved from here — the version just issued is
        // outstanding work for the Lake step like any other, and following the
        // pointer by hand would be the whole-table rewrite ii-b's write path
        // exists to avoid (spec §7.2).
        const cleared = await this.discardRetracted(resourceId, deps, log)

        return { cancelled, published, cleared }
      },
      // Refused inside the takeover statement rather than after it: told no
      // here, this call has already stopped whatever was running.
      target.ifLiveRevision
    )

    // Rebuild the derivatives from the published content, once the claim is
    // back: enqueued inside it, the run that picks the job up finds the
    // resource held and puts itself back on the queue for another 30 seconds.
    //
    // The Version step's change gate compares against the highest active
    // version, which is now the one this just published — same bytes, same
    // format — so it matches and no second version is filed for the same
    // content. Null rather than false when the resource was emptied: there is
    // no content for a run to rebuild from, so nothing was owed.
    const queued = published ? await this.queueRebuild(resourceId, deps, log) : null

    return {
      cancelled,
      restored: target.restoreTo,
      published,
      cleared,
      queued,
    }
  }

  /**
   * What a revert has to be told, worked out here rather than by the caller.
   *
   * Served with the pipeline status, because that is what the revert control
   * reads — the client echoes both back and holds no rule of its own about
   * where a step back lands (ADR-044 §4).
   *
   * `revertTarget` is the newest active version below the one the content is
   * standing on; when no version holds the live content — an upload no run has
   * created — it is the newest active version, since there is nothing to step
   * off and that is where a step back goes. Null means the revert empties the
   * resource.
   *
   * `hasContent` says whether the resource holds a file to rebuild from. The
   * screen reads it to decide whether a reprocess has to fetch: one that only
   * rebuilds has nothing to work from otherwise, and one that fetches where a
   * file is held would undo a revert.
   */
  async revertContext(
    resourceId: string
  ): Promise<{ revertTarget: number | null; liveRevision: string; hasContent: boolean }> {
    const [row] = await this.db
      .select({
        storageKey: resource.storageKey,
        hash: resource.hash,
        revision: resource.contentRevision,
      })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .limit(1)
    const standing = await this.liveVersion(
      this.db,
      resourceId,
      { storageKey: row?.storageKey ?? null, hash: row?.hash ?? null },
      ['active']
    )
    const [below] = await this.db
      .select({ version: resourceVersion.version })
      .from(resourceVersion)
      .where(
        and(
          eq(resourceVersion.resourceId, resourceId),
          eq(resourceVersion.state, 'active'),
          standing === undefined ? sql`TRUE` : sql`${resourceVersion.version} < ${standing}`
        )
      )
      .orderBy(desc(resourceVersion.version))
      .limit(1)
    return {
      revertTarget: below?.version ?? null,
      liveRevision: row?.revision ?? '',
      hasContent: !!row?.storageKey,
    }
  }

  /**
   * The answer for a revert whose content is already where it asked to be, or
   * null when there is work to do.
   *
   * Asked without the claim, and that is the point: taking it stops whatever is
   * running (ADR-044 §4). A resend arriving while the rebuild its own first
   * attempt queued is still going would otherwise kill that run before finding
   * out it had nothing to do — and then not re-queue it, because nothing moved.
   *
   * Nothing is cleaned up here **unless the resource is empty**. The ordinary
   * case leaves it alone because the derivatives describe the restored content,
   * and a resend landing after the rebuild would delete the preview and index
   * it should be keeping. An empty resource has no such content: anything left
   * describing it is the retracted file, so deleting it is right whenever it is
   * asked. That is the repair path for an emptying revert whose search delete
   * failed, which has no other — reprocessing cannot rebuild from no content,
   * and for an external URL it would fetch the retracted file back.
   *
   * **Settled is asked of the content, not of the version number.** A revert
   * publishes the destination's bytes as a new version (ADR-044 §4), so live
   * stands on that new version and never on the one that was named — asked by
   * number, a resend would always find work to do, take the claim, and then be
   * refused over a generation its own first attempt moved. The bytes and the
   * format are what `restoreTo` asked for, and comparing those is the same
   * comparison the version gate makes: published again, they would create no
   * version, because there is nothing about the content left to record.
   *
   * That also answers settled for a resend naming a *different* version holding
   * the same bytes, which is right rather than merely tolerable — repeated
   * content is normal (ADR-046 §3), and what was asked for is what is served.
   */
  private async settledRevert(
    resourceId: string,
    target: { restoreTo: number | null },
    deps: {
      storage: StorageAdapter
      search?: SearchAdapter
      queue: JobQueue
    },
    log: Logger
  ): Promise<RevertOutcome | null> {
    const [current] = await this.db
      .select({
        storageKey: resource.storageKey,
        hash: resource.hash,
        format: resource.format,
        // The reading live is served under, of which the key is a part (spec
        // §6.4). A destination differing only in its key is a revert with work
        // to do, and comparing without it answers "already there" while the
        // interpretation stays where the retraction left it.
        columnSettings: resource.columnSettings,
        revision: resource.contentRevision,
      })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .limit(1)
    if (!current) return null
    const live = {
      ...current,
      keyColumns: primaryKeyOf(current.columnSettings),
      settledTypes: settledTypesOf(current.columnSettings.types),
    }

    const settled =
      target.restoreTo === null
        ? current.storageKey === null
        : current.storageKey !== null &&
          (await this.liveIsVersionContent(resourceId, target.restoreTo, live)) &&
          // The second half of "already at the destination", and not implied by
          // the first. Content repeats (ADR-046 §3), so live can hold exactly
          // the destination's bytes while standing on **another version's
          // object** — and if that version is being purged, the object is about
          // to be destroyed under it. Answering settled there leaves the
          // resource pointing at content that will be gone, with the revert
          // that would have moved it off already told there was nothing to do.
          !(await objectOwnerIsPurging(this.db, current.storageKey))
    if (!settled) return null
    if (current.storageKey !== null) {
      // Settled, but "the content is in the right place" does not say the
      // derivatives were rebuilt: the attempt that moved it may have failed to
      // queue that, and then died before saying so. Queue it again — a rebuild
      // repeated over content already there costs a pass, and repairs a preview
      // and index that never came back.
      return {
        cancelled: false,
        restored: target.restoreTo,
        // Null rather than a number: nothing was published this time, and the
        // version an earlier attempt published is not this call's to report —
        // it may not even be the newest by now.
        published: null,
        // Nothing left to clear — the attempt that moved the content took the
        // derivatives with it, which is why this one is settled at all. Layer 2
        // included: what that attempt published is an outstanding version, and
        // the sweep queues it whether or not its own Lake step ran (spec §7.2).
        cleared: null,
        queued: await this.queueRebuild(resourceId, deps, log),
      }
    }

    const cleaned = await this.clearEmptied(resourceId, current.revision, deps, log)
    // Filled up in between: no longer settled, and the caller's generation is
    // stale with it. The path below is where that is answered.
    if (cleaned === null) return null
    return { cancelled: false, restored: null, published: null, cleared: cleaned, queued: null }
  }

  /**
   * Settle what a person decided about this resource's columns, from here on
   * (spec §6.2 / §6.4).
   *
   * **The whole settled layer, one apply.** ii-c adds settled types to the same
   * object, and §6.5's rule is that one confirm is one version and one copy of
   * the bytes — so the unit is the settings, not a field, and the rule lives
   * here rather than in the shape of a route. Written as a whole object for the
   * same reason: a partial write would leave a field standing that the caller
   * meant to clear.
   *
   * **Here rather than with the resource's other writes**, because what it
   * settles is the reading a version freezes, and it answers against the live
   * version's own record.
   *
   * **The setting, not the version.** What this writes applies to versions
   * created after it; the version that carries it is made by the run queued
   * below, where the create gate compares the setting against what the highest
   * active version froze (`version-gate`). Issuing one here would put a second
   * creator of ordinary versions beside the gate, and the useful end of the
   * change — that version interpreted and loaded into layer 2 under the new key
   * — is the worker's either way.
   *
   * **A rebuild, not an ordinary run.** The bytes must not move: a key change is
   * the same content read another way, and a run that re-fetched an external URL
   * would file whatever it serves now under the new key, with the boundary
   * between the two changes lost (ADR-044 §4). A whole run rather than a
   * lake-only pass because layer 2 has nothing to load until the version exists
   * and only the gate creates one — the preview and the search document are
   * rebuilt identically on the way past, which is what that costs.
   *
   * **What is written and what is queued are decided separately.** The write is
   * owed when the stored settings differ; the run is owed when the highest
   * active version does not already carry them. Folding the two would make a
   * failed enqueue unrecoverable — the setting is saved, so a resend finds
   * nothing to write and queues nothing, and no sweep looks for a resource whose
   * setting and newest version disagree. Asked this way, a resend after a queue
   * that was down is the repair, which is the shape a settled revert already
   * takes (it re-queues the rebuild it cannot prove ran).
   *
   * **A resource with no versions is owed nothing**: the first version it gets
   * freezes whatever the setting says at its own creation, so there is no run to
   * queue and repeated calls do not pile up jobs that can only fail.
   *
   * **Nor is one already on its way**, while there is reason to believe it is
   * still coming ({@link runPending}). A run reads the setting when it reaches
   * its Version step, so a resend made while the first run is still queued would
   * only add a job that arrives to find the version already made. **Only when
   * the setting did not change**: one that just did cannot be carried by a run
   * that may already be past its Version step.
   *
   * @returns the settings as stored, and whether a run is on its way — `null`
   *   when none was needed. Never whether a version was created: that is the
   *   gate's answer, minutes later.
   */
  /** What the resource is set to read its columns by. */
  private async storedColumnSettings(resourceId: string): Promise<ColumnSettings> {
    const [current] = await this.db
      .select({ settings: resource.columnSettings })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .limit(1)
    if (!current) throw new NotFoundError('Resource', resourceId)
    return current.settings
  }

  /**
   * What a picker needs to offer a key and say where the current one stands
   * (spec §6.4).
   *
   * **The columns come from the live version's frozen interpretation**, because
   * that is what {@link setColumnSettings} validates against — offered from the
   * resource's cached one instead, a picker would list columns the apply then
   * refuses, and the rule about which schema is authoritative would have a
   * second implementation on the other side of the network.
   *
   * A read rather than a derivation on the client for the same reason
   * {@link VersionView.isLive} is: `carried` is the question the apply asks to
   * decide whether a rebuild is owed, and two answers to it would be two
   * behaviours.
   */
  async columnSettings(resourceId: string): Promise<ColumnSettingsView> {
    const current = { settings: await this.storedColumnSettings(resourceId) }

    const key = primaryKeyOf(current.settings)
    const types = settledTypesOf(current.settings.types)
    const latest = await this.newestActiveVersion(this.db, resourceId)
    const preview = await this.livePreview(resourceId)
    return {
      primaryKey: key,
      roles: roleOverridesOf(current.settings),
      types,
      rolesCarried: await this.rolesCarried(resourceId, roleOverridesOf(current.settings)),
      carried: readingCarried(latest, key, types),
      schema: await this.liveSchemaOrNull(resourceId),
      preview: typeof preview === 'string' ? preview : 'ready',
    }
  }

  async setColumnSettings(
    resourceId: string,
    settings: ColumnSettings,
    deps: {
      queue: JobQueue
      logger?: Logger
    } & (
      | { actor: AuditActor; ifVersion?: undefined; alongside?: undefined }
      | {
          /** The version a review's choice was made on: still current, or 409 (§8.4) */
          ifVersion: number
          /** Written in the same transaction as the settings, which a throw from
           *  it undoes. A review's own audit row, so no other is written */
          alongside: (tx: Transaction) => Promise<void>
        }
    )
  ): Promise<{
    primaryKey: string[] | null
    roles: ColumnSettings['roles'] | null
    types: Record<string, string> | null
    queued: boolean | null
  }> {
    const log = deps.logger ?? createLogger({ name: 'api' })
    // "No key" and "no overrides" have one spelling from here on (spec §6.2).
    const key = primaryKeyOf(settings)

    const current = { settings: await this.storedColumnSettings(resourceId) }

    const storedTypes = settledTypesOf(current.settings.types)
    const types = await this.usableTypes(resourceId, settledTypesOf(settings.types), storedTypes)
    const typesSettled = sameColumnValues(storedTypes, types)
    const settled = sameKeyColumns(primaryKeyOf(current.settings), key)
    if (key) {
      // Asked again when a key column's type changes: it is what the key reads as
      const keyRetyped = key.some((column) => storedTypes?.[column] !== types?.[column])
      await this.assertKeyUsable(resourceId, key, { changed: !settled || keyRetyped, types })
    }
    const storedRoles = roleOverridesOf(current.settings)
    const asked = roleOverridesOf(settings)
    // Through the check even when sent back as it stood: an override the content
    // has outgrown goes, or a column of its name coming back would take it again
    const roles = await this.usableRoles(resourceId, asked, storedRoles, types)
    const rolesSettled = sameColumnValues(storedRoles, roles)
    const unchanged = settled && rolesSettled && typesSettled

    const { ifVersion, alongside } = deps
    if (!unchanged || ifVersion !== undefined || alongside) {
      await this.db.transaction(async (tx) => {
        if (ifVersion !== undefined) {
          await tx
            .select({ id: resource.id })
            .from(resource)
            .where(eq(resource.id, resourceId))
            .for('update')
          const newest = await this.newestActiveVersion(tx, resourceId)
          if (newest?.version !== ifVersion) {
            throw new ConflictError(
              `v${ifVersion} of ${resourceId} is no longer the current version; review the current one`
            )
          }
        }
        await alongside?.(tx)
        if (unchanged) return
        // What this write replaces, which another save may have changed since
        // the read above: the log says what changed here
        const [before] = await tx
          .select({ packageId: resource.packageId, settings: resource.columnSettings })
          .from(resource)
          .where(eq(resource.id, resourceId))
          .for('update')
        await tx
          .update(resource)
          .set({
            columnSettings: {
              ...(key && { primaryKey: key as [string, ...string[]] }),
              ...(roles && { roles }),
              ...(types && { types }),
            },
            // A person's edit, so it moves the resource's own timestamp — that is
            // what the screens and the API mean by "updated".
            updated: sql`NOW()`,
          })
          .where(eq(resource.id, resourceId))
        if (!before || !('actor' in deps)) return
        const fields = [
          ...(sameKeyColumns(primaryKeyOf(before.settings), key) ? [] : ['primaryKey']),
          ...(sameColumnValues(roleOverridesOf(before.settings), roles) ? [] : ['columnRoles']),
          ...(sameColumnValues(settledTypesOf(before.settings.types), types)
            ? []
            : ['columnTypes']),
        ]
        if (fields.length > 0) {
          await writeAudit(tx, deps.actor, {
            entityType: 'resource',
            entityId: resourceId,
            action: 'update',
            changes: { packageId: before.packageId, fields },
          })
        }
      })
    }

    const latest = await this.newestActiveVersion(this.db, resourceId)
    const carried = readingCarried(latest, key, types)
    // A role is not part of a version's identity (ADR-063 §決定 5): changed
    // alone, the rebuild rewrites the profile and the index and the version
    // gate lets the same bytes through as the version they already are
    // Asked of the profile too: a resend after an enqueue that failed changes
    // nothing in the setting, and is how that rebuild is queued again
    const owed = !carried || !rolesSettled || !(await this.rolesCarried(resourceId, roles))
    if (!owed || (unchanged && (await this.runPending(resourceId)))) {
      return { primaryKey: key, roles, types, queued: null }
    }
    return { primaryKey: key, roles, types, queued: await this.queueRebuild(resourceId, deps, log) }
  }

  /**
   * A person's review of what a version's reading needs looked at (ii-c §8.4):
   * a choice for each column it names. Accepting is recorded and changes
   * nothing else; settling the previous type, or lifting a settled one, writes
   * the column settings — which makes a version, so only on the current one —
   * and queues the rebuild that reads it.
   *
   * The record is written once (§8.8); a second review is refused.
   */
  async reviewTypeChanges(
    resourceId: string,
    version: number,
    choices: Record<string, TypeReviewChoice>,
    deps: { queue: JobQueue; logger?: Logger; actor: AuditActor }
  ): Promise<{ queued: boolean | null }> {
    const row = await this.getRow(this.db, resourceId, version)
    if (row.state !== 'active') {
      throw new ConflictError(`v${version} of ${resourceId} is ${row.state}`)
    }
    // As the history shows them: what a purged version read is not offered back
    const changes = typeChangesShown(row.typeChanges, await this.comparedPurged(this.db, row))
    if (!changes) throw new ValidationError(`v${version} of ${resourceId} has nothing to review`)
    const reviewed = () => new ConflictError(`v${version} of ${resourceId} has been reviewed`)
    if (row.typeReview) throw reviewed()
    const named = new Set(changes.map((change) => change.column))
    const stray = Object.keys(choices).filter((column) => !named.has(column))
    if (stray.length > 0) {
      throw new ValidationError(`Not to review on v${version}: ${stray.join(', ')}`)
    }
    for (const column of named) {
      const choice = choices[column]
      if (!choice || !typeReviewChoicesFor(changes, column).includes(choice)) {
        throw new ValidationError(`Choose what to do with ${column} on v${version}`)
      }
    }

    const review: TypeReview = {
      reviewedBy: deps.actor.id,
      reviewedAt: new Date().toISOString(),
      choices,
    }
    // Recorded with the settings it chose, in one transaction: a review refused
    // as second leaves no setting behind it
    const record = async (tx: Transaction) => {
      const written = await tx
        .update(resourceVersion)
        .set({ typeReview: review, updated: sql`NOW()` })
        .where(and(eq(resourceVersion.id, row.id), isNull(resourceVersion.typeReview)))
        .returning({ id: resourceVersion.id })
      if (written.length === 0) throw reviewed()
      await recordVersionAudit(tx, resourceId, deps.actor, 'type_review', { version, choices })
    }

    const changing = [...named].filter((column) => choices[column] !== 'accept')
    if (changing.length === 0) {
      await this.db.transaction(record)
      return { queued: null }
    }
    const settings = await this.storedColumnSettings(resourceId)
    const types = { ...settledTypesOf(settings.types) }
    for (const column of changing) {
      const retyped = changes.find((change) => change.column === column && change.kind === 'type')
      if (choices[column] === 'settle-previous' && retyped?.kind === 'type' && retyped.from) {
        types[column] = retyped.from.type
      } else delete types[column]
    }
    const { queued } = await this.setColumnSettings(
      resourceId,
      { ...settings, types },
      { queue: deps.queue, logger: deps.logger, ifVersion: version, alongside: record }
    )
    return { queued }
  }

  /**
   * Whether the live profile reads these overrides: each column with one has
   * its role, and no other column still carries one. A column the rules gave
   * the same role records no override, and counts as read.
   *
   * With overrides and no profile aligned with the live columns — a table
   * interpreted before profiles, one whose profile failed, or one of the
   * previous content — they are not read: the rebuild is what makes the profile. A profile that cannot be made
   * then reads as owed for good, which costs a rebuild on each resend a person
   * makes and nothing on its own.
   */
  private async rolesCarried(
    resourceId: string,
    roles: NonNullable<ColumnSettings['roles']> | null
  ): Promise<boolean> {
    const read = await new PipelineService(this.db).getProfiledTarget(resourceId)
    // A profile of the previous content (its run's Interpret failed) says
    // nothing about this one, however well its roles happen to match
    const rows = read?.target.describesLiveContent
      ? profiledColumns(read.target.schema, read.profile)
      : null
    if (!rows) return roles === null
    // Every override needs a text column to be read on: one whose column the
    // content dropped or typed is owed too, so the apply that drops it can run
    const textColumns = new Set(rows.filter((row) => canOverrideRole(row.type)).map((r) => r.name))
    if (roles && Object.keys(roles).some((name) => !textColumns.has(name))) return false
    return rows.every((row) => {
      const role = roles && Object.hasOwn(roles, row.name) ? roles[row.name] : undefined
      return role && canOverrideRole(row.type)
        ? row.role === role
        : row.roleBasis.rule !== 'override'
    })
  }

  /**
   * The overrides to store: each one asked for anew is checked against the live
   * version — a column it has and reads as text ({@link canOverrideRole}) —
   * and refused otherwise. One left as it stood is not: the content can drop
   * the column or type it after the override was set, and the screen has no
   * row to take such an override off, so checking it would refuse every later
   * apply. It is dropped instead, as the profile already ignores it.
   */
  private async usableRoles(
    resourceId: string,
    asked: NonNullable<ColumnSettings['roles']> | null,
    stored: NonNullable<ColumnSettings['roles']> | null,
    types: Record<string, string> | null
  ): Promise<NonNullable<ColumnSettings['roles']> | null> {
    if (!asked) return null
    const schema = await this.liveSchemaOrNull(resourceId)
    const columns = schema ? columnsByName(schema) : new Map<string, ResourceColumn>()
    // By the type the column will read as under the types set with it: a
    // number settled as text takes a role, a text column settled as a number
    // gives its role up (Versioning ii-c §8.2)
    const usable = (name: string) => {
      const column = columns.get(name)
      return !!column && canOverrideRole(readTypeOf(column, types))
    }
    const refused = Object.entries(asked)
      .filter(([name, role]) => stored?.[name] !== role && !usable(name))
      .map(([name]) => name)
    if (refused.length > 0) {
      throw new ValidationError(
        `Only text columns of the current version take a role: ${refused.join(', ')}`
      )
    }
    const kept = Object.fromEntries(Object.entries(asked).filter(([name]) => usable(name)))
    return Object.keys(kept).length > 0 ? kept : null
  }

  /**
   * The settled types to store: each one asked for anew names a column of the
   * live version, and is refused otherwise (Versioning ii-c §8.2). One left as
   * it stood is kept even where the content has dropped the column: unlike a
   * role, a settled type the file no longer has is what the next version
   * reports as missing (§8.3), and dropping it here would hide that.
   */
  private async usableTypes(
    resourceId: string,
    asked: Record<string, string> | null,
    stored: Record<string, string> | null
  ): Promise<Record<string, string> | null> {
    if (!asked) return null
    const anew = Object.entries(asked).filter(([name, type]) => stored?.[name] !== type)
    if (anew.length === 0) return asked
    const live = (await this.liveSchemaOrNull(resourceId))?.columns ?? []
    const columns = new Set(live.map((c) => c.name))
    const refused = anew.filter(([name]) => !columns.has(name)).map(([name]) => name)
    if (refused.length > 0) {
      throw new ValidationError(
        `Only columns of the current version can be settled: ${refused.join(', ')}`
      )
    }
    // A shape reads as nothing else, nor its coordinates as anything but its numbers (ADR-066)
    const fixed = new Set(live.filter((c) => !canSettleColumn(c)).map((c) => c.name))
    const unsettleable = anew.filter(([name]) => fixed.has(name)).map(([name]) => name)
    if (unsettleable.length > 0) {
      throw new ValidationError(`These columns cannot be settled: ${unsettleable.join(', ')}`)
    }
    return asked
  }

  /**
   * Whether a run is on its way, or in the middle of one.
   *
   * **On its way is a job, not a status.** A row says `queued` from the moment
   * a run is asked for, and goes on saying it after the job behind it has died
   * before starting — trusted bare, that row would suppress every later resend,
   * and the settings a version never carried would have no way back; the
   * endpoint's whole recovery story rests on a resend being able to queue
   * again. The row and its job commit together (ADR-058), so the job table
   * answers exactly, however long the queue in front of it is.
   *
   * A run in flight is judged by {@link staleClaim}, the expression every other
   * claimer asks — its steps date it, and `updated` does not move when one
   * starts, so a long run whose current step is minutes old would otherwise read
   * as dead here alone and have a second rebuild queued behind it.
   */
  private async runPending(resourceId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: resourcePipeline.id })
      .from(resourcePipeline)
      .where(
        and(
          eq(resourcePipeline.resourceId, resourceId),
          or(
            and(
              eq(resourcePipeline.status, 'queued'),
              exists(readyJobsFor(this.db, PIPELINE_JOB_TYPE, resourceId))
            ),
            // In the predicate rather than the projection, which is where a
            // correlated subquery keeps its table qualification (CLAUDE.md).
            and(
              eq(resourcePipeline.status, 'processing'),
              not(staleClaim(CLAIM_STALE_AFTER_MS, sql`resource_pipeline`))
            )
          )
        )
      )
      .limit(1)
    return row !== undefined
  }

  /**
   * Whether this key could identify the resource's rows as they stand
   * (spec §6.4).
   *
   * **Asked before the setting is applied, because after is too late to say
   * anything useful.** A key the content cannot be identified by is refused at
   * the ingest and recorded as a `lake_ingest_reason` (spec §6.6) — hours later,
   * on a version that was created regardless, which to whoever applied it is
   * indistinguishable from "it did not take".
   *
   * **Three answers, not two.** A screen deciding whether to let someone apply
   * has to tell "this key will not work" from "this cannot be established" —
   * they lead to different sentences and only one of them should stop the apply.
   * `checked: false` is the second: the apply itself asks nothing of the
   * content, so a resource whose preview is missing (a revert clears it until
   * the rebuild lands) can still be settled, and refusing there would block an
   * operation the server accepts.
   *
   * **One fault is not about the content at all.** A float column cannot
   * identify a row whatever it holds ({@link canIdentifyRows}), and the apply
   * refuses it outright — so `key-float` is here to say why a key will not be
   * taken, not to warn about what an ingest would later record.
   *
   * **A key the frozen counts can answer needs no scan.** Which those are is
   * {@link frozenKeyFault}'s to say — a single column on a schema that carries
   * the counts (ADR-046, spec §6.4), the same numbers the picker offers its
   * candidates from. A combination, whose uniqueness those counts say nothing
   * about, and a schema from before them, go to the content instead.
   *
   * That read goes through {@link keyFault}, so what it answers is what the
   * ingest will: the same two questions, of the same shape of file. It is
   * guarded on the preview describing the live bytes, for the reason
   * {@link assertKeyUsable} gives about the cached schema — a run whose
   * Interpret failed leaves the previous content's preview in place.
   *
   * **Not a promise about later.** The publisher can move the columns under a
   * key that answered here, which is what the recorded reason exists for.
   *
   * **The verdict is about the key, not about what the apply would do with it.**
   * The two part company on one key: the one already stored on a float column,
   * which {@link assertKeyUsable} accepts back unchanged and this still answers
   * `key-float` for. Both are right — the apply is letting a standing key
   * stand, and the key still does not identify a row — so a caller must not
   * read a fault here as "the write will be refused".
   */
  async checkPrimaryKey(
    resourceId: string,
    settings: ColumnSettings,
    deps: { lake: LakeConfig; signal?: AbortSignal; caller?: Caller }
  ): Promise<KeyCheck> {
    const key = primaryKeyOf(settings)
    // Taking the key off always applies: there is nothing left to identify rows
    // by, which every load can do.
    if (!key) return { checked: true, primaryKey: null, fault: null }

    const schema = await this.liveSchema(resourceId)
    const columns = columnsByName(schema)
    const missing = key.filter((column) => !columns.has(column))
    if (missing.length > 0) return { checked: true, primaryKey: key, fault: 'key-missing' }

    // Before the content is read, and before the counts are: this one is about
    // the type rather than the values, so no number the interpretation recorded
    // can overturn it. Answered here as well as refused at the apply, through
    // the same function, so the two cannot come out differently.
    const types = settledTypesOf(settings.types)
    if (unusableKeyColumns(key, columns, types).length > 0) {
      return { checked: true, primaryKey: key, fault: 'key-float' }
    }

    // Read otherwise than live was — another type, another format, or a format
    // left to the values that live had named — a key column's values are not
    // the ones live holds (`001` and `1` are one integer, `13/02/2026` no date
    // month first), so nothing live recorded can say whether they identify a
    // row. Compared as the setting live froze: the same setting reads the same
    const liveTypes = settledTypesOf(await this.liveSettledTypes(resourceId))
    const setting = (map: Record<string, string> | null, column: string) =>
      map && Object.hasOwn(map, column) ? map[column] : null
    if (key.some((column) => setting(types, column) !== setting(liveTypes, column))) {
      return { checked: false, primaryKey: key, reason: 'retyped' }
    }

    const frozen = frozenKeyFault(schema, key)
    if (frozen !== undefined) return { checked: true, primaryKey: key, fault: frozen }

    return this.checkKeyAgainstPreview(resourceId, key, deps)
  }

  /**
   * The remaining half of {@link checkPrimaryKey}, read out of the live
   * interpretation's Parquet — a composite key, or a version too old to carry
   * the counts.
   *
   * Read under the bounds a version diff takes and for the same reason
   * ({@link scanBucket}): a scan over content this process did not choose the
   * size of otherwise holds the only slot, and every query and diff behind it
   * waits it out and then fails.
   */
  private async checkKeyAgainstPreview(
    resourceId: string,
    key: string[],
    deps: { lake: LakeConfig; signal?: AbortSignal; caller?: Caller }
  ): Promise<KeyCheck> {
    const preview = await this.livePreview(resourceId)
    if (typeof preview === 'string') return { checked: false, primaryKey: key, reason: preview }

    const fault = await scanBucket(
      deps.lake,
      'Key check',
      (session) =>
        keyFault(session, { parquetUrl: lakeStorageUrl(deps.lake, preview.key), keys: key }),
      deps.signal,
      deps.caller
    )
    return { checked: true, primaryKey: key, fault }
  }

  /**
   * The interpretation's Parquet, when there is one and it describes the bytes
   * the resource is serving — otherwise which of those two is not true.
   *
   * **The proof every reader that has to be sure uses.** A run whose Interpret
   * failed keeps the previous content's preview in place, and both the key check
   * and the picker's sample would then be about other bytes: one would answer
   * "unique" for a file nobody will load, the other would show rows the resource
   * does not serve.
   *
   * Through {@link schemaDescribesLiveContent}, which is that proof — including
   * the half a bare hash comparison misses: **a preview from before the source
   * hash existed has no hash to compare**, and is trusted on the run having
   * completed instead. Written out here as `sourceHash !== hash`, every
   * interpretation predating ADR-046 reads as stale for good, and the rebuild
   * the screen then offers cannot settle it.
   */
  private async livePreview(resourceId: string): Promise<{ key: string } | PreviewUnusable> {
    const [row] = await this.db
      .select({
        previewKey: resourcePipeline.previewKey,
        describesLiveContent: schemaDescribesLiveContent(this.db),
      })
      .from(resource)
      .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
      .where(eq(resource.id, resourceId))
      .limit(1)
    if (!row?.previewKey) return 'no-preview'
    return row.describesLiveContent ? { key: row.previewKey } : 'preview-stale'
  }

  /**
   * The live version's columns, or null where nothing has been interpreted yet.
   *
   * One read for every caller, because the rule it carries is one rule: the
   * columns are the ones the live *version* froze, never the resource's cached
   * interpretation (see {@link assertKeyUsable}).
   */
  private async liveSchemaOrNull(resourceId: string): Promise<ResourceSchema | null> {
    const version = await this.liveVersionNumber(this.db, resourceId)
    return version === null ? null : (await this.getRow(this.db, resourceId, version)).schema
  }

  /** The settled types the live version froze, or null where it froze none or nothing is live. */
  private async liveSettledTypes(resourceId: string): Promise<Record<string, string> | null> {
    const version = await this.liveVersionNumber(this.db, resourceId)
    return version === null ? null : (await this.getRow(this.db, resourceId, version)).settledTypes
  }

  /** {@link liveSchemaOrNull} for the callers that cannot proceed without it. */
  private async liveSchema(resourceId: string): Promise<ResourceSchema> {
    const schema = await this.liveSchemaOrNull(resourceId)
    if (!schema) {
      throw new ValidationError(
        `Resource ${resourceId} has no interpreted columns to identify rows by`
      )
    }
    return schema
  }

  /**
   * Refuse a key the resource cannot be read under: one naming columns it does
   * not have, or — where the key is being changed — one resting on a column
   * whose type cannot identify a row.
   *
   * **Against the live version's frozen schema**, not the resource's cached
   * interpretation: that one is the worker's to rewrite, and a run whose
   * Interpret failed leaves it describing the content before this one
   * (`schemaDescribesLiveContent` exists for that reason). A key picked off a
   * stale list would pass here and reach the ingest as `key-missing` — the exact
   * outcome this check is meant to pre-empt. It also answers for a resource that
   * has versions but no pipeline row, which layer 1's backfill leaves behind.
   *
   * A courtesy, not a guarantee: columns move under keys that were valid when
   * they were set, and recording that is `lake_ingest_reason`'s job (spec §6.6).
   *
   * **The type is only refused on a change**, and that is the whole of what
   * happens to a resource already keyed by a float column (spec §6.4). Its key
   * is loading rows in layer 2 today; taking it off would turn every later diff
   * back into removals and additions and cost a version to do it, which is the
   * publisher's call rather than a migration's. So the setting stands, and the
   * only two writes it still accepts are a resend of itself — the repair for an
   * enqueue that failed — and a key without the column.
   *
   * **A standing key is not re-asked about either**, and the type it rests on
   * can move: a column keyed while it read as `integer` can read as `float` in
   * the next version, which freezes the key without consulting this (spec
   * §6.4). Nothing here or at the ingest stops that — the load is not what a
   * float type breaks — so the screen is where it surfaces, as a key resting on
   * a column the picker will not let anyone choose again.
   */
  private async assertKeyUsable(
    resourceId: string,
    key: string[],
    opts: { changed: boolean; types: Record<string, string> | null }
  ): Promise<void> {
    const columns = columnsByName(await this.liveSchema(resourceId))
    const missing = key.filter((column) => !columns.has(column))
    if (missing.length > 0) {
      throw new ValidationError(`No such column in this resource: ${missing.join(', ')}`)
    }
    if (!opts.changed) return
    const unusable = unusableKeyColumns(key, columns, opts.types)
    if (unusable.length > 0) {
      throw new ValidationError(
        `A floating-point column cannot identify a row, so it cannot be part of a primary key: ${unusable.join(', ')}`
      )
    }
  }

  /**
   * Queue the rebuild that puts the derivatives back, reporting rather than
   * throwing.
   *
   * A rebuild, not an ordinary run: Fetch re-reads an external URL, so for a
   * resource reverted *because* that URL served the wrong thing, the job queued
   * to finish the retraction would publish it straight back (ADR-044 §4).
   *
   * Best-effort because the retraction has already happened — failing the
   * response over a queue that is down misstates an outcome that stands.
   */
  private async queueRebuild(
    resourceId: string,
    deps: { queue: JobQueue },
    log: Logger
  ): Promise<boolean> {
    try {
      // Every caller is an editor's request, waiting on the preview (ADR-058 §6)
      await new PipelineService(this.db, deps.queue).enqueue(resourceId, {
        rebuildOnly: true,
        priority: 'high',
        unlessWaiting: true,
      })
      return true
    } catch (err) {
      log.error({ err, resourceId }, 'Content is in place, but its rebuild was not queued')
      return false
    }
  }

  /**
   * Delete what an emptied resource still has describing the content it no
   * longer serves.
   *
   * Emptiness is what makes this safe, so it has to still hold when the delete
   * happens: an upload and the run behind it can land between reading it and
   * here, and then those derivatives belong to the new content.
   *
   * Claimed as a job, not taken from a run. A run against an empty resource is
   * a fetch that has not published yet — still empty, still the same generation
   * — so a takeover would cancel exactly the run that was about to fill it, and
   * nothing here would re-queue it. Refused instead: whatever that run writes
   * replaces these derivatives anyway.
   *
   * The generation goes to the delete as well, because an upload takes no claim
   * (ADR-044 §6) and so changes the content from outside the claim entirely.
   *
   * @returns whether everything went, or null when the resource is no longer
   *   empty — which means this had nothing to do.
   */
  private async clearEmptied(
    resourceId: string,
    ifRevision: string,
    deps: { storage: StorageAdapter; search?: SearchAdapter },
    log: Logger
  ): Promise<boolean | null> {
    const clean = async () => {
      const [now] = await this.db
        .select({ storageKey: resource.storageKey, revision: resource.contentRevision })
        .from(resource)
        .where(eq(resource.id, resourceId))
        .limit(1)
      if (now?.storageKey != null || now?.revision !== ifRevision) return null
      return this.discardRetracted(resourceId, deps, log, ifRevision)
    }

    const outcome = await withResourceClaims(this.db, [resourceId], clean)
    // `false` covers being held by a run or another job: the cleanup is simply
    // not this call's to do, and the holder writes its own derivatives.
    return outcome.status === 'ran' ? outcome.result : false
  }

  /**
   * The repair a screen can offer without remembering anything (ADR-044 §4).
   *
   * Two shapes, because an emptied resource has no content to rebuild from and
   * queueing a run against one only fails. Which applies is read here rather
   * than asked of the caller: a control that has to be told which case it is in
   * is a control whose caller has to have kept the answer, and keeping it is
   * exactly what this exists to avoid.
   *
   * The two halves answer separately. Queueing a rebuild is not doing one — the
   * run can still fail — so `queued` says a job is on its way and nothing more,
   * while `cleared` says work actually finished. Reported as one field, a caller
   * would take an enqueue for a repair, which is the inference this whole rung
   * exists to refuse.
   *
   * Null is "this half had nothing to do", never a failure, so one predicate
   * reads every rung of the ladder: neither field is `false` (see
   * {@link LadderOutcome}).
   */
  async repairDerivatives(
    resourceId: string,
    deps: {
      storage: StorageAdapter
      search?: SearchAdapter
      queue: JobQueue
      logger?: Logger
    }
  ): Promise<LadderOutcome> {
    const log = deps.logger ?? createLogger({ name: 'api' })
    const [current] = await this.db
      .select({ storageKey: resource.storageKey, revision: resource.contentRevision })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .limit(1)
    if (!current) throw new NotFoundError('Resource', resourceId)

    if (current.storageKey !== null) {
      // Layer 2 is not this rung's to put right, and there is nothing here for it
      // to do: the only operations that move the table are its own ingests and a
      // purge standing it down (spec §7.2). `null` rather than `false` — nothing
      // is owed, so the screen reads this as done.
      //
      // No claim taken either: the rebuild is queued outside one, or the run that
      // picks the job up finds the resource held and puts itself back on the
      // queue for another 30 seconds.
      return { queued: await this.queueRebuild(resourceId, deps, log), cleared: null }
    }
    return {
      queued: null,
      cleared: (await this.clearEmptied(resourceId, current.revision, deps, log)) ?? true,
    }
  }

  /**
   * Destroy what described the retracted content, reporting rather than
   * throwing.
   *
   * Past the pointer move the retraction has happened, so a failure here does
   * not make the revert one — and saying it did invites a retry of the one
   * thing that is not safe to repeat. The two are attempted independently: a
   * storage failure that took the search delete with it would leave retracted
   * text reachable from the whole catalogue, which is the exposure this rung
   * exists to close.
   */
  private async discardRetracted(
    resourceId: string,
    deps: { storage: StorageAdapter; search?: SearchAdapter },
    log: Logger,
    ifRevision?: string
  ): Promise<boolean> {
    let ok = true
    for (const [what, run] of [
      ['derivatives', () => this.discardDerivedArtifacts(resourceId, deps.storage, ifRevision)],
      [
        'indexed content',
        async () => {
          await deps.search?.deleteContent(resourceId)
          // On the row too, so a later run does not read the retracted content
          // as still indexed
          await markContentUnindexed(this.db, { resourceId })
        },
      ],
    ] as const) {
      try {
        await run()
      } catch (err) {
        ok = false
        log.error({ err, resourceId }, `Content reverted, but its ${what} outlived it`)
        // The content sweep removes what the index kept, or indexes again what
        // the resource serves now, whichever the row then calls for
        if (what === 'indexed content') {
          await markContentIndexDue(this.db, { resourceId }).catch((markErr: unknown) =>
            log.error({ err: markErr, resourceId }, 'Could not mark the content index as owed')
          )
        }
      }
    }
    return ok
  }

  /**
   * Whether what the resource serves is already the content of `version`.
   *
   * Answered through {@link sameVersionIdentity}, the definition the pipeline's
   * create gate uses (ADR-046 §3). The two ask one question — is this content,
   * read this way, already what is recorded — and a second spelling here stops
   * agreeing the day the identity gains a field. In ii-b that field is the
   * primary key, and the disagreement would be a destination differing only in
   * its key answered as already restored, with its interpretation never coming
   * back and nothing failing.
   *
   * A purged version answers false whatever its row still says: the hash stays
   * on the tombstone, the content does not.
   */
  private async liveIsVersionContent(
    resourceId: string,
    version: number,
    live: VersionIdentity
  ): Promise<boolean> {
    const [row] = await this.db
      .select({
        hash: resourceVersion.hash,
        format: resourceVersion.format,
        keyColumns: resourceVersion.lakeKeyColumns,
        settledTypes: resourceVersion.settledTypes,
        schema: resourceVersion.schema,
        state: resourceVersion.state,
      })
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, version)))
      .limit(1)
    if (!row || row.state === 'purged') return false
    const settledTypes = settledTypesOf(row.settledTypes)
    if (!sameVersionIdentity({ ...row, settledTypes }, live)) return false
    // The same types can read the same bytes to other formats and digits — they
    // come from the values and the version before (Versioning ii-c §8.2) — so a
    // destination read otherwise than live is a revert with work to do
    return (
      !settledTypes ||
      sameSettledReads(
        row.schema,
        await this.liveSchemaOrNull(resourceId),
        Object.keys(settledTypes)
      )
    )
  }

  /**
   * The version holding what is live now, if any version holds it.
   *
   * Where the live pointer is standing. The pointer names an object and a
   * version owns one (ADR-043 §1), so the answer is the version that owns the
   * live key — and only where nothing owns it is it the newest version sharing
   * the live hash. Content can repeat (ADR-046 §3), so hash alone would answer
   * yes for any version holding those bytes.
   *
   * **The fallback is not a legacy branch.** Fetch publishes a fresh key even
   * for content that did not change, and the gate then creates no version, so
   * an object nobody owns is the ordinary outcome of re-fetching an unchanged
   * URL (ADR-044 §4). It answers correctly there — no version was created
   * precisely because the content matched the latest active one, so the newest
   * match is that version. What defeats it is a row an old-style revert set
   * aside above live holding the same hash, which the conversion removes.
   *
   * `states` is the caller's, because the two ask it from different places. A
   * revert asks among active versions: it is looking for what to step off, and
   * a version it superseded on an earlier pass must not be found again or
   * repeated content would leave it stepping in place. A purge asks among
   * everything not yet purged, because the row it is asking about is its own
   * and has already left `active`.
   *
   * Undefined when no version holds the live content and no hash matches it —
   * a file uploaded but never created, or a creation the kill cut off. There is
   * nothing to step back from, and the newest version is the right place to
   * land.
   */
  private async liveVersion(
    db: Database | Transaction,
    resourceId: string,
    live: { storageKey: string | null; hash: string | null },
    states: VersionState[]
  ): Promise<number | undefined> {
    // Asked without the state filter on purpose. A version outside the states
    // the caller asked about still owns the object — one being purged, say —
    // and the truthful answer is then "none of those", not the next row that
    // happens to share the hash. Filtered, a revert asking among active
    // versions while live stands on a `purging` one is told it is standing
    // somewhere older, and steps off everything down to and including it.
    if (live.storageKey) {
      const [owner] = await db
        .select({ version: resourceVersion.version, state: resourceVersion.state })
        .from(resourceVersion)
        .where(
          and(
            eq(resourceVersion.resourceId, resourceId),
            eq(resourceVersion.storageKey, live.storageKey),
            sql`${resourceVersion.state} <> 'purged'`
          )
        )
        .limit(1)
      if (owner) {
        return states.includes(owner.state) ? owner.version : undefined
      }
    }

    // Nothing owns it: an unchanged re-fetch published a fresh key the gate
    // created no version for, so no version names what live names. Hash is all
    // there is to go on, and the newest match is the one stood on.
    if (!live.hash) return undefined
    const [row] = await db
      .select({ version: resourceVersion.version })
      .from(resourceVersion)
      .where(
        and(
          eq(resourceVersion.resourceId, resourceId),
          inArray(resourceVersion.state, states),
          eq(resourceVersion.hash, live.hash)
        )
      )
      .orderBy(desc(resourceVersion.version))
      .limit(1)
    return row?.version
  }

  /**
   * Put the live pointer back on the newest surviving version's content, or
   * empty the resource when none survives.
   *
   * **A purge's way of retracting content, and no longer a revert's** (ADR-043
   * §5). A purge destroys the object it steps off and cannot publish a version
   * carrying it forward — there would be nothing to carry — so it steps down,
   * where a revert issues the destination as a new version (ADR-044 §4).
   *
   * Restored through the same mover as every other writer (ADR-043), onto the
   * version's own object: nothing rewrites a version file, so there is nothing
   * to copy out first, and the move is the whole restore.
   *
   * Where it lands needs no bound from the caller: the version being purged has
   * already left the active set by the time this runs, marked `purging`, so
   * "the newest active version" is the one below it.
   *
   * @returns the version restored, or null when the resource was emptied.
   * @throws ConflictError when the pointer moved while this was running. Both
   *   callers go on to delete the preview and the indexed content, which
   *   describe whatever is live — so treating a lost move as a restore deletes
   *   the derivatives of the content that won. Uploads do not take the claim
   *   (ADR-044 §6), which is what leaves this reachable while one is held.
   */
  /**
   * A purge's own note that it has discarded the derivatives and not yet asked
   * for them back.
   *
   * Its own key because nothing else means the same thing. `contentIndexed` is
   * the nearest existing one, and it is set whenever indexing did not happen —
   * an unsupported format, a draft, a step that failed — none of which is a
   * purge owing a rebuild.
   */
  private async setPurgeRebuildPending(
    resourceId: string,
    pending: boolean,
    db: Database | Transaction = this.db
  ): Promise<void> {
    await db.execute(sql`
      UPDATE resource_pipeline
      SET metadata = COALESCE(metadata, '{}'::jsonb) ||
            ${JSON.stringify({ purgeRebuildPending: pending })}::jsonb
      WHERE resource_id = ${resourceId}
    `)
  }

  /** Whether the resource's pipeline row says so; `contentIndexed` is the last run's record. */
  private async pipelineFlag(
    resourceId: string,
    key: 'purgeRebuildPending' | 'contentIndexed'
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ value: sql<boolean | null>`${resourcePipeline.metadata} -> ${key}::text` })
      .from(resourcePipeline)
      .where(eq(resourcePipeline.resourceId, resourceId))
      .limit(1)
    return row?.value === true
  }

  /**
   * Whether the preview, text and index the resource carries were read from
   * `version`, which is not the live one. By the version the interpretation
   * recorded; one from before it recorded any is told by its hash, where the
   * live content has another.
   */
  private async derivativesReadFrom(
    resourceId: string,
    version: { version: number; hash: string | null }
  ): Promise<boolean> {
    const meta = resourcePipeline.metadata
    const [read] = await this.db
      .select({ id: resourcePipeline.id })
      .from(resourcePipeline)
      .innerJoin(resource, eq(resource.id, resourcePipeline.resourceId))
      .where(
        and(
          eq(resourcePipeline.resourceId, resourceId),
          or(
            sql`${meta}->'sourceVersion' = to_jsonb(${version.version}::int)`,
            and(
              sql`${meta}->'sourceVersion' IS NULL`,
              sql`${meta}->>'sourceHash' = ${version.hash}`,
              sql`${resource.hash} IS DISTINCT FROM ${version.hash}`
            )
          )
        )
      )
      .limit(1)
    return read !== undefined
  }

  /** Whether the resource still serves an object — read after a purge, which
   *  may have left it with nothing to derive from. */
  private async hasLiveContent(resourceId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ storageKey: resource.storageKey })
      .from(resource)
      .where(eq(resource.id, resourceId))
      .limit(1)
    return !!row?.storageKey
  }

  /** Newest version still standing, which a purge of the live one falls back to. */
  private async newestActiveVersion(db: Database | Transaction, resourceId: string) {
    const [prev] = await db
      .select()
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.state, 'active')))
      .orderBy(desc(resourceVersion.version))
      .limit(1)
    return prev ?? null
  }

  /**
   * Issue a version's content as the newest version, and serve it (ADR-044 §4).
   *
   * The whole of a revert's write. The destination keeps its row untouched; a
   * copy of its bytes becomes a version of its own, and the pointer moves onto
   * that copy. Copied rather than shared because a version owns the object it
   * names (ADR-046 §3) — two rows on one key would leave a purge of either
   * taking the other's content.
   *
   * The copy is made before the transaction and stays outside it: its
   * write-ahead record is what reclaims the object when the rest does not
   * commit, and a rollback would take the record with it (ADR-045).
   *
   * Inside, the pointer moves before the row is inserted. The insert reads the
   * format off the resource, and the format belonging to this version is the
   * destination's — a version is those bytes under that label (ADR-046 §6), so
   * with the writes the other way round the new row would record whichever
   * label the retracted content was carrying.
   *
   * **`retracting` is what separates the two callers.** A revert is retracting
   * content: the resource stops being what it was and becomes the destination,
   * so its label and its interpretation move to the destination's along with
   * the bytes. The conversion (ADR-044 §4) is not — the destination already
   * owns the live object, so the served bytes do not change and nothing about
   * how the resource describes itself may either. Told it was a revert, it
   * relabels a resource the user has since renamed, and wipes the live
   * interpretation to match a destination row that has none (the vintage with
   * set-aside rows predates versions recording a schema), with no rebuild
   * queued to put it back.
   *
   * @returns the version number issued.
   * @throws ConflictError when the destination was claimed for purge, or the
   *   pointer moved, while this was running. Both leave the copy to the sweep.
   */
  private async publishVersionContent(
    resourceId: string,
    claim: ResourceClaim | null,
    destination: { version: number; storageKey: string },
    current: { packageId: string; storageKey: string | null; hash: string | null },
    storage: StorageAdapter,
    /** Null when nothing is retracted: the content is only given a version */
    retracting: { actor: AuditActor } | null
  ): Promise<number> {
    const versionKey = getStorageKey(current.packageId, resourceId, randomUUID())
    await copyObject(this.db, storage, destination.storageKey, versionKey)

    return this.db.transaction(async (tx) => {
      // Locked and read again: the pre-claim check is only good while nothing
      // can change the row, and claiming a purge takes no pipeline claim. A
      // destination claimed in between would have this publishing bytes someone
      // asked to have destroyed, under a number the purge does not recognise.
      const [row] = await tx
        .select()
        .from(resourceVersion)
        .where(
          and(
            eq(resourceVersion.resourceId, resourceId),
            eq(resourceVersion.version, destination.version)
          )
        )
        .limit(1)
        .for('update')
      if (!row || row.state === 'purged' || row.state === 'purging') {
        throw new ConflictError(
          `Version ${destination.version} of ${resourceId} is ${row?.state ?? 'gone'}; ` +
            `it cannot be restored`
        )
      }

      const version = await nextVersionNumber(tx, resourceId)

      const published = await publishLiveContent(tx, resourceId, {
        key: versionKey,
        previousKey: current.storageKey,
        hash: row.hash,
        size: row.size,
        previousHash: current.hash,
        // Omitted entirely when not retracting, which leaves the columns alone —
        // passing the resource's own values back would still mint a generation
        // for a label nobody changed.
        ...(retracting
          ? { format: row.format, keyColumns: row.lakeKeyColumns, settledTypes: row.settledTypes }
          : {}),
        claim,
      })
      if (!published) {
        throw new ConflictError(`Resource ${resourceId} changed while being restored; retry`)
      }

      const inserted = await insertVersionIfHeld(tx, claim, {
        resourceId,
        version,
        storageKey: versionKey,
        size: row.size!,
        hash: row.hash!,
        origin: 'revert',
        // Where this content came from, which nothing can work out later.
        restoredFrom: destination.version,
        // Carried across rather than left for the rebuild to work out again: a
        // version file never changes, so its interpretation cannot have, and
        // the copy is the same file. The rebuild would reach the same answer
        // minutes later and only if it completes. Guarded on the label it was
        // read under, which a retracting caller has just written and a
        // converting one has not.
        schema: row.schema,
        schemaFormat: row.format,
      })
      if (!inserted) {
        throw new ConflictError(`Resource ${resourceId} changed while being restored; retry`)
      }

      await copyVersionFileMetadata(tx, resourceId, destination.version, version)
      await copyScanHold(tx, destination.storageKey, versionKey)

      if (retracting) {
        await this.adoptVersionInterpretation(tx, resourceId, row)
        await auditRevert(tx, retracting.actor, resourceId, current.packageId, {
          restoredFrom: destination.version,
          version,
        })
      }
      return version
    })
  }

  /**
   * Leave the resource serving nothing — the two callers that retract content
   * with nothing to put in its place.
   *
   * A revert with no destination named reaches it in its own transaction and
   * under the claim; a purge of the only surviving version reaches it inside
   * the purge's own work. No version is issued either way: there is no content
   * to carry forward, and a version of nothing is not a thing the history can
   * hold.
   *
   * **The claim is the difference, and it belongs to the revert.** Its sibling
   * branch moves the pointer only while the claim is held, and this is the more
   * destructive of the two — a revert taken over mid-flight must not be the
   * thing that empties the resource. A purge has already claimed the resource
   * by other means (ADR-028) and passes none.
   *
   * **The revert's use of it is not covered by a test.** Losing the claim has
   * to happen between the revert taking it and this statement, and there is
   * nothing of ours in between to hang a trigger on.
   */
  private async clearLiveContent(
    db: Database | Transaction,
    resourceId: string,
    current: { storageKey: string | null; hash?: string | null },
    claim?: ResourceClaim | null
  ): Promise<null> {
    // Through the mover like every other pointer move: unconditional, this
    // would clear a pointer an upload had moved since (uploads take no claim,
    // ADR-044 §6) and leave the retracted object tracked by nothing.
    const emptied = await publishLiveContent(db, resourceId, {
      key: null,
      previousKey: current.storageKey,
      hash: null,
      size: null,
      previousHash: current.hash ?? null,
      claim,
    })
    if (!emptied) {
      throw new ConflictError(`Resource ${resourceId} changed while being emptied; retry`)
    }
    await this.adoptVersionInterpretation(db, resourceId, null)
    return null
  }

  private async restoreLiveFromVersions(
    db: Database | Transaction,
    resourceId: string,
    current: { storageKey: string | null; hash?: string | null }
  ): Promise<typeof resourceVersion.$inferSelect | null> {
    const prev = await this.newestActiveVersion(db, resourceId)

    if (!prev) return this.clearLiveContent(db, resourceId, current)

    // Straight at the version's own object, rather than a copy of it made to
    // carry the `resources/` prefix (ADR-043 §1). The bytes are the same either
    // way — nothing rewrites a version file — so the copy bought nothing but a
    // storage round trip between two database writes, which is what forced the
    // caller to step versions off and put them back on failure.
    const published = await publishLiveContent(db, resourceId, {
      key: prev.storageKey,
      previousKey: current.storageKey,
      hash: prev.hash!,
      size: prev.size!,
      previousHash: null,
      // The version's own, not the label the resource is carrying: a version is
      // those bytes read under that format (ADR-046 §6), so putting the content
      // back and leaving the label is putting back half of it. It is also what
      // stops the version gate seeing a difference and filing these bytes again
      // under a new number. The key and the types are the same argument (spec
      // §6.4, §8.2).
      format: prev.format,
      keyColumns: prev.lakeKeyColumns,
      settledTypes: prev.settledTypes,
    })
    // The mover parked this operation's own object on the way out, so nothing
    // is stranded by leaving.
    if (!published) {
      throw new ConflictError(`Resource ${resourceId} changed while being restored; retry`)
    }
    await this.adoptVersionInterpretation(db, resourceId, prev)
    return prev
  }

  /**
   * Point the resource's cached interpretation at the version now live.
   *
   * `resource_pipeline.metadata.schema` is the live version's columns and
   * `sourceHash` is the proof it describes those bytes — readers compare it to
   * `resource.hash`. Left alone, restoring puts back the content and leaves both
   * describing the version just retracted: the same half-restore that carrying
   * `format` across avoids, and the one the caller cannot see, because the
   * suggestion path reads the schema on its own (`parseResourceSchema` over
   * the pipeline metadata) without the preview key whose absence makes the
   * query path refuse.
   *
   * Taken from the version rather than derived again. A version file never
   * changes, so its interpretation cannot have — the rebuild the caller queues
   * arrives at the same answer, minutes later and only if it completes.
   *
   * A version with no interpretation (non-tabular, or never interpreted) leaves
   * the resource with none, which is what it has.
   *
   * The table profile (ADR-063) is not on the version, so it is not carried
   * across. Every caller discards what was derived from the retracted content
   * as well, the profile with it (`discardDerivedArtifacts`), and the rebuild it
   * queues makes a new one.
   *
   * The column names are in the resource's search document, so an adoption
   * that changes them marks it, in the same statement as the write. Clearing
   * the content queues no rebuild to notice the names it took away.
   */
  private async adoptVersionInterpretation(
    db: Database | Transaction,
    resourceId: string,
    restored: { schema: ResourceSchema | null; hash: string | null } | null
  ): Promise<void> {
    const schema = restored?.schema ?? null
    await db.execute(sql`
      WITH before AS (
        SELECT id, ${schemaColumnNames(sql`metadata`)} AS columns
        FROM resource_pipeline WHERE resource_id = ${resourceId}::uuid FOR UPDATE
      ),
      moved AS (
        UPDATE resource_pipeline p
        SET metadata = ${
          schema
            ? sql`COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({
                schema,
                sourceHash: restored!.hash,
              })}::jsonb`
            : sql`COALESCE(metadata, '{}'::jsonb) - 'schema' - 'sourceHash'`
        },
            updated = NOW()
        FROM before b
        WHERE p.id = b.id
        RETURNING b.columns IS DISTINCT FROM ${schemaColumnNames(sql`p.metadata`)} AS renamed
      )
      UPDATE resource SET doc_sync_due_at = NOW()
      FROM moved WHERE resource.id = ${resourceId}::uuid AND moved.renamed
    `)
  }

  /**
   * Destroy what was derived from the content being retracted, and the pointers
   * that name it.
   *
   * Four artifacts, not one. The preview lives in a column; the document text
   * and the text head runs before it kept apart (ADR-040) live in `metadata` and the
   * table profile's artifact (ADR-063) in `profile`, and being referenced there
   * the sweep would never take them either — so a purge that dropped only the
   * preview left an extract of the purged content in the bucket, still readable
   * through the suggestion path. A purge cannot end with the content still
   * readable, which is the whole of ADR-043 §5.
   *
   * Destroyed immediately for both callers: a purge because destroying it is
   * the point, a revert because the artifacts describe the very file the caller
   * asked to stop serving. But the pointer is cleared and the key parked in one
   * statement first (ADR-045 §4), so a storage delete that fails is repaired by
   * the sweep within the hour rather than leaving an extract of retracted
   * content in the bucket with nothing naming it and nothing to reclaim it.
   * That is the only durable repair a revert with no version left to restore
   * has — there is no content for a pipeline run to rebuild from.
   *
   * Each pointer is cleared only if it still names the key that was read, the
   * way every other pointer here moves: a run taken over for being stale could
   * have written a newer preview since, and clearing that would take its object
   * away from it.
   */
  private async discardDerivedArtifacts(
    resourceId: string,
    storage: StorageAdapter,
    ifRevision?: string
  ): Promise<void> {
    const [pipe] = await this.db
      .select({
        id: resourcePipeline.id,
        keys: sql<
          (string | null)[]
        >`ARRAY[${sql.join(pipelineObjectKeys('resource_pipeline'), sql`, `)}]`,
      })
      .from(resourcePipeline)
      .where(eq(resourcePipeline.resourceId, resourceId))
      .limit(1)

    const keys = (pipe?.keys ?? []).filter((k): k is string => !!k)
    if (keys.length === 0) return

    const detached = await this.db.execute(sql`
      WITH cleared AS (
        UPDATE resource_pipeline
        SET ${clearPipelineObjectKeys(pipe!.keys)}, updated = NOW()
        WHERE id = ${pipe!.id}::uuid AND ${onRevision(resourceId, ifRevision)}
        RETURNING id
      ),
      -- The profile goes too, and the search document carries its vocabulary (ADR-073)
      marked AS (
        UPDATE resource SET doc_sync_due_at = NOW()
        WHERE id = ${resourceId}::uuid AND EXISTS (SELECT FROM cleared)
      ),
      parked AS (
        INSERT INTO orphaned_object (key, expires_at)
        SELECT v.key, ${PARKED_UNTIL}
        FROM (VALUES ${sql.join(
          keys.map((k) => sql`(${k}::text)`),
          sql`, `
        )}) AS v(key), cleared
        ON CONFLICT (key) DO NOTHING
      )
      SELECT id FROM cleared
    `)

    // Nothing detached means the caller's premise expired between reading it
    // and here, so these keys are something else's now.
    if (detached.rows.length === 0) return

    // The records above are the safety net, not the plan: these objects go now.
    // A sweep that finds them already gone deletes nothing and drops the record.
    await storage.deleteMany(keys)
  }

  /**
   * Take an AI abstract written from `version` off the resource (ADR-053).
   *
   * The abstract quotes the file it was written from, and the search document
   * and the vector are built from it, so leaving it would keep serving what the
   * purge made unobtainable. Nothing regenerates it on the way out: the rebuild
   * after a purge runs only when content remains, and Summarize writes nothing
   * for a private package or without a provider.
   *
   * Asked of the abstract's own version rather than of whether this version is
   * live: one written from a middle version outlives the pointer moving on, and
   * a column keyed that way is no part of {@link discardDerivedArtifacts}.
   *
   * A person's text is theirs and stays. Only what described the text goes:
   * `hidden` is an editor's decision about the resource, and a standing refusal
   * (`skip*`) is about the version now served, which the next run must not pay
   * for again. Retried, the meta no longer names the version and nothing is written.
   *
   * Rows a refusal was recorded on before `skipVersion` existed carry the
   * refused version and generation in `version` and `genKey`, so the text's own
   * version is unknown; those go whichever version is purged, since keeping
   * purged text is the failure. The stamp moves to `skipVersion` / `skipGenKey`
   * first, where Summarize and the estimate read it once `version` is gone.
   */
  private async discardSummaryOf(resourceId: string, version: number): Promise<void> {
    const meta = resource.summaryMeta
    const legacyRefusal = sql`${meta}->>'skipReason' IN ('rejected', 'format-mismatch') AND ${meta}->'skipVersion' IS NULL`
    const restamped = sql`${meta} || CASE WHEN ${legacyRefusal}
      THEN jsonb_strip_nulls(jsonb_build_object('skipVersion', ${meta}->'version', 'skipGenKey', ${meta}->'genKey'))
      ELSE '{}'::jsonb END`
    await this.db
      .update(resource)
      .set({
        summary: null,
        summaryMeta: sql`(${restamped}) - ${sql.param(SUMMARY_TEXT_META_KEYS)}::text[]`,
        docSyncDueAt: sql`NOW()`,
        embeddingDueAt: embeddingDueIf(sql`${publicSummary} IS NOT NULL`),
      })
      .where(
        and(
          eq(resource.id, resourceId),
          sql`${meta}->>'source' IS DISTINCT FROM 'human'`,
          or(sql`${meta}->'version' = to_jsonb(${version}::int)`, legacyRefusal)
        )
      )
  }

  private async getRow(db: Database | Transaction, resourceId: string, version: number) {
    const [row] = await db
      .select()
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.version, version)))
      .limit(1)
    if (!row) throw new NotFoundError('Resource version', `${resourceId}/v${version}`)
    return row
  }
}
