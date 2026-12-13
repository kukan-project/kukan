/**
 * KUKAN Pipeline — Index Step
 * Extracts text content from resources and indexes it into OpenSearch (kukan-contents).
 * Text formats are processed as a stream — no file size limit on indexable content.
 * Large texts are split into chunks of up to MAX_CONTENT_CHUNK_SIZE (`@kukan/shared/content-chunks`).
 * Also records content indexing metadata in resource_pipeline.metadata.
 *
 * Document formats are indexed from the text artifact the Interpret step
 * wrote, which the AI suggestion reads its text head from too (ADR-040).
 * Drafts are not indexed — search indexing starts at publish (ADR-039).
 *
 * Supported formats: CSV, TSV, TXT, MD, HTML, HTM, JSON, GeoJSON, XML, ZIP,
 *                    PDF, DOCX, XLSX, PPTX, ODT, ODP, ODS, RTF
 * Non-text formats (DOC, XLS, PPT, RDF, images) are skipped (contentIndexed: false).
 */

import {
  contentTypeOf,
  type ContentType,
  type ContentUnitSource,
  type TableProfile,
  type TableProfileLine,
} from '@kukan/shared'
import type { ContentDoc } from '@kukan/search-adapter'
import { createReadStream } from 'node:fs'
import type { PipelineContext } from '../run/types'
import type { InterpretedDocument, InterpretResult } from './interpret'
import { documentTextLines } from '../interpret/document/document-text-lines'
import { cleanupTempFile, streamLines, streamToBuffer, zstdLines } from '../node-utils'
import { keptArtifact, sectionsFor, withLineFile, type WriteSections } from './index-units'
import { bufferToUtf8, stripTrailingReplacementChar } from '@kukan/shared/encoding-node'
import { ContentChunkCutter } from '@kukan/shared/content-chunks'
import { UNPROFILED_TABLE_HEAD_SIZE } from '@/config'

export interface IndexContentResult {
  contentIndexed: boolean
  contentType: ContentType | null
  contentOriginalSize: number
  contentIndexedSize: number
  contentTruncated: boolean
  contentChunks: number
}

/**
 * Extract text from the resource and index it into the search engine.
 * Text formats are streamed line-by-line to avoid loading the entire file into memory.
 * Returns metadata about the indexing, or null if the format is not indexable.
 *
 * @param version - the version the content is, which the sections of keyword
 *   search on PostgreSQL record (ADR-061 stage 1); none are written without it.
 */
export async function executeIndexContent(
  resourceId: string,
  packageId: string,
  storageKey: string,
  format: string | null,
  interpretResult: InterpretResult | null,
  ctx: PipelineContext,
  version?: number
): Promise<IndexContentResult | null> {
  const normalizedFormat = format?.toLowerCase() ?? null
  const sections = sectionsFor(
    ctx,
    version === undefined ? null : { resourceId, packageId, version }
  )

  // Draft packages stay out of the content index until publish (ADR-039), and
  // deleted/purging ones must not be re-indexed. A draft document's text and
  // its head (ADR-040 addendum) were kept by Interpret, which drafts run too.
  const pkgState = await ctx.getPackageState(packageId)
  if (pkgState !== 'active') return null

  // A JSON whose records the interpretation read as a table is indexed as one
  // (ADR-063 §決定 10); its format alone says text. A workbook read as a table
  // stays a document: its text is indexed as before (ADR-057 §決定 8)
  const byFormat = contentTypeOf(normalizedFormat)
  const contentType =
    interpretResult?.schema?.columns.length && byFormat !== 'document' ? 'tabular' : byFormat

  if (!contentType) {
    // Clean up any previously indexed content (e.g. format changed to non-indexable)
    await ctx.deleteContent(resourceId)
    return null
  }

  const res = await ctx.getResource(resourceId)
  if (!res) return null

  if (contentType === 'manifest') {
    return indexManifest(resourceId, packageId, contentType, interpretResult, ctx, sections)
  }

  if (contentType === 'document') {
    return indexDocument(
      resourceId,
      packageId,
      contentType,
      interpretResult?.documentText,
      ctx,
      sections
    )
  }

  // A table by its profile (ADR-063 §決定 7). One the interpretation made no
  // table of — too wide, rows it would not read, too large — or whose profile
  // failed, by the head of its contents: the rest of a table is codes and
  // counts, which search has no use for.
  if (contentType === 'tabular') {
    const profile = interpretResult?.profile
    if (profile && !profile.error) {
      return indexTableProfile(resourceId, packageId, profile, ctx, sections)
    }
    const head = await indexTextStream(
      resourceId,
      packageId,
      storageKey,
      normalizedFormat!,
      contentType,
      interpretResult,
      ctx,
      sections,
      UNPROFILED_TABLE_HEAD_SIZE
    )
    return head.contentTruncated && res.size ? { ...head, contentOriginalSize: res.size } : head
  }

  return indexTextStream(
    resourceId,
    packageId,
    storageKey,
    normalizedFormat!,
    contentType,
    interpretResult,
    ctx,
    sections
  )
}

