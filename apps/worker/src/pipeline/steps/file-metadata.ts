/**
 * The metadata embedded in a version's file, read and kept on the version
 * (ADR-081). Not a step of its own, and its failure is nobody's: a file that
 * could not be read is recorded as that, and what goes wrong around the reading
 * leaves the version without one, to be read by the next run. What ends the run
 * still does.
 */

import { createLogger, type FileMetadataReading } from '@kukan/shared'
import { readFileMetadata } from '../interpret/file-metadata'
import { cleanupTempFile, streamToTempFile } from '../node-utils'
import { abandonsRun } from '../run/abandons-run'
import type { PipelineContext } from '../run/types'

const log = createLogger({ name: 'worker' }).child({ component: 'file-metadata' })

/** Read the version's file, on local disk at `path`, and record what it holds. */
export async function recordFileMetadata(
  ctx: PipelineContext,
  resourceId: string,
  version: number,
  path: string
): Promise<void> {
  let reading: FileMetadataReading | null
  try {
    reading = await readFileMetadata(path, ctx.keepHeld)
  } catch (err) {
    if (abandonsRun(err)) throw err
    log.warn({ err, resourceId, version }, 'Reading the embedded file metadata failed')
    return
  }
  if (!reading) return
  try {
    await ctx.recordFileMetadata({ resourceId, version, reading })
  } catch (err) {
    if (abandonsRun(err)) throw err
    // By its code alone: the error of a failed query carries its parameters, the
    // names and places read, which no purge would take out of a log
    const { code } = ((err as Error).cause ?? err) as { code?: unknown }
    log.warn({ code, resourceId, version }, 'Recording the embedded file metadata failed')
  }
}

/** {@link recordFileMetadata} for a version whose file nothing else of the run downloads. */
export async function downloadAndRecordFileMetadata(
  ctx: PipelineContext,
  resourceId: string,
  { version, storageKey, format }: { version: number; storageKey: string; format: string | null }
): Promise<void> {
  let path: string
  try {
    path = await streamToTempFile(await ctx.storage.download(storageKey), format ?? '')
  } catch (err) {
    if (abandonsRun(err)) throw err
    log.warn({ err, resourceId, version }, 'Downloading a file for its embedded metadata failed')
    return
  }
  try {
    await recordFileMetadata(ctx, resourceId, version, path)
  } finally {
    await cleanupTempFile(path)
  }
}
