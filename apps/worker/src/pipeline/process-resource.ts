/**
 * KUKAN Pipeline — Resource Processing Orchestrator
 * Runs Fetch → Version → Interpret → Lake → Index → Summarize. Every step after
 * Fetch records
 * its own failure and lets the pipeline continue: only the canonical file is
 * critical, and each derivative can be rebuilt on the next run.
 *
 * Version comes before everything that reads the content (ADR-046). The bytes
 * are settled first, and every interpretation of them is then made from a file
 * that cannot change — so a step that fails leaves work a later run can redo
 * identically, rather than a derivative of content nothing kept.
 */

import type { Database } from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import {
  LAKE_INGEST_JOB_TYPE,
  PIPELINE_JOB_TYPE,
  rootCauseMessage,
  carriesFileMetadata,
  isDocumentFormat,
  type JobPriority,
  type PipelineJobPayload,
} from '@kukan/shared'
import { isSearchWriteUnavailable } from '@kukan/search-adapter'
import { withResourceClaim } from '@kukan/api/services/pipeline/pipeline-claim'
import { HeavyShortOfMemoryError, WorkerStoppingError } from '../heavy/process'
import { abandonsRun } from './run/abandons-run'
import { RunCancelledError, StepTracker } from './run/step-tracker'
import { heldContext } from './run/held-context'
import { executeFetch } from './steps/fetch'
import { documentTextMetadata, executeInterpret } from './steps/interpret'
import { downloadAndRecordFileMetadata, recordFileMetadata } from './steps/file-metadata'
import { executeLake, type LakeStepOptions } from './steps/lake'
import { executeIndexContent } from './steps/index-content'
import {
  executeSummarize,
  recordSkip,
  type SummaryDeps,
  type SummaryInput,
} from './steps/summarize'
import type { PipelineContext } from './run/types'
import { CLAIM_RETRY_DELAY_S } from '@/config'

/**
 * Process a resource through the full pipeline.
 * Each step is recorded in resource_pipeline_step.
 * Interpret/Index failures are caught so the pipeline can still complete.
 *
 * @param job - The job's payload, whole: a retry is queued with it unchanged
 * @param db - Database instance for pipeline state management (resource_pipeline tables)
 * @param queue - Job queue for requeueing rate-limited fetches
 * @param priority - The priority the job was taken at, kept by its requeue. A
 *   `high` one is a run someone waits for: a busy host does not put it behind
 *   the runs waiting on it, unless it loses the next free slot too
 * @param attempts - How many times the queue has taken the job, this time
 *   included
 */
export async function processResource(
  job: PipelineJobPayload,
  ctx: PipelineContext,
  db: Database,
  queue: JobQueue,
  priority?: JobPriority,
  attempts = 1
): Promise<void> {
  const { resourceId } = job
  // The job as it came, whole. Dropped, `rebuildOnly` turns the retry into an
  // ordinary run, which for a resource reverted because its URL served the
  // wrong thing publishes it again (ADR-044 §4); dropped, `reprocessAll` lets
  // another reprocess start under this one. Folded into the same job already
  // waiting: one run after the holder reads everything the requests asked about.
  //
  // With the job's earlier takes, not this one: a requeue ends the job, and a
  // clean count would undo its attempts. After a worker dies mid-run the lease
  // hands the job out before its claim goes stale, so a run that kills its
  // worker would otherwise come back for ever. The take that requeues costs
  // nothing, so a job that waits on a holder or a host never nears dead.
  const requeue = (delaySeconds: number, payload: PipelineJobPayload = job) =>
    queue.enqueue(PIPELINE_JOB_TYPE, payload, {
      delaySeconds,
      unlessWaiting: true,
      priority,
      attempts: Math.max(0, attempts - 1),
    })
  const outcome = await withResourceClaim(db, resourceId, (claim) =>
    // The context the steps get is this run's: the writes that leave the
    // database carry the claim check the row-level ones get for free.
    runPipeline(job, new StepTracker(db, claim), heldContext(ctx, claim, db), queue, {
      priority,
      requeue,
    })
  )

  // Held by another run or a purge (ADR-044). This job has to come back: the
  // holder read the content it read, so a replacement that arrived after it
  // started would otherwise never be processed — the job would be dropped and
  // nothing would record that work was outstanding. Requeued with a delay
  // rather than retried, so a long run is not spun on. A resource with no
  // pipeline row is the other refusal, and there is nothing to come back for.
  // Kept as it came, turn and all: the payload cannot tell a run still owed
  // its one try at the free slot from one that has lost it and queued.
  if (outcome.status === 'held') await requeue(CLAIM_RETRY_DELAY_S)
}

