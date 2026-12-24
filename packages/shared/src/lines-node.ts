/**
 * Reading a stream by the line (Node.js only).
 *
 * Shared because both sides read the NDJSON artifacts the worker writes, and
 * have to agree on what ends a line: `\n` alone. `node:readline` also breaks at
 * U+2028 and U+2029, which `JSON.stringify` leaves as they are inside a string.
 */

import { pipeline, type Readable } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'
import { PayloadTooLargeError } from './errors'
import { toCharset } from './formats'

/**
 * Characters of an artifact's line that are read. The longest of a document
 * is about half of this: 32,000 characters of text, up to six each once
 * escaped, a path of 64 headings of 200, or the numbers of 16,000 rows.
 */
export const ARTIFACT_LINE_MAX_CHARS = 1024 * 1024

/**
 * The lines of a zstd-compressed UTF-8 stream — the NDJSON artifacts the
 * pipeline writes beside a preview. Through `pipeline`, not `pipe`: a read
 * that fails midway has to fail the lines. A line is read to
 * {@link ARTIFACT_LINE_MAX_CHARS}: cut there it is no JSON, so a longer one
 * fails the read, unless `onCut` is there to be told and the caller skips it.
 */
export function zstdLines(
  stream: Readable,
  onCut: () => void = refuseLongLine
): AsyncGenerator<string> {
  return streamLines(
    pipeline(stream, createZstdDecompress(), () => {}),
    'utf-8',
    ARTIFACT_LINE_MAX_CHARS,
    onCut
  )
}

function refuseLongLine(): never {
  throw new PayloadTooLargeError(
    `What was extracted from this file has a line over ${ARTIFACT_LINE_MAX_CHARS} characters, too long to read; processing the file again may shorten it`
  )
}

/**
 * Yield lines from a text stream in `encoding` without loading the entire file into memory.
 *
 * A line is held whole, so `maxLineChars` is what bounds the memory where the
 * file decides the line's length: past it the rest of the line is read and
 * dropped, and `onCut` is told.
 */
export async function* streamLines(
  stream: Readable,
  encoding = 'utf-8',
  maxLineChars = Infinity,
  onCut?: () => void
): AsyncGenerator<string> {
  // Streaming decode carries a multi-byte character, or a stateful encoding's
  // shift, across chunk boundaries — so a Shift_JIS file need not be held whole
  const decoder = new TextDecoder(toCharset(encoding))
  // The line being read, in pieces: joining it to each chunk as it came would
  // copy it once a chunk, and a file with no line breaks is all one line
  let pieces: string[] = []
  let held = 0
  const hold = (piece: string) => {
    const room = Math.max(maxLineChars - held, 0)
    if (piece.length <= room) {
      pieces.push(piece)
      held += piece.length
      return
    }
    onCut?.()
    if (room > 0) pieces.push(piece.slice(0, room))
    held = maxLineChars
  }
  for await (const chunk of stream) {
    const text = decoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), {
      stream: true,
    })
    const parts = text.split('\n')
    hold(parts[0]!)
    if (parts.length === 1) continue
    yield pieces.join('')
    // Every line this chunk starts, the last of them still being read
    for (let i = 1; i < parts.length; i++) {
      pieces = []
      held = 0
      hold(parts[i]!)
      if (i < parts.length - 1) yield pieces.join('')
    }
  }
  hold(decoder.decode())
  const tail = pieces.join('')
  if (tail) yield tail
}
