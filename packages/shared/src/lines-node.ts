/**
 * Reading a stream by the line (Node.js only).
 *
 * Shared because both sides read the NDJSON artifacts the worker writes, and
 * have to agree on what ends a line: `\n` alone. `node:readline` also breaks at
 * U+2028 and U+2029, which `JSON.stringify` leaves as they are inside a string.
 */

import { pipeline, type Readable } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'
import { toCharset } from './formats'

/**
 * The lines of a zstd-compressed UTF-8 stream — the NDJSON artifacts the
 * pipeline writes beside a preview. Through `pipeline`, not `pipe`: a read
 * that fails midway has to fail the lines. `maxLineChars` and `onCut` as
 * {@link streamLines} takes them.
 */
export function zstdLines(
  stream: Readable,
  maxLineChars?: number,
  onCut?: () => void
): AsyncGenerator<string> {
  return streamLines(
    pipeline(stream, createZstdDecompress(), () => {}),
    'utf-8',
    maxLineChars,
    onCut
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