/** The run itself, with the resource already claimed for its duration. */
async function runPipeline(
  job: PipelineJobPayload,
  tracker: StepTracker,
  ctx: PipelineContext,
  queue: JobQueue,
  {
    priority,
    requeue,
  }: {
    priority?: JobPriority
    requeue: (delaySeconds: number, payload?: PipelineJobPayload) => Promise<string>
  }
): Promise<void> {
  const { resourceId, rebuildOnly = false, indexOnly = false } = job
  await tracker.beginRun()

  try {
    // Step 1: Fetch — download external URL to Storage (uploads already there)
    const fetchStepId = await tracker.startStep('fetch')
    // Neither a rebuild nor a reindex fetches: both work from the object held
    const fetchResult = await executeFetch(
      resourceId,
      ctx,
      rebuildOnly || indexOnly,
      job.fetchTurn ? 'held-turn' : priority === 'high' ? 'next-slot' : 'turn',
      job.redirectWaits
    )

    if (fetchResult.status === 'superseded') {
      // A newer run replaced the content while this one was fetching, and owns
      // the resource from here. Its bytes are already parked; the pipeline row
      // is left alone because that run is the one describing it.
      await tracker.skipStep(fetchStepId)
      return
    }

    if (fetchResult.status === 'deferred') {
      // Rate-limited — requeue with delay and revert pipeline to 'queued'. A turn's
      // job is not due before it, so a long line does not scale the workers up.
      await Promise.all([
        tracker.skipStep(fetchStepId),
        tracker.updateStatus('queued'),
        requeue(fetchResult.inSeconds, {
          ...job,
          fetchTurn: true,
          ...(fetchResult.redirectWaits && { redirectWaits: fetchResult.redirectWaits }),
        }),
      ])
      return
    }

    await ctx.requestFileScan({
      resourceId,
      storageKey: fetchResult.storageKey,
      hash: fetchResult.hash,
      arrived: fetchResult.arrived,
    })
    await tracker.completeStep(fetchStepId)

    // Step 2: Version — record the canonical file as a version, which usually
    // means naming the object Fetch just wrote rather than copying it
    // (ADR-043 §1). Nothing has read the content yet: the version is settled
    // from the bytes alone, and what they mean is worked out afterwards
    // (ADR-046).
    // Non-critical: a failed version create is recorded but never fails the pipeline.
    const versionStepId = await tracker.startStep('version')
    let versionCreated = false
    try {
      const versionResult = await ctx.createVersion({
        resourceId,
        packageId: fetchResult.packageId,
        currentStorageKey: fetchResult.storageKey,
        contentHash: fetchResult.hash,
        contentSize: fetchResult.size,
        claim: tracker.claim,
      })
      versionCreated = versionResult.created
      if (versionResult.created) {
        await tracker.completeStep(versionStepId)
      } else {
        await tracker.skipStep(versionStepId)
      }
    } catch (err) {
      if (abandonsRun(err)) throw err
      await tracker.failStep(versionStepId, (err as Error).message)
    }

    // Step 3: Interpret — read the created version, generate Parquet preview
    // Non-critical: failures are recorded but don't fail the pipeline
    //
    // Read from the version rather than the live object, whether or not this run
    // is the one that created it: content that was already there is interpreted
    // from the version holding it, which is how a version whose earlier
    // interpretation failed gets another attempt. Its format comes from the same
    // row for the same reason — a label the user has since changed describes
    // what the next create will be read as, not these bytes (ADR-046).
    let interpretResult: Awaited<ReturnType<typeof executeInterpret>> = null
    // Set by the hook below. Layer 2 now loads from the table interpretation
    // wrote to local disk, so its step is recorded from inside the
    // interpretation — ordered after this one, since steps are read by
    // `started_at`.
    let lakeRan = false
    let derivativesReused = false
    // Held for the Summarize step, which reads the same settled bytes rather
    // than the live object (ADR-046). Null means no version holds this run's
    // content, and there is nothing to describe.
    let summarySource: Awaited<ReturnType<typeof ctx.versionForContent>> = null
    const interpretStepId = await tracker.startStep('interpret')
    try {
      const version = await ctx.versionForContent(resourceId, fetchResult.hash)
      summarySource = version
      // Read once a version, as its file never changes; read again where
      // somebody asked for the derivatives to be made again
      const readsFileMetadata =
        !indexOnly &&
        version !== null &&
        carriesFileMetadata(version.format) &&
        (rebuildOnly || !(await ctx.hasFileMetadata(resourceId, version.version)))
      // What a reindex can index from in place of interpreting these bytes again
      const stored =
        indexOnly && version && !versionCreated
          ? await ctx.storedInterpretation(resourceId, fetchResult.hash, version.version)
          : null
      if (version === null) {
        // Nothing holds this run's content: the creation failed, or the pointer
        // moved and another run is describing the resource now. The previous
        // preview is left in place rather than cleared — it still describes some
        // content, and this run has none to replace it with.
        await tracker.skipStep(interpretStepId)
      } else if (stored) {
        // Only the index is asked for, and the row holds what interpreting
        // these bytes left: Index reads that instead (ADR-021)
        interpretResult = stored
        await tracker.skipStep(interpretStepId)
      } else if (
        // A rebuild is somebody asking for the derivatives to be made again
        // (ADR-044 §4). It is the lever for the case the row cannot see — a
        // preview whose object went missing reads here as a preview — so it is
        // the one run that never takes the row's word for it. A reindex the
        // row could not serve has its index owed a run all the same.
        !rebuildOnly &&
        !indexOnly &&
        !versionCreated &&
        (await ctx.derivativesDescribe(resourceId, fetchResult.hash, version.version))
      ) {
        // Everything downstream was made from these same bytes — Index too, so
        // it is skipped with this one: the two are one answer about one content.
        derivativesReused = true
        // But for the embedded metadata, which a version read before it was
        // kept has none of
        if (readsFileMetadata) {
          await downloadAndRecordFileMetadata(ctx, resourceId, version)
        }
        await tracker.skipStep(interpretStepId)
      } else {
        // A document's interpretation downloads the file, and hands it over
        if (readsFileMetadata && !isDocumentFormat(version.format)) {
          await downloadAndRecordFileMetadata(ctx, resourceId, version)
        }
        interpretResult = await executeInterpret(
          resourceId,
          fetchResult.packageId,
          {
            storageKey: version.storageKey,
            size: version.size,
            reading: version.reading,
          },
          version.format,
          ctx,
          {
            // Persisted here rather than waiting for the result: the
            // interpretation may not reach one, and this answer is right
            // whether or not it does.
            onEncoding: (encoding) => tracker.mergeMetadata({ encoding }),
            ...(readsFileMetadata && {
              onFile: (path) => recordFileMetadata(ctx, resourceId, version.version, path),
            }),
            onTable: async (parquetPath) => {
              lakeRan = true
              await runLakeStep(tracker, queue, ctx, {
                resourceId,
                sourcePath: parquetPath,
                contentHash: fetchResult.hash,
              })
            },
          }
        )
        if (interpretResult === null) {
          await tracker.skipStep(interpretStepId)
          // The interpretation produces nothing for this format (an image).
          // Clear any stale values a previous run left behind — e.g. a resource
          // that was a CSV (with a schema + Parquet preview) and was then replaced
          // with a PDF must not keep reporting the old schema as queryable.
          // (A transient failure throws instead and is caught below, where
          // the previous preview is intentionally preserved.)
          await tracker.updateInterpretResult(null, {}, null)
        } else {
          await tracker.completeStep(interpretStepId)
          await tracker.updateInterpretResult(
            interpretResult.previewKey,
            {
              ...(interpretResult.encoding && { encoding: interpretResult.encoding }),
              // A document's text (ADR-040), where it is one
              ...(interpretResult.documentText &&
                documentTextMetadata(interpretResult.documentText)),
              // The unit a feed page is read in (ADR-055); absent where the
              // interpretation wrote no Parquet.
              ...(interpretResult.rowGroupRows !== undefined && {
                rowGroupRows: interpretResult.rowGroupRows,
              }),
              // Persist the column schema (ADR-032) when one was generated (CSV/TSV).
              ...(interpretResult.schema ? { schema: interpretResult.schema } : {}),
              // Ties the preview to the bytes it was built from, so a later run or
              // the backfill can tell whether it describes a given version
              // (ADR-043 layer 2). The version this read was found by that same
              // measurement, so it is not a second pass over the file.
              sourceHash: fetchResult.hash,
              // And the version: the same bytes can be another version, read
              // as another format or keyed another way, and what was made for
              // one is not the other's (ADR-046)
              sourceVersion: version.version,
            },
            // The table profile (ADR-063), which only the live version has
            interpretResult.profile ?? null
          )
          // The packs changed while this read the table: a refresh then may
          // have passed it over, having found no profile yet, and the one just
          // written is under the old packs. A rebuild queued now waits on this
          // run's claim and reads the table under the new ones (ADR-073 §決定 4)
          if (
            interpretResult.vocabularyPacks &&
            !samePacks(interpretResult.vocabularyPacks, (await ctx.vocabularyPacks?.()) ?? [])
          ) {
            await queue.enqueue(
              PIPELINE_JOB_TYPE,
              { resourceId, rebuildOnly: true },
              { unlessWaiting: true, priority: 'low' }
            )
          }
          // And onto the version itself, which is where the interpretation
          // belongs (ADR-046). Still written to the pipeline row above: the
          // readers of ADR-032 go through it, and moving them to the version is
          // a change of its own.
          if (interpretResult.schema) {
            await ctx.recordVersionSchema({
              resourceId,
              version: version.version,
              schema: interpretResult.schema,
              noTableReason: interpretResult.reason,
              readingProposal: interpretResult.readingProposal,
            })
          }
        }
      }
    } catch (err) {
      if (abandonsRun(err)) throw err
      await tracker.failStep(interpretStepId, (err as Error).message)
    }

    // Step 4: Lake — recorded above, from inside the interpretation, whenever
    // there was a table to load. Nothing to load means nothing ran, and the
    // step says so: a non-tabular resource, a format with no preview, or an
    // interpretation that failed before it produced one.
    if (!lakeRan) {
      await tracker.skipStep(await tracker.startStep('lake'))
    }

    // Step 5: Index — extract text content and index to search engine
    // Non-critical: failures are recorded but don't fail the pipeline
    if (derivativesReused) {
      // Indexed from these same bytes already; extracting them again would
      // write the documents that are there. The metadata is left alone — it is
      // the record of that indexing, and this run has nothing to add to it.
      await tracker.skipStep(await tracker.startStep('index'))
    } else {
      await runIndexStep(resourceId, tracker, ctx, fetchResult, interpretResult)
    }

    // Step 6: Summarize — write the resource's abstract (ADR-053).
    //
    // Deliberately outside the `derivativesReused` skip the two steps above
    // share: an abstract can be missing from content that has not changed —
    // every resource in a catalog that has just switched generation on is —
    // and the step's own hash is what tells the two apart.
    // A failed interpretation does not stop this: the step reads the record of
    // each step to decide which artifacts describe this content, and the
    // originals it may still send need none of them.
    // Not for a reindex: an index is all it was asked for, and an abstract this
    // content is missing would be billed to a button about search (ADR-053)
    if (ctx.summary && summarySource && !indexOnly) {
      await runSummarizeStep(tracker, ctx.summary, {
        resourceId,
        packageId: fetchResult.packageId,
        version: summarySource.version,
        storageKey: summarySource.storageKey,
        // The version's label where it has one; a version created before the
        // format was recorded is silent rather than formatless (ADR-046 §6).
        format: summarySource.format ?? fetchResult.format,
        size: summarySource.size,
        claim: tracker.claim,
      })
    }

    await tracker.updateStatus('complete')
  } catch (err) {
    // A killed run records nothing: the resource was taken from it, and
    // `cancelled` is already on the row (ADR-044 §4).
    if (err instanceof RunCancelledError) return
    // A stop is not this content failing: nothing is recorded, and the job
    // fails so that another task runs it again
    if (err instanceof WorkerStoppingError) throw err
    // Whatever was thrown has to say something: this is the row the resource
    // page reads, and the alternative is a step recorded as failed with no
    // reason. Editors see it in full; everyone else gets a generic message.
    const message = rootCauseMessage(err)
    // The run's record first. Both writes can fail, and of the two states a
    // half-done catch can leave, `error` over a step still reading `running` is
    // the one that at least says the run is over.
    await tracker.updateStatus('error', message)
    // Whichever steps were in flight are the ones that failed: Fetch, or a later
    // step the container's shortage cut short — the rest catch their own and
    // carry on. Recording from what is open, rather than by naming a step, is
    // what lets each of them record itself.
    await tracker.failOpenStep(message)
    // The container was short, which is the moment's and not the content's:
    // recorded, and the job failed so the queue runs it again after its delay
    if (err instanceof HeavyShortOfMemoryError) throw err
  }
}

