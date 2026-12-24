/**
 * Reading a resource's material out of storage and the pipeline's artifacts.
 *
 * Shared by the suggestion flow (ADR-040) and the abstract the pipeline writes
 * (ADR-053): both answer "what is in this file" from the same four places, and
 * a second copy of that answer would drift from this one.
 *
 * Never the search index — its content leg is a no-op on the PostgreSQL
 * fallback (ADR-021), so material read from it would be empty on exactly the
 * deployments that have no other source.
 */

import type { Readable } from 'node:stream'
import type { Database } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import {
  isCsvFormat,
  isTextFormat,
  isDocumentFormat,
  isZipFormat,
  type Logger,
  type ResourceSchema,
  type ZipManifest,
} from '@kukan/shared'
import {
  detectEncoding,
  bufferToUtf8,
  stripTrailingReplacementChar,
} from '@kukan/shared/encoding-node'
import { sqlLiteral } from '@kukan/lake'
import { QueryService } from '../query/query-service'
import { readDocumentTextHead } from '../document-text'
import { documentTextOf, parseResourceSchema } from '../pipeline/pipeline-service'
import type { AuthUser } from '../../auth/permissions'
import {
  SUGGEST_TEXT_HEAD_BYTES,
  SUGGEST_ZIP_MANIFEST_ENTRIES,
  SUGGEST_ZIP_MANIFEST_MAX_BYTES,
  SUGGEST_SAMPLE_ROWS,
  SUGGEST_SAMPLE_CELL_CHARS,
  SUGGEST_MAX_COLUMNS,
} from '../../config'

/** Longest path kept from a ZIP listing — entry paths are unbounded free text */
const MAX_PATH_CHARS = 200

export interface MaterialDeps {
  db: Database
  storage: StorageAdapter
  log: Logger
}

/** What the row says about itself, as both callers already have it */
export interface MaterialResource {
  id: string
  format: string | null
  mimetype?: string | null
}

/** Where the derived material lives, from `resource_pipeline` and the row */
export interface MaterialArtifacts {
  pipelineStatus: string | null
  previewKey: string | null
  pipelineMetadata: unknown
  /** The object holding the live content, null when nothing is stored */
  liveStorageKey: string | null
}

export type MaterialKind = 'tabular' | 'text' | 'document' | 'zip'

/**
 * Which of the four materials this resource has, or null.
 *
 * Documents need the text-head artifact (ADR-040 addendum) and ZIPs their
 * manifest, both written by the Interpret step.
 *
 * **Whether the run that produced them has finished is the caller's question,
 * not this one's.** A suggestion is asked for from outside any run and wants a
 * settled row; the pipeline's own Summarize step reads the artifacts the run it
 * is part of has just written, and at that moment the row still says
 * `processing`. Deciding it here made the second caller see no material at all
 * for every table, text file and archive it ran on.
 */
export function materialKind(
  resource: MaterialResource,
  artifacts: MaterialArtifacts
): MaterialKind | null {
  if (isCsvFormat(resource.format, resource.mimetype ?? null)) return 'tabular'
  // Whatever the interpretation read as a table is one, whatever the format: a
  // JSON whose records made one (ADR-063 §決定 10), a workbook whose sheet did
  // (ADR-057 decision 9). Otherwise a JSON is text and a workbook a document.
  if (parseResourceSchema(artifacts.pipelineMetadata)?.columns.length) return 'tabular'
  // A document is read from its text artifact; text from the live object. A
  // Markdown is both, and read as a document where a run has extracted it.
  if (isDocumentFormat(resource.format) && documentTextOf(artifacts.pipelineMetadata)) {
    return 'document'
  }
  if (isTextFormat(resource.format)) return artifacts.liveStorageKey ? 'text' : null
  if (isZipFormat(resource.format) && artifacts.previewKey) return 'zip'
  return null
}

/**
 * The worker's abstract as a reader of sample rows. A symbol, so no request
 * body, query string or MCP argument can carry it.
 */
export const PIPELINE_READER: unique symbol = Symbol('pipeline-reader')

/** Who the sample rows are read for: a signed-in user, anonymous, or the pipeline */
export type MaterialReader = AuthUser | typeof PIPELINE_READER

