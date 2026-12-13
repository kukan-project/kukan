/**
 * The Index step's input for the sections of keyword search on PostgreSQL
 * (ADR-061 stage 1; docs/specs/jp/phase-search-postgresql.md §5.2): the same
 * text the content chunks hold, left in a file for the heavy process.
 */

import { createWriteStream } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { createLogger, type ContentUnitSource } from '@kukan/shared'
import type { ContentUnitsTarget } from '@kukan/api/services/search/pg-content-units'
import { cleanupTempFile, streamToTempFile, workerTempDir } from '../node-utils'
import type { PipelineContext } from '../run/types'

/** Writes a run's sections from `inputPath`: a document's artifact, or a file of lines */
export type WriteSections = (source: ContentUnitSource, inputPath: string) => Promise<void>

const log = createLogger({ name: 'pg-search' })

/** The run's writer of the sections, or null where it writes none */
export function sectionsFor(
  ctx: PipelineContext,
  target: Omit<ContentUnitsTarget, 'source'> | null
): WriteSections | null {
  if (!ctx.writeContentUnits || !target) return null
  return (source, inputPath) =>
    ctx.writeContentUnits!({ ...target, source, inputPath, keepHeld: ctx.keepHeld })
}

/**
 * A document's text artifact in a temporary file, for its chunks and its
 * sections both; null where it could not be kept, and the chunks are then read
 * from storage as they would be without sections.
 */
export async function keptArtifact(ctx: PipelineContext, key: string): Promise<string | null> {
  try {
    return await streamToTempFile(await ctx.storage.download(key), 'zst')
  } catch (err) {
    log.error(
      { err },
      'PostgreSQL search tables: the artifact could not be kept; sections not written'
    )
    return null
  }
}

/**
 * Run `fill`, keeping each line it is given in a file, one JSON string a line,
 * and then write the sections from that file. A failure to keep them is
 * logged and the sections skipped: the content index goes on as if they had
 * never been asked for.
 */
export async function withLineFile<T>(
  write: WriteSections,
  source: ContentUnitSource,
  fill: (keep: (line: string) => Promise<void>) => Promise<T>
): Promise<T> {
  const path = join(await workerTempDir(), 'lines.ndjson')
  const file = createWriteStream(path)
  let failed: Error | undefined
  file.on('error', (err) => {
    failed ??= err
  })
  // `once` rejects on the error the listener above has already kept
  const settled = (event: string) => once(file, event).catch(() => {})
  try {
    const result = await fill(async (line) => {
      if (failed) return
      if (!file.write(`${JSON.stringify(line)}\n`)) {
        await Promise.race([settled('drain'), settled('close')])
      }
    })
    if (!file.closed) {
      file.end()
      await settled('close')
    }
    if (failed) {
      log.error(
        { err: failed },
        'PostgreSQL search tables: the lines for the sections could not be kept; not written'
      )
    } else await write(source, path)
    return result
  } finally {
    file.destroy()
    await cleanupTempFile(path)
  }
}
