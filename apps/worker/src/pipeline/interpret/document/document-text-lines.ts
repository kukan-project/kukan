/**
 * The text of a document text artifact (see `DocumentTextBlock`), as lines:
 * what the content index is built from.
 * Apart from the extraction so the parent process can read an artifact
 * without loading the document parsers.
 */

import type { Readable } from 'node:stream'
import { documentTextBlocks } from '@kukan/shared'
import { indexedLines } from '@kukan/shared/content-chunks'
import { zstdLines } from '@kukan/shared/lines-node'

/** Each block's lines, the blocks with none left out. */
export async function* documentTextLines(artifact: Readable): AsyncGenerator<string> {
  for await (const block of documentTextBlocks(zstdLines(artifact))) yield* indexedLines(block)
}
