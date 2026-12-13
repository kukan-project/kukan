/**
 * A resource's sections and their terms, in the heavy process (ADR-061
 * §決定 1, §決定 2; docs/specs/jp/phase-search-postgresql.md §5.2).
 *
 * The analyser holds its dictionary for the life of the process, and a long
 * document takes seconds of CPU: both are kept out of the worker's own. Terms
 * go back as text; the worker turns them into the dictionary's IDs.
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { documentTextBlocks, type ContentUnitSource } from '@kukan/shared'
import { createAnalyzer, type Analyze } from '@kukan/text-analysis'
import { ContentChunkCutter, indexedLines } from '@kukan/shared/content-chunks'
import type { AnalysedUnit } from '@kukan/api/services/search/pg-content-units'
import { ndjsonValues, zstdLines } from '../pipeline/node-utils'
import { SECTION_RULES, splitUnits, type UnitPiece } from './content-units'

let analyzer: Promise<Analyze> | undefined

/**
 * The sections of `inputPath` with their terms, written to `outPath` one JSON
 * line each. A document's input is its text artifact; any other's, the lines
 * the content index took, one JSON string per line. A section with no terms
 * is left out.
 */
export async function analyseUnits(
  source: ContentUnitSource,
  inputPath: string,
  outPath: string
): Promise<{ units: number }> {
  analyzer ??= createAnalyzer()
  const analyze = await analyzer
  let units = 0
  const pieces = source === 'document' ? blockPieces(inputPath) : linePieces(inputPath)
  async function* lines(): AsyncGenerator<string> {
    for await (const { text, ...where } of splitUnits(pieces, SECTION_RULES)) {
      const { terms, length } = analyze(text, 'index')
      if (terms.length === 0) continue
      const tf = new Map<string, number>()
      for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1)
      const line: AnalysedUnit = {
        ...where,
        dl: length,
        terms: [...tf.keys()],
        tfs: [...tf.values()],
      }
      units++
      yield `${JSON.stringify(line)}\n`
    }
  }
  await pipeline(Readable.from(lines()), createWriteStream(outPath))
  return { units }
}

/**
 * A document's blocks a line at a time, numbered from the line after the
 * artifact's header: each line as a content chunk holds it, the head of one
 * past a chunk's size, so the sections hold no term the chunks do not.
 */
async function* blockPieces(path: string): AsyncGenerator<UnitPiece> {
  const cutter = new ContentChunkCutter()
  let line = 0
  for await (const block of documentTextBlocks(zstdLines(createReadStream(path)))) {
    const { loc, headings } = block
    const where = {
      line: line++,
      boundary: JSON.stringify([loc.page, loc.slide, loc.sheet, headings]),
      page: loc.page ?? loc.slide ?? loc.sheet,
      heading: headings?.length ? headings.join(' > ') : undefined,
    }
    let offset = 0
    for (const text of indexedLines(block)) {
      yield { ...where, offset, text: cutter.place(text).kept }
      offset += text.length + 1
    }
  }
}

async function* linePieces(path: string): AsyncGenerator<UnitPiece> {
  let line = 0
  for await (const text of ndjsonValues<string>(path)) yield { line: line++, text }
}