/**
 * Index a table by its profile artifact: the values of each listed column as
 * `列名: 値、値、…` lines, then a line per free-text sentence. Row numbers and
 * counts stay in the artifact — the index has nowhere to use them (ADR-063
 * §決定 7).
 *
 * A table with nothing to list — numbers and codes — has no artifact and no
 * content documents, and is indexed all the same: the record says the index
 * holds what this content gives it, which here is nothing.
 */
async function indexTableProfile(
  resourceId: string,
  packageId: string,
  profile: TableProfile,
  ctx: PipelineContext,
  sections: WriteSections | null
): Promise<IndexContentResult> {
  await ctx.deleteContent(resourceId)
  const written = profile.key
    ? await writeChunks(
        resourceId,
        packageId,
        'tabular',
        profileLines(zstdLines(await ctx.storage.download(profile.key))),
        ctx,
        sections && { write: sections, source: 'profile' }
      )
    : { chunks: 0, indexedBytes: 0, originalBytes: 0 }
  return {
    contentIndexed: true,
    contentType: 'tabular',
    contentOriginalSize: written.originalBytes,
    contentIndexedSize: written.indexedBytes,
    contentTruncated: false,
    contentChunks: written.chunks,
  }
}

/**
 * Characters of values put on one line, its heading repeated on the next.
 * Short, so a snippet started near its match often starts at the heading
 * and says which column the value is in.
 */
const PROFILE_LINE_CHARS = 120

