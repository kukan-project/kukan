/**
 * The lines the content index takes from a table's profile and from a text
 * file (Node.js only): the worker indexes them, and the search's highlight
 * reads them again to find the sections cut from them (ADR-061). NOT
 * re-exported from index.ts. Import as '@kukan/shared/content-lines-node'.
 */

import { toCharset } from './formats'
import type { TableProfileLine } from './pipeline-types'

/**
 * Yield lines from a text stream in `encoding` without loading the entire file into memory.
 *
 * A line is held whole, so `maxLineChars` is what bounds the memory where the
 * file decides the line's length: past it the rest of the line is read and
 * dropped, and `onCut` is told.
 */
export async function* streamLines(
  stream: AsyncIterable<Buffer | Uint8Array>,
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

/**
 * Characters of values put on one line, its heading repeated on the next.
 * Short, so a snippet started near its match often starts at the heading
 * and says which column the value is in.
 */
export const PROFILE_LINE_CHARS = 120

/** The artifact's lines as text to index. */
export async function* profileLines(ndjson: AsyncIterable<string>): AsyncGenerator<string> {
  let heading: string | null = null
  let values: string[] = []
  let chars = 0
  const flush = () => {
    const line = `${heading}: ${values.join('、')}`
    values = []
    chars = 0
    return line
  }
  for await (const raw of ndjson) {
    if (!raw.trim()) continue
    const line = JSON.parse(raw) as TableProfileLine
    if (line.kind === 'sentence') {
      if (values.length > 0) yield flush()
      yield line.text
      continue
    }
    if (line.column !== heading || chars + line.text.length > PROFILE_LINE_CHARS) {
      if (values.length > 0) yield flush()
      heading = line.column
    }
    values.push(line.text)
    chars += line.text.length + 1
  }
  if (values.length > 0) yield flush()
}

/**
 * How much of one HTML line is read for its text. A chunk keeps the first
 * `MAX_CONTENT_CHUNK_SIZE` bytes of a line's text and no more, so this only
 * has to leave room for the markup around that much text.
 */
export const HTML_LINE_MAX_CHARS = 1024 * 1024

/** HTML lines as their text, the lines left with none dropped */
export async function* withoutTags(lines: AsyncIterable<string> | Iterable<string>) {
  for await (const line of lines) {
    const text = lineText(line)
    if (text) yield text
  }
}

/**
 * One HTML line with each `<…>` as a space and its whitespace collapsed. A
 * loop, not `/<[^>]*>/g`: that pattern rescans to the end of the line from
 * every `<` with no `>` after it, quadratic in a line with no limit on its
 * length. A `<` left unclosed stays as text, as it did under the pattern.
 */
export function lineText(line: string): string {
  // Joined once: appending per tag builds a string of as many pieces as the
  // line has tags, at many times the line's size in memory
  const texts: string[] = []
  let from = 0
  for (;;) {
    const open = line.indexOf('<', from)
    const close = open === -1 ? -1 : line.indexOf('>', open + 1)
    // No `>` after this `<` means none after any later one either
    if (close === -1) break
    if (open > from) texts.push(line.slice(from, open))
    from = close + 1
  }
  texts.push(line.slice(from))
  return texts.join(' ').replace(/\s+/g, ' ').trim()
}