/**
 * Extract the resource's text and index it, and record the step (ADR-021).
 *
 * Non-critical like the interpretation before it: a failure is recorded and the
 * run carries on. `contentIndexed` is written for anything that did not index,
 * so the row says which of the two it was rather than leaving the previous
 * run's answer standing.
 *
 * A failure because the search backend was unavailable raises the resource's
 * content index mark, which the hourly sweep turns into another run: the job
 * itself succeeds, and an uploaded resource is never fetched again, so nothing
 * else would come back for it. A failure that is the file's is not marked — it
 * would fail the same way on every run.
 */
async function runIndexStep(
  resourceId: string,
  tracker: StepTracker,
  ctx: PipelineContext,
  fetchResult: { packageId: string; storageKey: string; format: string | null },
  interpretResult: Awaited<ReturnType<typeof executeInterpret>>
): Promise<void> {
  const stepId = await tracker.startStep('index')
  const mark = await tracker.contentIndexMark()
  let owed = false
  // Whether the content documents were replaced or removed: every path that
  // writes them, or leaves none, removes what was there first
  let replaced = false
  const indexCtx: PipelineContext = {
    ...ctx,
    async deleteContent(id) {
      await ctx.deleteContent(id)
      replaced = true
    },
  }
  try {
    const indexResult = await executeIndexContent(
      resourceId,
      fetchResult.packageId,
      fetchResult.storageKey,
      fetchResult.format,
      interpretResult,
      indexCtx
    )
    if (indexResult) {
      await tracker.completeStep(stepId)
      await tracker.mergeMetadata({ ...indexResult })
    } else {
      await tracker.skipStep(stepId)
      await tracker.mergeMetadata({ contentIndexed: false })
    }
  } catch (err) {
    if (abandonsRun(err)) throw err
    await tracker.failStep(stepId, (err as Error).message)
    await tracker.mergeMetadata({ contentIndexed: false })
    owed = isSearchWriteUnavailable(err)
  }
  if (owed) {
    await tracker.raiseContentIndexMark()
    return
  }
  // A marked resource whose step kept the content as it was — a dataset no
  // longer active — may be keeping what a revert or a delete failed to remove.
  // Removed here; after a failed interpretation nothing says what the content
  // should be, so the mark waits for a run that reads it.
  if (!replaced && mark !== null && interpretResult !== null) {
    try {
      await indexCtx.deleteContent(resourceId)
    } catch (err) {
      if (abandonsRun(err)) throw err
      // Left marked either way; raised afresh only when the backend was down
      if (isSearchWriteUnavailable(err)) await tracker.raiseContentIndexMark()
      return
    }
  }
  if (replaced) await tracker.lowerContentIndexMark(mark)
}

