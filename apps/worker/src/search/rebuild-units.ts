/**
 * One resource's sections, written again for a rebuild of the search tables
 * (ADR-061 stage 1; docs/specs/jp/phase-search-postgresql.md §6.3).
 *
 * The Index step as a run would take it, from what the last interpretation
 * left and with the content index's writes taken out: OpenSearch is not
 * touched, and nothing is interpreted again. Under the resource's claim, as
 * every writer of its derivatives is (ADR-044), so a run in flight cannot
 * have its sections put back to the older ones.
 */

import type { Database } from '@kukan/db'
import { MAX_ATTEMPTS, type JobQueue } from '@kukan/queue'
import { REBUILD_SEARCH_UNITS_JOB_TYPE, contentTypeOf, type Logger } from '@kukan/shared'
import { withResourceClaims } from '@kukan/api/services/pipeline/pipeline-claim'
import { removeContentUnits } from '@kukan/api/services/search/pg-content-units'
import { recordRebuiltResource } from '@kukan/api/services/search/pg-search-rebuild'
import { executeIndexContent } from '../pipeline/steps/index-content'
import { claimKeeper } from '../pipeline/run/held-context'
import type { PipelineContext } from '../pipeline/run/types'
import { HeavyShortOfMemoryError, WorkerStoppingError } from '../heavy/process'
import { analyseAndWriteUnits } from './write-units'
import { CLAIM_RETRY_DELAY_S } from '@/config'

/** Datasets are gathered once at the rebuild's end, not by each of its resources */
const NO_GATHER = { regather: false } as const

export async function rebuildSearchUnits(
  job: { rebuildId: string; resourceId: string },
  deps: {
    ctx: PipelineContext
    db: Database
    queue: JobQueue
    log: Logger
    /** How many times the queue has taken the job, this time included */
    attempts?: number
  }
): Promise<void> {
  const { rebuildId, resourceId } = job
  const { db, queue, log, attempts = 1 } = deps
  let failure: string | null
  try {
    const outcome = await withResourceClaims(db, [resourceId], (claims) =>
      writeSections(
        resourceId,
        {
          ...deps.ctx,
          ...(claims[0] && { keepHeld: claimKeeper(db, claims[0]) }),
        },
        db
      )
    )
    if (outcome.status === 'held') {
      // A run holds it, and writes its sections itself; this one comes back
      // after it, as every claiming job does, and counts then
      await queue.enqueue(REBUILD_SEARCH_UNITS_JOB_TYPE, job, {
        delaySeconds: CLAIM_RETRY_DELAY_S,
        unlessWaiting: true,
        priority: 'low',
      })
      return
    }
    failure = outcome.result
  } catch (err) {
    // Handed back to run elsewhere: not this resource's failure
    if (err instanceof WorkerStoppingError) throw err
    // The moment's, maybe: the queue's retry, until its last take, which is
    // counted, or the rebuild would never reach its total
    if (err instanceof HeavyShortOfMemoryError && attempts < MAX_ATTEMPTS) throw err
    log.error({ err, resourceId }, 'Rebuild of the search tables: a resource failed')
    failure = err instanceof Error ? err.message : String(err)
  }
  await recordRebuiltResource(db, queue, rebuildId, resourceId, failure)
}

/** @returns why the sections could not be written, or null */
async function writeSections(
  resourceId: string,
  ctx: PipelineContext,
  db: Database
): Promise<string | null> {
  let wrote = false
  const failure = await indexAgain(resourceId, {
    ...ctx,
    // The content index stays as it is
    async indexContent() {},
    async deleteContent() {},
    // Thrown rather than logged, for the rebuild to record
    async writeContentUnits(input) {
      wrote = true
      await analyseAndWriteUnits(db, { ...input, ...NO_GATHER })
    },
  })
  // Gone, no longer published, no text, or no interpretation kept: none to keep
  if (!wrote) await removeContentUnits(db, resourceId, NO_GATHER)
  return failure
}

/** The Index step on the current version's kept interpretation; why it could not run, or null */
async function indexAgain(resourceId: string, ctx: PipelineContext): Promise<string | null> {
  const res = await ctx.getResource(resourceId)
  const version = res?.hash ? await ctx.versionForContent(resourceId, res.hash) : null
  if (!res?.hash || !version) return null
  const stored = await ctx.storedInterpretation(resourceId, res.hash, version.version)
  if (!stored) {
    // A format with no content to index is no failure; any other needs reading again
    return contentTypeOf(res.format?.toLowerCase() ?? null)
      ? 'No interpretation of the current version is kept: reprocess the resource'
      : null
  }
  await executeIndexContent(
    resourceId,
    res.packageId,
    version.storageKey,
    res.format,
    stored,
    ctx,
    version.version
  )
  return null
}
