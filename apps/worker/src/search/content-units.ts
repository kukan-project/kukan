/**
 * A resource's text cut into sections, the units keyword search on PostgreSQL
 * scores and returns (ADR-061 §決定 2; docs/specs/jp/phase-search-postgresql.md
 * §4.4, §5.2). Pure, so the rules can be tested without the analyser.
 */

import type { AnalysedUnit } from '@kukan/api/services/search/pg-content-units'

/** A stretch of text at one place: a document's block, or an indexed line */
export interface UnitPiece {
  /** Its position: the block's after the artifact's header, or the line's */
  line: number
  /** Where `text` starts within that block or line: a document's block comes a line at a time */
  offset?: number
  text: string
  /** Pieces whose keys differ are in different sections: the heading path, the page */
  boundary?: string
  page?: number
  heading?: string
}

/** A section, its address the pieces' (start inclusive, end exclusive) */
export type SplitUnit = Omit<AnalysedUnit, 'dl' | 'terms' | 'tfs'> & { text: string }

export interface SplitRules {
  /** A section shorter than this runs on past a boundary */
  min: number
  /** No section is longer: it ends at a line break, and inside a line only where the line alone is longer */
  max: number
}

export const SECTION_RULES: SplitRules = { min: 400, max: 4_000 }

/** `piece.text` from `from` to `to` */
interface Part {
  piece: UnitPiece
  from: number
  to: number
}

class Unit {
  parts: Part[] = []
  /** Characters, a line break counted between lines */
  chars = 0
  boundary?: string
  pageFrom?: number
  pageTo?: number

  /** Whether `length` more characters fit, a line break before them */
  fits(length: number, max: number): boolean {
    return this.chars + (this.chars > 0 ? 1 : 0) + length <= max
  }

  /** A line of `piece`, or a stretch of one, after what the section holds */
  add(piece: UnitPiece, from: number, to: number): void {
    const last = this.parts.at(-1)
    if (last?.piece === piece) last.to = to
    else this.parts.push({ piece, from, to })
    this.chars += (this.chars > 0 ? 1 : 0) + to - from
    this.boundary = piece.boundary
    this.notePages(piece.page, piece.page)
  }

  merge(next: Unit): void {
    this.parts.push(...next.parts)
    this.chars += 1 + next.chars
    this.notePages(next.pageFrom, next.pageTo)
  }

  private notePages(from: number | undefined, to: number | undefined): void {
    if (from === undefined) return
    this.pageFrom ??= from
    this.pageTo = to
  }

  done(): SplitUnit {
    const first = this.parts[0]
    const last = this.parts[this.parts.length - 1]
    return {
      lineFrom: first.piece.line,
      charFrom: first.from + (first.piece.offset ?? 0),
      lineTo: last.piece.line,
      charTo: last.to + (last.piece.offset ?? 0),
      pageFrom: this.pageFrom,
      pageTo: this.pageTo,
      heading: first.piece.heading,
      text: this.parts.map((p) => p.piece.text.slice(p.from, p.to)).join('\n'),
    }
  }
}

/** `at`, or one before it where it would part a surrogate pair */
function cutAt(text: string, at: number): number {
  const code = text.charCodeAt(at - 1)
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at
}

/**
 * The sections of `pieces`, in order. A section ends where the boundary
 * changes once it is long enough, and before a line that would take it past
 * the limit; a line is cut only where it alone is longer. The last section
 * finished is held back one, so a short tail can join it. Streams: a text
 * file's lines may be any number.
 */
export async function* splitUnits(
  pieces: AsyncIterable<UnitPiece> | Iterable<UnitPiece>,
  { min, max }: SplitRules
): AsyncGenerator<SplitUnit> {
  let cur = new Unit()
  let held = null as Unit | null
  function* close(): Generator<SplitUnit> {
    if (cur.chars === 0) return
    if (held) yield held.done()
    held = cur
    cur = new Unit()
  }

  for await (const piece of pieces) {
    const { text } = piece
    if (!text) continue
    if (cur.chars >= min && piece.boundary !== cur.boundary) yield* close()
    // Line by line, each line break found once: a long line is not rescanned
    for (let start = 0; start <= text.length;) {
      const nl = text.indexOf('\n', start)
      const end = nl === -1 ? text.length : nl
      // An empty line counts only inside a section, never to start one
      for (let from = start; from < end || (from === end && cur.chars > 0);) {
        if (cur.fits(end - from, max)) {
          cur.add(piece, from, end)
          break
        }
        if (cur.chars > 0) {
          yield* close()
          continue
        }
        const cut = cutAt(text, from + max)
        cur.add(piece, from, cut)
        yield* close()
        from = cut
      }
      start = end + 1
    }
  }

  if (cur.chars > 0 && cur.chars < min && held?.fits(cur.chars, max)) {
    held.merge(cur)
    cur = new Unit()
  }
  yield* close()
  if (held) yield held.done()
}