/**
 * Load the interpreted table into DuckLake and record the step (ADR-043 layer 2).
 *
 * Called from inside the interpretation, while the table it loads is still on
 * local disk. Non-critical, and rebuildable from layer 1 — so a failure is
 * recorded and the run carries on, which is why this settles its own step
 * rather than letting anything propagate to the interpretation around it.
 */
async function runLakeStep(
  tracker: StepTracker,
  queue: JobQueue,
  ctx: PipelineContext,
  opts: LakeStepOptions
): Promise<void> {
  const lakeStepId = await tracker.startStep('lake')
  try {
    const lakeResult = await executeLake(opts, ctx)
    if (lakeResult.status === 'ingested') {
      await tracker.completeStep(lakeStepId)
    } else if (lakeResult.status === 'skipped') {
      await tracker.skipStep(lakeStepId)
    } else {
      // Queued, because the next run creates its own newer version and the
      // ordering guard then refuses this one for good — after which the pair
      // can never be diffed.
      await tracker.failStep(lakeStepId, lakeResult.error.message)
      // Ids only: the handler reads the version row and interprets its file
      // again, so a message carrying anything else could only disagree with it
      // (ADR-046).
      await queue.enqueue(LAKE_INGEST_JOB_TYPE, {
        resourceId: opts.resourceId,
        version: lakeResult.version,
      })
    }
  } catch (err) {
    if (abandonsRun(err)) throw err
    await tracker.failStep(lakeStepId, (err as Error).message)
  }
}