/** The material itself — the subset of a prompt's fields that comes from content */
export interface LoadedMaterial {
  schema: ResourceSchema | null
  sampleRows: Record<string, unknown>[] | null
  textHead: string | null
  fileList: string[] | null
  fileCount: number | null
}

export const EMPTY_MATERIAL: LoadedMaterial = {
  schema: null,
  sampleRows: null,
  textHead: null,
  fileList: null,
  fileCount: null,
}

/**
 * Read one resource's material. Throws what the read threw — both callers treat
 * material as best-effort, but they record the failure differently. The one
 * exception is the sample rows, which are an enhancement rather than a source;
 * see the `tabular` branch.
 *
 * `reader` scopes the sample-row read. A suggestion passes the signed-in user,
 * and sees what that user may see. The pipeline passes {@link PIPELINE_READER}:
 * it writes abstracts for private packages too, having already decided which
 * resources it may send, and anonymous visibility would lose their rows.
 */
export async function loadMaterial(
  kind: MaterialKind,
  resource: MaterialResource,
  artifacts: MaterialArtifacts,
  deps: MaterialDeps,
  reader?: MaterialReader
): Promise<LoadedMaterial> {
  switch (kind) {
    case 'tabular': {
      // Sample rows enhance the schema; they are not the material. The query
      // path refuses a resource with no preview, and that is a fact about the
      // resource rather than a failure of this read — so losing them must not
      // cost the schema as well. It must also not reach the caller: the
      // suggestion degrades the whole resource to its metadata, and the
      // pipeline step fails its job, which has the queue retry the same package
      // for ever.
      const schema = parseResourceSchema(artifacts.pipelineMetadata)
      const sampleRows = await readSampleRows(resource.id, deps, reader, schema).catch((err) => {
        deps.log.warn(
          { component: 'material', resourceId: resource.id, err },
          'sample rows unavailable; using the schema alone'
        )
        return null
      })
      return {
        ...EMPTY_MATERIAL,
        schema,
        sampleRows,
      }
    }
    case 'text':
      return {
        ...EMPTY_MATERIAL,
        textHead: await readTextHead(artifacts.liveStorageKey!, deps, {
          format: resource.format ?? '',
          metadata: artifacts.pipelineMetadata,
        }),
      }
    case 'document':
      return {
        ...EMPTY_MATERIAL,
        textHead: await readDocumentHead(artifacts.pipelineMetadata, deps),
      }
    case 'zip': {
      const manifest = await readZipFileList(artifacts.previewKey!, deps)
      return { ...EMPTY_MATERIAL, ...manifest }
    }
  }
}

/** The head of a document's text, or null where it has none (see `documentTextOf`). */
export async function readDocumentHead(
  metadata: unknown,
  deps: MaterialDeps
): Promise<string | null> {
  const text = documentTextOf(metadata)
  if (!text) return null
  return text.legacy
    ? readArtifactTextHead(text.key, deps)
    : readDocumentTextHead(deps.storage, text.key, SUGGEST_TEXT_HEAD_BYTES)
}

/**
 * First rows of the preview Parquet via the sandboxed query path (ADR-032).
 *
 * Only what a prompt shows is read, cut in the query rather than here: neither a
 * huge cell nor a column past the prompt's cap reaches this process. Shape
 * columns are left out whole, as the prompt drops them (ADR-066).
 *
 * Null where there is nothing to show: no schema (such a table is not queryable
 * either), or shapes alone.
 */
export async function readSampleRows(
  resourceId: string,
  deps: MaterialDeps,
  reader?: MaterialReader,
  schema: ResourceSchema | null = null
): Promise<Record<string, unknown>[] | null> {
  const columns = sampleColumns(schema)
  if (!columns) return null
  const service = new QueryService(deps.db, deps.storage, deps.log)
  const sql = `SELECT ${columns} FROM data LIMIT ${SUGGEST_SAMPLE_ROWS}`
  const result =
    reader === PIPELINE_READER
      ? await service.queryForPipeline(resourceId, sql)
      : await service.query(resourceId, sql, reader)
  return result.rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        typeof value === 'string' && value.length > SUGGEST_SAMPLE_CELL_CHARS
          ? `${value.slice(0, SUGGEST_SAMPLE_CELL_CHARS)}…`
          : value,
      ])
    )
  )
}