/** The artifact's lines as text to index. */
async function* profileLines(ndjson: AsyncIterable<string>): AsyncGenerator<string> {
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

/** Index ZIP manifest (small JSON, loaded fully) */
async function indexManifest(
  resourceId: string,
  packageId: string,
  contentType: ContentType,
  interpretResult: InterpretResult | null,
  ctx: PipelineContext,
  sections: WriteSections | null
): Promise<IndexContentResult | null> {
  if (!interpretResult?.previewKey) return null

  const manifestStream = await ctx.storage.download(interpretResult.previewKey)
  const manifestBuf = await streamToBuffer(manifestStream)
  const manifest = JSON.parse(manifestBuf.toString('utf-8'))
  const entries: string[] = (manifest.entries ?? []).map((e: { path: string }) => e.path)
  const paths = entries.join('\n')

  const originalSize = Buffer.byteLength(paths, 'utf-8')

  await ctx.deleteContent(resourceId)

  const doc: ContentDoc = {
    resourceId,
    packageId,
    extractedText: paths,
    contentType,
    chunkIndex: 0,
    chunkSize: originalSize,
  }
  await ctx.indexContent(doc)
  if (sections) {
    await withLineFile(sections, 'manifest', async (keep) => {
      for (const entry of entries) await keep(entry)
    })
  }

  return {
    contentIndexed: true,
    contentType,
    contentOriginalSize: originalSize,
    contentIndexedSize: originalSize,
    contentTruncated: false,
    contentChunks: 1,
  }
}

/**
 * Index a document's content from the text artifact its interpretation wrote
 * (see `interpretDocument`).
 *
 * A document with no text, or none interpreted this run, leaves what was
 * indexed before as it was: the old chunks are deleted only once there are
 * new ones to write.
 */
async function indexDocument(
  resourceId: string,
  packageId: string,
  contentType: ContentType,
  text: InterpretedDocument | undefined,
  ctx: PipelineContext,
  sections: WriteSections | null
): Promise<IndexContentResult | null> {
  if (!text) return null
  if (text.bytes === 0) {
    return {
      contentIndexed: false,
      contentType,
      contentOriginalSize: 0,
      contentIndexedSize: 0,
      contentTruncated: false,
      contentChunks: 0,
    }
  }
  await ctx.deleteContent(resourceId)
  // The sections are read from the artifact itself, so it is fetched once for both
  const artifact = sections && (await keptArtifact(ctx, text.key))
  let written: WrittenChunks
  try {
    written = await writeChunks(
      resourceId,
      packageId,
      contentType,
      documentTextLines(
        artifact ? createReadStream(artifact) : await ctx.storage.download(text.key)
      ),
      ctx
    )
    if (sections && artifact) await sections('document', artifact)
  } finally {
    if (artifact) await cleanupTempFile(artifact)
  }
  return {
    contentIndexed: written.chunks > 0,
    contentType,
    contentOriginalSize: text.bytes,
    contentIndexedSize: written.indexedBytes,
    contentTruncated: false,
    contentChunks: written.chunks,
  }
}

/**
 * Write a stream of chunks, waiting for the index to refresh on the last one
 * only (see `indexContent`). Which chunk is last is known only when the text
 * ends, so each is held back until the next arrives.
 */
function chunkWriter(ctx: PipelineContext) {
  let pending: ContentDoc | undefined
  return {
    async write(doc: ContentDoc) {
      if (pending) await ctx.indexContent(pending, { waitForRefresh: false })
      pending = doc
    },
    async close() {
      if (pending) await ctx.indexContent(pending)
    },
  }
}

/** Stream text content line-by-line, chunking and indexing incrementally */
async function indexTextStream(
  resourceId: string,
  packageId: string,
  storageKey: string,
  format: string,
  contentType: ContentType,
  interpretResult: InterpretResult | null,
  ctx: PipelineContext,
  sections: WriteSections | null,
  maxBytes?: number
): Promise<IndexContentResult> {
  const stream = await ctx.storage.download(storageKey)
  const encoding = interpretResult?.encoding ?? 'UTF8'
  const isHtml = format === 'html' || format === 'htm'
  const enc = encoding.toLowerCase()
  const isUtf8 = enc === 'utf8' || enc === 'utf-8' || enc === 'ascii' || enc === 'unknown'

  let lines: AsyncIterable<string> | Iterable<string>
  let truncated = false
  if (maxBytes !== undefined) {
    // A byte past the cap, so a file of exactly the cap is not called cut
    const buf = await streamToBuffer(stream, maxBytes + 1)
    truncated = buf.length > maxBytes
    const head = buf.subarray(0, maxBytes)
    lines = stripTrailingReplacementChar(
      isUtf8 ? head.toString('utf-8') : bufferToUtf8(head, encoding)
    )
      .replace(/\n$/, '')
      .split('\n')
  } else {
    // Tags are taken off a line held whole, and markup need have no line breaks
    lines = streamLines(stream, encoding, isHtml ? HTML_LINE_MAX_CHARS : undefined, () => {
      truncated = true
    })
  }

  await ctx.deleteContent(resourceId)
  const written = await writeChunks(
    resourceId,
    packageId,
    contentType,
    isHtml ? withoutTags(lines) : lines,
    ctx,
    sections && { write: sections, source: 'text' }
  )
  return {
    contentIndexed: written.chunks > 0,
    contentType,
    contentOriginalSize: written.originalBytes,
    contentIndexedSize: written.indexedBytes,
    contentTruncated: truncated,
    contentChunks: written.chunks,
  }
}

/**
 * How much of one HTML line is read for its text. A chunk keeps the first
 * `MAX_CONTENT_CHUNK_SIZE` bytes of a line's text and no more, so this only
 * has to leave room for the markup around that much text.
 */
const HTML_LINE_MAX_CHARS = 1024 * 1024

/** HTML lines as their text, the lines left with none dropped */
async function* withoutTags(lines: AsyncIterable<string> | Iterable<string>) {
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

interface WrittenChunks {
  chunks: number
  indexedBytes: number
  originalBytes: number
}

/**
 * Index `lines` in chunks of up to MAX_CONTENT_CHUNK_SIZE, split at line
 * boundaries; a longer line is cut to a chunk of its own. With `into`,
 * the same lines are then written as sections too.
 */
async function writeChunks(
  resourceId: string,
  packageId: string,
  contentType: ContentType,
  lines: AsyncIterable<string> | Iterable<string>,
  ctx: PipelineContext,
  into?: { write: WriteSections; source: ContentUnitSource } | null
): Promise<WrittenChunks> {
  if (!into) return writeChunksOf(resourceId, packageId, contentType, lines, ctx)
  return withLineFile(into.write, into.source, (keep) =>
    writeChunksOf(resourceId, packageId, contentType, lines, ctx, keep)
  )
}

/** @param keep - each line as a chunk holds it, for the sections */
async function writeChunksOf(
  resourceId: string,
  packageId: string,
  contentType: ContentType,
  lines: AsyncIterable<string> | Iterable<string>,
  ctx: PipelineContext,
  keep?: (line: string) => Promise<void>
): Promise<WrittenChunks> {
  let chunkLines: string[] = []
  let chunkIndex = 0
  let totalOriginalBytes = 0
  let totalIndexedBytes = 0
  const writer = chunkWriter(ctx)

  async function flushChunk() {
    const text = chunkLines.join('\n')
    const textBytes = Buffer.byteLength(text, 'utf-8')

    const doc: ContentDoc = {
      resourceId,
      packageId,
      extractedText: text,
      contentType,
      chunkIndex,
      chunkSize: textBytes,
    }
    await writer.write(doc)

    totalIndexedBytes += textBytes
    chunkIndex++
    chunkLines = []
  }

  const cutter = new ContentChunkCutter()
  let lineCount = 0
  for await (const line of lines) {
    const { bytes, breakBefore, kept, alone } = cutter.place(line)
    totalOriginalBytes += bytes + (lineCount > 0 ? 1 : 0) // +1 for newline separator
    lineCount++

    if (breakBefore) await flushChunk()
    chunkLines.push(kept)
    if (keep) await keep(kept)
    if (alone) await flushChunk()
  }

  // Flush remaining lines
  if (chunkLines.length > 0) {
    await flushChunk()
  }
  await writer.close()

  return { chunks: chunkIndex, indexedBytes: totalIndexedBytes, originalBytes: totalOriginalBytes }
}