/**
 * Write the resource's abstract, and record the step (ADR-053).
 *
 * Best-effort like the two steps before it, with one distinction it has to
 * keep: the provider refusing the file is the resource's answer and is written
 * to the row for the page to show, while the provider being slow or throttled
 * is this run's and is recorded as a failed step. Writing the second as the
 * first would put "we do not summarize this file" on a resource over a bad
 * minute.
 */
async function runSummarizeStep(
  tracker: StepTracker,
  deps: SummaryDeps,
  input: SummaryInput
): Promise<void> {
  const stepId = await tracker.startStep('summarize')
  try {
    const outcome = await executeSummarize(input, deps)
    if (outcome.status === 'written') {
      // The write marked the row's document and vector (ADR-053 §9.2); the
      // handler asks for both at the end of the run. Index writes only the
      // content chunks, never this document — nothing else brings the abstract
      // to the keyword leg.
      await tracker.completeStep(stepId)
      return
    }
    // A write returned above; this is the rest, and none of it changed the
    // document. A write whose indexing failed on an earlier run left its mark,
    // which the sweep comes back for — so nothing here is queued to restate it.
    if (outcome.status === 'skipped') {
      // Everything the step calls skipped is about the file, so it goes on the
      // resource, where the page shows it as the reason there is no abstract.
      // A refusal of the moment throws instead, and is recorded below.
      await recordSkip(input, deps, outcome.reason, outcome)
    }
    await tracker.skipStep(stepId)
  } catch (err) {
    if (abandonsRun(err)) throw err
    await tracker.failStep(stepId, (err as Error).message)
  }
}

/** Whether two settings of the packs name the same packs, in whatever order. */
const samePacks = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().every((p, i) => p === [...b].sort()[i])