/**
 * The select list of the sample rows, or null for an empty one. Each name is
 * written once, as `COLUMNS` allows: long headers would otherwise take the
 * statement past the query's length limit. Text is cut one character over the
 * clamp, so that a cut cell still says it was.
 */
function sampleColumns(schema: ResourceSchema | null): string | null {
  const shown = (schema?.columns ?? [])
    .slice(0, SUGGEST_MAX_COLUMNS)
    .filter((c) => c.type !== 'geometry')
  const pick = (columns: typeof shown) =>
    `COLUMNS([${columns.map((c) => sqlLiteral(c.name)).join(', ')}])`
  const text = shown.filter((c) => c.type === 'string')
  const others = shown.filter((c) => c.type !== 'string')
  const parts = [
    ...(text.length > 0 ? [`left(${pick(text)}::VARCHAR, ${SUGGEST_SAMPLE_CELL_CHARS + 1})`] : []),
    ...(others.length > 0 ? [pick(others)] : []),
  ]
  return parts.length > 0 ? parts.join(', ') : null
}

/** Head of the storage original, decoded and stripped of a cut multi-byte char */
export async function readTextHead(
  storageKey: string,
  deps: MaterialDeps,
  source: { format: string; metadata: unknown }
): Promise<string> {
  const { stream } = await deps.storage.downloadRange(storageKey, 0, SUGGEST_TEXT_HEAD_BYTES - 1)
  const buffer = await readAll(stream)
  // Prefer the encoding the Interpret step detected on the full file; only
  // re-detect when the pipeline row predates encoding persistence
  const persisted = (source.metadata as { encoding?: unknown } | null)?.encoding
  const encoding =
    typeof persisted === 'string' && persisted
      ? persisted
      : detectEncoding(source.format.toLowerCase(), buffer)
  return stripTrailingReplacementChar(bufferToUtf8(buffer, encoding))
}

/** Head of the text head an earlier Interpret wrote as an object of its own —
 *  as UTF-8, so no encoding detection (ADR-040 addendum) */
async function readArtifactTextHead(textHeadKey: string, deps: MaterialDeps): Promise<string> {
  const { stream } = await deps.storage.downloadRange(textHeadKey, 0, SUGGEST_TEXT_HEAD_BYTES - 1)
  const buffer = await readAll(stream)
  return stripTrailingReplacementChar(buffer.toString('utf-8'))
}

/**
 * Whether this head is the whole of what was extracted, or where the budget
 * ran out.
 *
 * It decides what a ratio taken over the head can mean. Capped, the head
 * measures {@link SUGGEST_TEXT_HEAD_BYTES} and nothing about the document:
 * 16KB of Japanese over a 467-page yearbook reads as 11 characters a page
 * whatever the file holds, and that one held 1,034 (ADR-053 §3.6).
 *
 * The slack is one UTF-8 character: the range is cut on a byte boundary and
 * {@link stripTrailingReplacementChar} takes off whatever that split.
 */
export function textHeadWasCapped(text: string): boolean {
  return Buffer.byteLength(text, 'utf-8') >= SUGGEST_TEXT_HEAD_BYTES - 4
}

/** File paths from the Interpret step's ZIP manifest, capped by entry count.
 *  The read is byte-capped: entry paths are attacker-controlled, so the
 *  manifest can be made arbitrarily large despite the worker's entry cap */
export async function readZipFileList(
  previewKey: string,
  deps: MaterialDeps
): Promise<{ fileList: string[]; fileCount: number | null }> {
  const buffer = await readAll(
    await deps.storage.download(previewKey),
    SUGGEST_ZIP_MANIFEST_MAX_BYTES
  )
  const manifest = JSON.parse(buffer.toString('utf-8')) as ZipManifest
  const fileList = (manifest.entries ?? [])
    .filter((entry) => !entry.isDirectory)
    .slice(0, SUGGEST_ZIP_MANIFEST_ENTRIES)
    .map((entry) => entry.path.slice(0, MAX_PATH_CHARS))
  // A listing cut short counted only what it listed: no file count to state.
  // One from an earlier worker, which walked every entry, still has the count
  if (manifest.totalEntries !== undefined) return { fileList, fileCount: null }
  return { fileList, fileCount: manifest.totalFiles ?? fileList.length }
}

export async function readAll(stream: Readable, maxBytes = Infinity): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new Error(`Stream exceeds ${maxBytes} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}
