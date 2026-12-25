/**
 * KUKAN Pipeline Service (API-side)
 * Handles enqueue and status queries — Worker-side execution is separate.
 */

import {
  eq,
  and,
  count,
  desc,
  exists,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  max,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import {
  packageTable,
  resource,
  resourcePipeline,
  resourcePipelineStep,
  resourceVersion,
} from '@kukan/db'
import {
  NotFoundError,
  ValidationError,
  PIPELINE_JOB_TYPE,
  REINDEX_JOB_TYPE,
  primaryKeyOf,
  resourceSchemaSchema,
  tableProfileSchema,
} from '@kukan/shared'
import type {
  ColumnRoleRow,
  ColumnSettings,
  JobPriority,
  PipelineStatus,
  ResourceSchema,
  TableProfile,
} from '@kukan/shared'
import { countReadyJobs, readyJobsMatching, type EnqueueOptions, type JobQueue } from '@kukan/queue'

/**
 * Validate `resource_pipeline.metadata.schema` (persisted by the Interpret step,
 * ADR-032), returning null when absent or malformed so unverified data never
 * leaks to callers.
 */
export function parseResourceSchema(metadata: unknown): ResourceSchema | null {
  const schema = (metadata as { schema?: unknown } | null | undefined)?.schema
  const parsed = resourceSchemaSchema.safeParse(schema)
  return parsed.success ? parsed.data : null
}

/**
 * The encoding the interpretation read the file in, where it recorded one.
 *
 * Written beside the schema by the Interpret step; absent on rows from before
 * it was. What reads it is the feed's row-size estimate, which measures the
 * source file and serves it as UTF-8 (ADR-055).
 */
export function parseSourceEncoding(metadata: unknown): string | null {
  const encoding = (metadata as { encoding?: unknown } | null | undefined)?.encoding
  return typeof encoding === 'string' ? encoding : null
}

/** The document text artifact's key, where the Interpret step wrote one. */
export function parseDocumentTextKey(metadata: unknown): string | null {
  const key = (metadata as { documentTextKey?: unknown } | null | undefined)?.documentTextKey
  return typeof key === 'string' ? key : null
}

/**
 * Where a document's text is read from, for the suggestion and the abstract
 * (ADR-040, ADR-053): its text artifact where that has any text, or the text
 * head a run from before `documentTextBytes` kept as an object of its own
 * (`legacy`), until the row is interpreted again. Null where there is no text.
 * {@link hasDocumentText} is the same in SQL.
 */
export function documentTextOf(metadata: unknown): { key: string; legacy?: true } | null {
  const { documentTextBytes: bytes, textHeadKey } =
    (metadata as Record<string, unknown> | null | undefined) ?? {}
  if (typeof bytes === 'number') {
    const key = parseDocumentTextKey(metadata)
    return bytes > 0 && key ? { key } : null
  }
  return typeof textHeadKey === 'string' && textHeadKey ? { key: textHeadKey, legacy: true } : null
}

/**
 * {@link documentTextOf}, as a condition on a pipeline row's metadata: the
 * key as well as the bytes, since a purge clears the key and leaves the bytes.
 */
export function hasDocumentText(metadata: SQL | AnyColumn): SQL {
  return sql`CASE WHEN ${metadata}->>'documentTextBytes' IS NOT NULL
    THEN (${metadata}->>'documentTextBytes')::bigint > 0
      AND COALESCE(${metadata}->>'documentTextKey', '') <> ''
    ELSE COALESCE(${metadata}->>'textHeadKey', '') <> '' END`
}

/**
 * Rows in one row group of the preview Parquet, where the interpretation
 * recorded it.
 *
 * The unit a page is read in, not a property of the table: a Parquet read
 * decodes a whole group to hand out one row of it, so the feed keeps a page
 * inside one (ADR-055). Absent on previews written before it was recorded —
 * the feed then reads the footer, and failing that pages by bytes alone
 * (`pageRowsWithin`).
 *
 * {@link NO_ROW_GROUP_FIGURE} reads back as null.
 */
function parseRowGroupRows(metadata: unknown): number | null {
  const rows = (metadata as { rowGroupRows?: unknown } | null | undefined)?.rowGroupRows
  return typeof rows === 'number' && Number.isInteger(rows) && rows > 0 ? rows : null
}

/**
 * Recorded where a preview was asked for its row group size and had no single
 * figure to give: its groups disagree, or the object is gone. It takes the
 * preview out of the migration's candidates without claiming a size, and
 * reads back as null.
 */
export const NO_ROW_GROUP_FIGURE = 0

/** Runs per transaction in a bulk enqueue: few statements, row locks held briefly. */
const ENQUEUE_BATCH_SIZE = 500

/** Runs one person's unowned drafts may have on their way before the rest go in at low. */
export const UNOWNED_DRAFT_RUNS_AT_NORMAL = 20

/** The resources a reprocess of every resource reaches (`enqueueAll`). Made on use: tests mock `@kukan/db`. */
const reachedByEnqueueAll = () =>
  and(eq(resource.state, 'active'), inArray(packageTable.state, ['active', 'draft']))

/**
 * A resource's format as the reprocess of every resource counts and narrows by
 * it: lowercased and trimmed on both sides, since a stored format may keep the
 * spaces it was typed with and the request's are trimmed.
 */
const formatKey = () => sql<string>`lower(btrim(${resource.format}))`

export class PipelineService {
  constructor(
    private db: Database,
    private queue?: JobQueue
  ) {}

  private requireQueue(): JobQueue {
    if (!this.queue) {
      throw new ValidationError('Job queue is required to enqueue pipelines')
    }
    return this.queue
  }

  /**
   * Put these resources' pipeline rows back to `queued`, keeping the
   * previewKey/metadata a finished run left until the worker starts. Returns
   * the ids it marked.
   *
   * Chosen from `resource`, in id order, for the reasons `ensureClaimable`
   * (pipeline-claim.ts) gives for the same statement: a resource deleted since
   * the caller listed it drops out instead of refusing the batch on its
   * foreign key, and writers that share rows take their locks in one order.
   */
  private async markQueued(tx: Transaction, resourceIds: string[]): Promise<Set<string>> {
    const result = await tx.execute(sql`
      INSERT INTO resource_pipeline (resource_id, status)
      SELECT id, ${'queued' satisfies PipelineStatus} FROM resource
      WHERE id = ANY(${sql.param(resourceIds)}::uuid[])
      ORDER BY id
      ON CONFLICT (resource_id) DO UPDATE SET status = excluded.status, error = NULL, updated = NOW()
      RETURNING resource_id AS "resourceId"
    `)
    return new Set((result.rows as { resourceId: string }[]).map((r) => r.resourceId))
  }

  /**
   * The priority each of these resources' runs goes in at, given the one asked
   * for. Anyone signed in can make a draft that belongs to no organization
   * (ADR-039), so its runs never go in at high, and past a number of them the
   * rest go in at low: one person must not hold up everyone else's
   * (ADR-058 §6). Counted without a lock, so requests side by side may pass
   * the number by a few.
   */
  private async prioritiesFor(
    tx: Transaction,
    resourceIds: string[],
    asked: JobPriority | undefined
  ): Promise<(resourceId: string) => JobPriority | undefined> {
    // Unset, the queue decides: a handler's job keeps the place of what set it off
    if (asked === undefined || asked === 'low') return () => asked
    const unownedDraft = and(eq(packageTable.state, 'draft'), isNull(packageTable.ownerOrg))
    const drafts = await tx
      .select({ id: resource.id, creator: packageTable.creatorUserId })
      .from(resource)
      .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
      .where(and(inArray(resource.id, resourceIds), unownedDraft))
    const creatorOf = new Map(drafts.map((d) => [d.id, d.creator]))
    const runs = new Map<string | null, number>()
    for (const creator of new Set(creatorOf.values())) {
      const theirs = tx
        .select({ id: sql`${resource.id}::text` })
        .from(resource)
        .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
        .where(
          and(
            creator === null
              ? isNull(packageTable.creatorUserId)
              : eq(packageTable.creatorUserId, creator),
            unownedDraft
          )
        )
      runs.set(creator, await countReadyJobs(tx, PIPELINE_JOB_TYPE, theirs))
    }
    return (resourceId) => {
      const creator = creatorOf.get(resourceId)
      if (creator === undefined) return asked
      const ahead = runs.get(creator) ?? 0
      runs.set(creator, ahead + 1)
      return ahead < UNOWNED_DRAFT_RUNS_AT_NORMAL ? 'normal' : 'low'
    }
  }

  /**
   * Create or reset a pipeline for a resource and enqueue processing.
   * Returns the queue job ID.
   *
   * The row and the job commit together (ADR-058): a row left `queued` with
   * no job behind it is one nothing will ever process. Given `tx`, both are
   * written in it, and whoever opened it with `queue.transaction` wakes the
   * worker after the commit.
   *
   * With `unlessWaiting`, a run of the same kind that no worker has taken yet
   * stands for this one (its id is returned): it reads the resource when it
   * starts, so a second would only repeat it. Ignored with `tx`, as the
   * queue's contract asks: the caller's writes are ones the run is to see.
   */
  async enqueue(
    resourceId: string,
    opts: { rebuildOnly?: boolean } & Pick<EnqueueOptions, 'tx' | 'priority' | 'unlessWaiting'> = {}
  ): Promise<string> {
    const queue = this.requireQueue()
    const { tx: callerTx, priority, unlessWaiting, ...job } = opts
    const write = async (tx: Transaction) => {
      // The id as the row spells it: a request may write it in capitals, and
      // jobs are matched to their resource by the text of the id
      const [id] = await this.markQueued(tx, [resourceId])
      if (!id) throw new NotFoundError('Resource', resourceId)
      const priorityOf = await this.prioritiesFor(tx, [id], priority)
      return queue.enqueue(
        PIPELINE_JOB_TYPE,
        { resourceId: id, ...job },
        { tx, priority: priorityOf(id), unlessWaiting: unlessWaiting && !callerTx }
      )
    }
    return callerTx ? write(callerTx) : queue.transaction(this.db, write)
  }

  /**
   * Enqueue pipeline processing for all active resources.
   * Individual enqueue failures are counted but do not stop the batch.
   * Draft packages are included: their document resources carry the text-head
   * artifact a bulk reprocess must regenerate (ADR-040 addendum); the Index
   * step still keeps draft content out of the search index (ADR-039).
   *
   * @param opts.rebuildOnly - work from the object each resource already holds
   *   rather than fetching its URL again (ADR-044 §4). Applied only where
   *   there is one: a resource with no stored object has nothing to rebuild
   *   from and would fail in Fetch, so it is fetched as before.
   * @param opts.formats - only resources whose format is one of these, compared
   *   case-insensitively: a format whose reading changed (spec phase-excel-tables
   *   §7.2). Omitted, every resource.
   */
  async enqueueAll(
    opts: { rebuildOnly?: boolean; formats?: readonly string[] } = {}
  ): Promise<{ enqueued: number; failed: number }> {
    const resources = await this.db
      .select({
        id: resource.id,
        hasStoredContent: isNotNull(resource.storageKey).mapWith(Boolean),
      })
      .from(resource)
      .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
      .where(
        and(
          reachedByEnqueueAll(),
          opts.formats &&
            inArray(
              formatKey(),
              opts.formats.map((f) => f.toLowerCase())
            )
        )
      )

    const { enqueued, failed } = await this.enqueueMany(
      resources.map((r) => ({
        id: r.id,
        rebuildOnly: opts.rebuildOnly && r.hasStoredContent,
        reprocessAll: true,
      })),
      // The whole catalog, whoever asks: nobody waits for any one run (ADR-058 §6)
      { priority: 'low' }
    )
    return { enqueued, failed: failed.length }
  }

  /**
   * The formats of the resources {@link enqueueAll} reaches, lowercased as it
   * compares them, with how many of each: what a reprocess is narrowed by.
   * A resource with no format is in none of them.
   */
  async formatCounts(): Promise<{ format: string; count: number }[]> {
    const format = formatKey()
    return this.db
      .select({ format, count: count() })
      .from(resource)
      .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
      .where(and(reachedByEnqueueAll(), sql`${format} <> ''`))
      .groupBy(format)
      .orderBy(desc(count()), format)
  }

  /**
   * Enqueue many runs, a batch per transaction: one refusal costs its batch,
   * not the rest, and each batch is two statements however large it is. A
   * resource deleted since it was listed is skipped, counted in neither.
   */
  async enqueueMany(
    items: { id: string; rebuildOnly?: boolean; indexOnly?: boolean; reprocessAll?: boolean }[],
    opts: Pick<EnqueueOptions, 'priority'> = {}
  ): Promise<{ enqueued: number; failed: { id: string; reason: unknown }[] }> {
    const queue = this.requireQueue()
    // One run per resource: the upsert cannot touch the same row twice
    const unique = [...new Map(items.map((item) => [item.id, item])).values()]
    let enqueued = 0
    const failed: { id: string; reason: unknown }[] = []
    for (let i = 0; i < unique.length; i += ENQUEUE_BATCH_SIZE) {
      const batch = unique.slice(i, i + ENQUEUE_BATCH_SIZE)
      try {
        // A resource deleted since it was listed is neither: it has nothing to run
        enqueued += await queue.transaction(this.db, async (tx) => {
          const marked = await this.markQueued(
            tx,
            batch.map((item) => item.id)
          )
          const runs = batch.filter((item) => marked.has(item.id))
          const priorityOf = await this.prioritiesFor(tx, [...marked], opts.priority)
          const byPriority = new Map<JobPriority | undefined, typeof runs>()
          for (const item of runs) {
            const priority = priorityOf(item.id)
            const same = byPriority.get(priority)
            if (same) same.push(item)
            else byPriority.set(priority, [item])
          }
          for (const [priority, items] of byPriority) {
            await queue.enqueueMany(
              PIPELINE_JOB_TYPE,
              items.map((item) => ({
                resourceId: item.id,
                rebuildOnly: item.rebuildOnly,
                indexOnly: item.indexOnly,
                reprocessAll: item.reprocessAll,
              })),
              { tx, priority }
            )
          }
          return runs.length
        })
      } catch (reason) {
        failed.push(...batch.map((item) => ({ id: item.id, reason })))
      }
    }
    return { enqueued, failed }
  }

  /**
   * Get pipeline status with steps for a resource.
   */
  async getStatus(resourceId: string) {
    // Not the profile: the dashboard polls this, and nothing it shows is in it
    const { profile: _profile, ...columns } = getTableColumns(resourcePipeline)
    const [pipeline] = await this.db
      .select(columns)
      .from(resourcePipeline)
      .where(eq(resourcePipeline.resourceId, resourceId))
      .limit(1)

    if (!pipeline) {
      return null
    }

    const steps = await this.db
      .select()
      .from(resourcePipelineStep)
      .where(eq(resourcePipelineStep.pipelineId, pipeline.id))
      .orderBy(resourcePipelineStep.startedAt)

    return { ...pipeline, steps }
  }

  /**
   * Resolve the inputs needed to run a server-side query (ADR-032 Part B) in a
   * single read: the preview Parquet storage key, the validated column schema,
   * and whether they describe the resource's current bytes. Returns null when
   * the resource has no pipeline row; each field is null when absent. Whether
   * the whole is queryable is `isQueryable`'s call.
   */
  /**
   * The document text artifact the last run wrote, and whether that run read
   * the bytes the resource holds now — a failed Interpret keeps the previous
   * artifact, as it keeps the previous preview. Null where there is none.
   */
  async getDocumentText(resourceId: string): Promise<DocumentTextTarget | null> {
    return (await this.getDocumentTexts([resourceId])).get(resourceId) ?? null
  }

  /** {@link getDocumentText} of several resources at once, keyed by resource; those without are absent. */
  async getDocumentTexts(resourceIds: string[]): Promise<Map<string, DocumentTextTarget>> {
    if (resourceIds.length === 0) return new Map()
    const rows = await this.db
      .select({
        resourceId: resourcePipeline.resourceId,
        metadata: resourcePipeline.metadata,
        describesLiveContent: schemaDescribesLiveContent(this.db),
      })
      .from(resourcePipeline)
      .innerJoin(resource, eq(resource.id, resourcePipeline.resourceId))
      .where(inArray(resourcePipeline.resourceId, resourceIds))

    const targets = new Map<string, DocumentTextTarget>()
    for (const row of rows) {
      const key = parseDocumentTextKey(row.metadata)
      if (!key) continue
      const { documentTextBytes: bytes, sourceHash } = row.metadata as {
        documentTextBytes?: unknown
        sourceHash?: unknown
      }
      targets.set(row.resourceId, {
        key,
        hasText: bytes !== 0,
        describesLiveContent: row.describesLiveContent,
        // Only asked where it is not the live one: the version holding the bytes
        // it was read from, the latest of them where a revert made two
        sourceVersion:
          row.describesLiveContent || typeof sourceHash !== 'string'
            ? null
            : await this.versionHolding(row.resourceId, sourceHash),
      })
    }
    return targets
  }

  private async versionHolding(resourceId: string, hash: string): Promise<number | null> {
    const [row] = await this.db
      .select({ version: max(resourceVersion.version) })
      .from(resourceVersion)
      .where(and(eq(resourceVersion.resourceId, resourceId), eq(resourceVersion.hash, hash)))
    return row?.version ?? null
  }

  async getQueryTarget(resourceId: string): Promise<QueryTarget | null> {
    const [row] = await this.db
      .select(queryTargetFields(this.db))
      .from(resourcePipeline)
      .innerJoin(resource, eq(resource.id, resourcePipeline.resourceId))
      .where(eq(resourcePipeline.resourceId, resourceId))
      .limit(1)
    return row ? toQueryTarget(row) : null
  }

  /**
   * {@link getQueryTarget} with the table profile (ADR-063), for the readers
   * that show columns' roles. One read: the worker rewrites the two together,
   * and a schema and a profile read apart can be from two interpretations.
   * The profile is null where its columns do not line up with the schema's.
   *
   * Apart from {@link getQueryTarget} because that one is read per query and
   * per feed page, and a profile carries every listed column's values.
   */
  async getProfiledTarget(
    resourceId: string
  ): Promise<{ target: QueryTarget; profile: TableProfile | null } | null> {
    const [row] = await this.db
      .select({ ...queryTargetFields(this.db), profile: resourcePipeline.profile })
      .from(resourcePipeline)
      .innerJoin(resource, eq(resource.id, resourcePipeline.resourceId))
      .where(eq(resourcePipeline.resourceId, resourceId))
      .limit(1)
    if (!row) return null
    const target = toQueryTarget(row)
    const profile = parseTableProfile(row.profile)
    const aligned = profile?.columns.length === target.schema?.columns.length
    return { target, profile: aligned ? profile : null }
  }
}

/** What {@link toQueryTarget} reads, off a select that joins the pipeline row to its resource. */
export function queryTargetFields(db: Database) {
  return {
    previewKey: resourcePipeline.previewKey,
    metadata: resourcePipeline.metadata,
    describesLiveContent: schemaDescribesLiveContent(db),
    columnSettings: resource.columnSettings,
  }
}

export function toQueryTarget(row: {
  previewKey: string | null
  metadata: unknown
  describesLiveContent: boolean
  columnSettings: ColumnSettings
}): QueryTarget {
  return {
    previewKey: row.previewKey,
    schema: parseResourceSchema(row.metadata),
    encoding: parseSourceEncoding(row.metadata),
    rowGroupRows: parseRowGroupRows(row.metadata),
    describesLiveContent: row.describesLiveContent,
    primaryKey: primaryKeyOf(row.columnSettings),
  }
}

/**
 * Each profiled column named by the schema it was built with (ADR-063), or
 * null where there is no profile to name.
 */
export function profiledColumns(
  schema: ResourceSchema | null,
  profile: TableProfile | null
): ColumnRoleRow[] | null {
  if (!schema || !profile?.columns.length) return null
  return schema.columns.map((column, i) => {
    const { role, roleBasis, vocabulary, inferred } = profile.columns[i]
    return {
      name: column.name,
      type: column.type,
      role,
      roleBasis,
      ...(vocabulary && { vocabulary }),
      ...(inferred && { inferred }),
    }
  })
}

/**
 * Validate `resource_pipeline.profile` (ADR-063), returning null when absent or
 * malformed — including a role or rule this reader does not know, which a
 * newer worker can write. The profile is for showing, so losing it costs a
 * column of the field list and nothing else.
 */
export function parseTableProfile(profile: unknown): TableProfile | null {
  const parsed = tableProfileSchema.safeParse(profile)
  return parsed.success ? parsed.data : null
}

export interface DocumentTextTarget {
  key: string
  /** False where no block has any text: a scan, or a document of images. */
  hasText: boolean
  /** Whether the artifact was extracted from the bytes the resource holds now. */
  describesLiveContent: boolean
  /**
   * Where it was not, the version it was extracted from; null where that is
   * the live one, or where no version holds those bytes any more.
   */
  sourceVersion: number | null
}

export interface QueryTarget {
  previewKey: string | null
  schema: ResourceSchema | null
  /** The encoding the source file was read in, where the interpretation said. */
  encoding: string | null
  /** Rows in one row group of the preview, where the interpretation recorded it. */
  rowGroupRows: number | null
  /** Whether the preview/schema were built from the bytes the resource holds now. */
  describesLiveContent: boolean
  /** Columns the publisher designated as the primary key (ADR-043 ii-b), if any. */
  primaryKey: string[] | null
}

/**
 * The key to show for the table served now, or null where the setting names a
 * column that table does not have: the setting outlives the file it was made
 * for, and must not name a purged file's columns (ADR-043 §5).
 */
export function shownPrimaryKey(target: QueryTarget | null): string[] | null {
  const names = new Set(target?.schema?.columns.map((column) => column.name))
  return target?.primaryKey?.every((name) => names.has(name)) ? target.primaryKey : null
}

/**
 * Whether `metadata.schema` (and the preview beside it) was built from the
 * bytes the resource holds now.
 *
 * **A failed interpretation keeps the previous preview and schema without
 * failing the run**, so after a content replacement the stored pair can
 * describe the old bytes. `sourceHash` is the proof; the fallback trusts a
 * completed run for previews from before the source hash existed — all of
 * which predate the rename (ADR-046), hence `'extract'`, not `'interpret'`.
 */
export function schemaDescribesLiveContent(db: Database) {
  // COALESCE: a null resource hash makes the comparison NULL, not false
  return sql<boolean>`COALESCE(
    ${resourcePipeline.metadata}->>'sourceHash' = ${resource.hash}
    OR (
      ${resourcePipeline.metadata}->>'sourceHash' IS NULL
      AND ${resourcePipeline.status} = 'complete'
      AND ${exists(
        db
          .select({})
          .from(resourcePipelineStep)
          .where(
            and(
              eq(resourcePipelineStep.pipelineId, resourcePipeline.id),
              eq(resourcePipelineStep.stepName, 'extract'),
              eq(resourcePipelineStep.status, 'complete')
            )
          )
      )}
    ),
    false
  )`
}

/**
 * Single source of truth for "can this resource be queried" (ADR-032): a
 * preview Parquet plus a schema with at least one column, both describing the
 * resource's current content. A persisted schema alone is not enough — an
 * interpretation that produced no table stores an empty schema with no
 * Parquet, purging a version can drop the preview while the schema stays
 * behind, and a replacement whose interpretation failed keeps the previous
 * (now stale) pair.
 */
export function isQueryable(
  target: QueryTarget | null
): target is QueryTarget & { previewKey: string; schema: ResourceSchema } {
  return (
    target?.previewKey != null &&
    target.schema != null &&
    target.schema.columns.length > 0 &&
    target.describesLiveContent
  )
}

/**
 * Whether a reprocess of every resource is still on its way: the rebuild that
 * starts it, or a run it fanned out. Another would empty the content index
 * under them, so it waits until this one is done. Runs queued for any other
 * reason — an upload, the health check's refetch — are not counted.
 */
export async function reprocessAllPending(db: Database): Promise<boolean> {
  const found = await Promise.all([
    readyJobsMatching(db, REINDEX_JOB_TYPE, sql`'{"includeContent": true}'::jsonb`).limit(1),
    readyJobsMatching(db, PIPELINE_JOB_TYPE, sql`'{"reprocessAll": true}'::jsonb`).limit(1),
  ])
  return found.some((rows) => rows.length > 0)
}
