/**
 * The search result's content highlight for PostgreSQL's search (ADR-061
 * §決定 4; docs/specs/jp/phase-search-postgresql.md §7.3): each resource's best
 * section, as the search scored it, read from its text and marked where the
 * analyser finds the query's terms. Fetched after the results are drawn, as
 * today's highlight is.
 */

import type { Database } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import type { Analyze, TermSpan } from '@kukan/text-analysis'
import type { AuthUser } from '../../auth/permissions'
import { mapWithConcurrency } from '../concurrency/map-with-concurrency'
import { PASSAGE_READS_PER_SEARCH } from '../../config'
import { cutFrom, loadSources, withPassageSlot } from './passage-search'
import { UnitFinder } from './passage-text'
import { prepareQuery } from './pg/query-terms'
import { bestUnits } from './pg/search'

/** As today's content highlight: a fragment of 300 characters, started 60 before its matches */
const SNIPPET_CHARS = 300
const SNIPPET_LEAD = 60

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * `text` cut to the stretch holding most of `wanted`'s different terms and
 * marked there, as today's highlight marks: `<mark>` around each, the rest
 * escaped. Null where no term of it is in the text.
 */
export function markedSnippet(text: string, spans: TermSpan[], wanted: Set<string>): string | null {
  // Merged where they overlap or touch: a compound and its parts are marked once
  const marks: { start: number; end: number; terms: Set<string> }[] = []
  for (const s of spans) {
    if (!wanted.has(s.term)) continue
    const last = marks.at(-1)
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end)
      last.terms.add(s.term)
    } else marks.push({ start: s.start, end: s.end, terms: new Set([s.term]) })
  }
  if (marks.length === 0) return null

  // The mark to start from: the most different terms within the snippet after it
  let best = 0
  let most = 0
  for (let i = 0; i < marks.length; i++) {
    const held = new Set<string>()
    for (
      let j = i;
      j < marks.length && marks[j]!.end <= marks[i]!.start + SNIPPET_CHARS - SNIPPET_LEAD;
      j++
    )
      for (const t of marks[j]!.terms) held.add(t)
    if (held.size > most) [best, most] = [i, held.size]
  }
  const at = marks[best]!.start
  const lineStart = text.lastIndexOf('\n', at - 1) + 1
  let from = at - lineStart <= SNIPPET_LEAD ? lineStart : at - SNIPPET_LEAD
  // Not between the halves of a character outside the BMP
  if (/[\uDC00-\uDFFF]/.test(text[from] ?? '')) from++
  let to = Math.min(text.length, from + SNIPPET_CHARS)
  if (/[\uDC00-\uDFFF]/.test(text[to] ?? '')) to++

  let html = ''
  let i = from
  for (const m of marks) {
    if (m.start < from || m.end > to) continue
    html +=
      escapeHtml(text.slice(i, m.start)) +
      '<mark>' +
      escapeHtml(text.slice(m.start, m.end)) +
      '</mark>'
    i = m.end
  }
  html += escapeHtml(text.slice(i, to))
  return (from > 0 ? '…' : '') + html + (to < text.length ? '…' : '')
}

export interface PgHighlightDeps {
  db: Database
  storage: StorageAdapter
  analyze: Analyze
}

/** The resources' highlights by resource ID, of those `viewer` may read; none for a resource with no text to mark */
export async function pgHighlights(
  deps: PgHighlightDeps,
  q: string,
  resourceIds: string[],
  viewer: AuthUser | undefined
): Promise<Record<string, string>> {
  const { db, storage, analyze } = deps
  const locate = analyze.locate
  if (!locate) return {}
  const query = await prepareQuery(db, analyze, q)
  const [sources, units] = await Promise.all([
    loadSources(db, resourceIds, viewer),
    bestUnits(db, query, resourceIds, 1),
  ])
  // The terms the sections were scored by
  const wanted = new Set(analyze(q, 'metadata-query').terms)
  const snippets = await withPassageSlot(() =>
    mapWithConcurrency(sources, PASSAGE_READS_PER_SEARCH, async (source) => {
      const mine = units.get(source.id)
      if (!mine) return null
      const [passage] = await cutFrom(storage, source, new UnitFinder(mine, []))
      return passage && markedSnippet(passage.text, locate(passage.text), wanted)
    })
  )
  const out: Record<string, string> = {}
  sources.forEach((source, i) => {
    const snippet = snippets[i]
    if (snippet) out[source.id] = snippet
  })
  return out
}
