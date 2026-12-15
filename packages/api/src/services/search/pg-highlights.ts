/**
 * The search result's content highlight for PostgreSQL's search (ADR-061
 * §決定 4; docs/specs/jp/phase-search-postgresql.md §7.3): each resource's best
 * section, as the search scored it, read from its text and marked where the
 * analyser finds the query's terms. Fetched after the results are drawn, as
 * today's highlight is.
 */

import { and, eq, inArray, or } from 'drizzle-orm'
import { resource, resourcePipeline, resourceVersion, type Database } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { CONTENT_UNIT_SOURCES, MAX_CONTENT_CHUNK_SIZE, type DocumentTextBlock } from '@kukan/shared'
import { ContentChunkCutter } from '@kukan/shared/content-chunks'
import {
  HTML_LINE_MAX_CHARS,
  profileLines,
  streamLines,
  withoutTags,
} from '@kukan/shared/content-lines-node'
import type { Analyze, TermSpan } from '@kukan/text-analysis'
import type { AuthUser } from '../../auth/permissions'
import { mapWithConcurrency } from '../concurrency/map-with-concurrency'
import { artifactLines, readDocumentBlocks } from '../document-text'
import {
  PipelineService,
  parseSourceEncoding,
  parseTableProfile,
} from '../pipeline/pipeline-service'
import { ResourceService } from '../resource-service'
import { HIGHLIGHT_MAX_READ_CHARS, PASSAGE_READS_PER_SEARCH } from '../../config'
import { cutFrom, withPassageSlot } from './passage-search'
import { UnitFinder } from './passage-text'
import { prepareQuery } from './pg/query-terms'
import { bestUnits, type ScoredUnit } from './pg/search'

/** As today's content highlight: a fragment of 300 characters, started 60 before its matches */
const SNIPPET_CHARS = 300
const SNIPPET_LEAD = 60

/** The sources read again for a highlight; a ZIP's listing is not, yet */
const HIGHLIGHT_SOURCES = [
  CONTENT_UNIT_SOURCES.document,
  CONTENT_UNIT_SOURCES.profile,
  CONTENT_UNIT_SOURCES.text,
]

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

type ReadBlocks = () => AsyncIterable<DocumentTextBlock>

/**
 * The first `max` bytes of `stream`, the rest left undownloaded. Counted
 * before the lines are: what a line holds past its cap is read and dropped,
 * and a file with no line breaks would otherwise be read to its end.
 */
export async function* headBytes(
  stream: AsyncIterable<Buffer | Uint8Array>,
  max: number
): AsyncGenerator<Buffer | Uint8Array> {
  let left = max
  for await (const chunk of stream) {
    if (chunk.length >= left) {
      yield chunk.subarray(0, left)
      return
    }
    left -= chunk.length
    yield chunk
  }
}

/**
 * The lines the Index step made a table's or a text's sections of, a block
 * each, cut as its chunks cut them: what the sections' addresses count in.
 */
async function* lineBlocks(lines: AsyncIterable<string>): AsyncGenerator<DocumentTextBlock> {
  const cutter = new ContentChunkCutter()
  for await (const line of lines) yield { loc: {}, text: cutter.place(line).kept }
}

/**
 * How to read the text each resource's section was cut from: a document's
 * artifact, a table's profile, or the version's file. The head of a table with
 * no profile is read as the whole file: its lines are the file's, the last cut
 * short, so a section in it is where it was.
 */
async function blockReaders(
  db: Database,
  storage: StorageAdapter,
  units: Map<string, ScoredUnit>
): Promise<Map<string, ReadBlocks>> {
  const of = (source: number) => [...units].filter(([, u]) => u.source === source)
  const texts = of(CONTENT_UNIT_SOURCES.text)
  const [documents, rows, versions] = await Promise.all([
    new PipelineService(db).getDocumentTexts(of(CONTENT_UNIT_SOURCES.document).map(([id]) => id)),
    db
      .select({
        id: resource.id,
        format: resource.format,
        metadata: resourcePipeline.metadata,
        profile: resourcePipeline.profile,
      })
      .from(resource)
      .innerJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
      .where(inArray(resource.id, [...units.keys()])),
    texts.length
      ? db
          .select({ id: resourceVersion.resourceId, storageKey: resourceVersion.storageKey })
          .from(resourceVersion)
          .where(
            or(
              ...texts.map(([id, u]) =>
                and(eq(resourceVersion.resourceId, id), eq(resourceVersion.version, u.version))
              )
            )
          )
      : [],
  ])
  const files = new Map(versions.map((v) => [v.id, v.storageKey]))
  const readers = new Map<string, ReadBlocks>()
  for (const [id, text] of documents) {
    if (text.hasText) readers.set(id, () => readDocumentBlocks(storage, text.key))
  }
  for (const row of rows) {
    const source = units.get(row.id)!.source
    const profileKey = parseTableProfile(row.profile)?.key
    if (source === CONTENT_UNIT_SOURCES.profile && profileKey) {
      readers.set(row.id, () => lineBlocks(profileLines(artifactLines(storage, profileKey))))
    }
    const file = files.get(row.id)
    if (source === CONTENT_UNIT_SOURCES.text && file) {
      const encoding = parseSourceEncoding(row.metadata) ?? 'UTF8'
      const html = ['html', 'htm'].includes(row.format?.toLowerCase() ?? '')
      readers.set(row.id, async function* () {
        // A chunk keeps a line's first MAX_CONTENT_CHUNK_SIZE bytes, which are
        // no more characters: a file of one long line is not held whole here
        const lines = streamLines(
          headBytes(await storage.download(file), HIGHLIGHT_MAX_READ_CHARS),
          encoding,
          html ? HTML_LINE_MAX_CHARS : MAX_CONTENT_CHUNK_SIZE
        )
        yield* lineBlocks(html ? withoutTags(lines) : lines)
      })
    }
  }
  return readers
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
  const readable = [...(await new ResourceService(db).readableIds(resourceIds, viewer))]
  if (readable.length === 0) return {}
  const query = await prepareQuery(db, analyze, q)
  const best = await bestUnits(db, query, readable, 1, HIGHLIGHT_SOURCES)
  const units = new Map([...best].map(([id, [unit]]) => [id, unit!]))
  if (units.size === 0) return {}
  const readers = await blockReaders(db, storage, units)
  // The terms the sections were scored by
  const wanted = new Set(analyze(q, 'metadata-query').terms)
  const snippets = await withPassageSlot(() =>
    mapWithConcurrency([...readers], PASSAGE_READS_PER_SEARCH, async ([id, read]) => {
      const [passage] = await cutFrom(
        read(),
        new UnitFinder([units.get(id)!], []),
        HIGHLIGHT_MAX_READ_CHARS
      )
      const snippet = passage && markedSnippet(passage.text, locate(passage.text), wanted)
      return snippet ? [id, snippet] : null
    })
  )
  return Object.fromEntries(snippets.filter((s) => s !== null))
}
