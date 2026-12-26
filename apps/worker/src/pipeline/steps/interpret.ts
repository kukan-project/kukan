/**
 * KUKAN Pipeline — Interpret Step
 * Detects encoding for all text-based formats, then generates Parquet for CSV/TSV.
 * Non-text formats return null (skip).
 *
 * Reads the created version rather than the live object (ADR-046). The version
 * file is immutable, which is what lets this be re-run: the same input always
 * gives the same interpretation, and a run that failed here leaves something a
 * later one can pick up unchanged.
 */

import { randomUUID } from 'crypto'
import { createReadStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import {
  streamToBuffer,
  streamToTempFile,
  cleanupTempFile,
  siblingTempPath,
  readEncodingSample,
  readHead,
} from '../node-utils'
import { detectEncoding } from '@kukan/shared/encoding-node'
import {
  createLogger,
  contentFormat,
  FORMAT_SIGNATURE_BYTES,
  getPreviewKey,
  isTableSourceFormat,
  isDocumentFormat,
  isExcelFormat,
  isMarkdownFormat,
  isTextFormat,
  isZipFormat,
} from '@kukan/shared'
import type { NoTableReason, ReadingProposal, ResourceSchema, TableProfile } from '@kukan/shared'
import { withInterpretedVersion } from '../interpret/version'
import type { SettledReading } from '../interpret/table/settled-types'
import { runHeavy } from '@/heavy'
// A type only: the parsers stay in the heavy process
import type { ExtractedText } from '../interpret/document/document-text'
import { extractZipManifest } from '../interpret/zip'
import type { PipelineContext } from '../run/types'
import { abandonsRun } from '../run/abandons-run'
import { NO_ROW_GROUP_FIGURE } from '@kukan/api/services/pipeline/pipeline-service'

const log = createLogger({ name: 'worker' }).child({ component: 'interpret' })

export interface InterpretResult {
  previewKey: string | null
  /** The encoding text was read in; none for a document read by its parser. */
  encoding?: string
  /** Column schema (CSV/TSV only, when a Parquet preview was generated). */
  schema?: ResourceSchema
  /** Rows in a row group of the preview, as the written file reports them —
   *  `NO_ROW_GROUP_FIGURE` where it wrote one with no single size to give.
   *  @see InterpretedTableFile.rowGroupRows */
  rowGroupRows?: number
  /** Why no table came out, when none did. Persisted for the operator. */
  reason?: NoTableReason
  /** A workbook that is not a plain table: every reason (Excel-tables spec §5.8). */
  readingProposal?: ReadingProposal
  /** The table profile (ADR-063), with its artifact uploaded beside the preview. */
  profile?: TableProfile
  /**
   * The vocabulary packs the profile was read against (ADR-073), for the run
   * to check the setting has not moved on while it read.
   */
  vocabularyPacks?: string[]
  /** A document's text artifact, uploaded. */
  documentText?: InterpretedDocument
}

/** What interpreting a document (PDF, Office, Markdown) wrote: see `DocumentTextBlock`. */
export interface InterpretedDocument extends ExtractedText {
  key: string
}

/**
 * The pointers a document's interpretation leaves in the pipeline's metadata:
 * the suggestion and the abstract read the head of the text from the artifact,
 * and its bytes say whether there is any (ADR-040, ADR-053).
 */
export function documentTextMetadata(text: InterpretedDocument): Record<string, unknown> {
  return { documentTextKey: text.key, documentTextBytes: text.bytes }
}

/** The created version this step interprets. */
export interface InterpretSource {
  storageKey: string
  /**
   * Bytes the version holds, from its row. Known before the download, so a file
   * too large to interpret costs a sample rather than a full transfer.
   */
  size: number
  /** The settled types the version froze, read onto the table (Versioning ii-c §8.3). */
  reading?: SettledReading
}

export interface InterpretHooks {
  /**
   * The interpreted table, as a Parquet on local disk, for as long as this call
   * runs (ADR-046 §2). Layer 2 loads from here, so the catalog-wide lock covers
   * the load alone and not the interpretation that produced it.
   *
   * Called once the interpretation has returned, so its DuckDB instance is
   * closed before the ingest opens a session.
   *
   * Throwing fails the step. The caller records the ingest's own outcome inside
   * the hook, since layer 2 is advisory and rebuildable from layer 1.
   */
  onTable?(parquetPath: string): Promise<void>
  /**
   * The encoding, the moment it is settled — before anything that can fail.
   *
   * Detection reads the bytes first, so an interpretation that dies later
   * (DuckDB out of memory, a malformed CSV) used to discard an answer that was
   * already right. Losing it is invisible: all three readers of
   * `metadata.encoding` fall back to UTF-8, so it surfaces as mojibake in the
   * search index, the text endpoint and the material an AI suggestion is built
   * from — never as an error.
   */
  onEncoding?(encoding: string): Promise<void>
  /**
   * A document's file on local disk, before anything else reads it: its
   * embedded metadata (ADR-081) is there whether or not its text can be read.
   */
  onFile?(path: string): Promise<void>
}

/**
 * Interpret the version's bytes by their format: a text format's encoding, a
 * CSV/TSV's or JSON's Parquet preview and profile, a ZIP's manifest, a
 * document's text, and a workbook's text and, where it is a plain table, its
 * preview and profile too.
 * Null for a format there is nothing to read from (an image).
 */
export async function executeInterpret(
  resourceId: string,
  packageId: string,
  source: InterpretSource,
  format: string | null,
  ctx: PipelineContext,
  hooks: InterpretHooks = {}
): Promise<InterpretResult | null> {
  const { storageKey } = source
  // Unique to this run, so the object this run writes is never rewritten by a
  // later one. The pointer in resource_pipeline.preview_key is what readers
  // follow; the superseded object is deleted once that pointer moves.
  const writeToken = randomUUID()

  // ZIP: stream to temp file, extract manifest, upload JSON
  if (isZipFormat(format)) {
    const zipStream = await ctx.storage.download(storageKey)
    const tmpPath = await streamToTempFile(zipStream)
    try {
      const manifest = await extractZipManifest(tmpPath)
      if (!manifest) return null
      const previewKey = getPreviewKey(packageId, resourceId, 'json', writeToken)
      await ctx.putObject(previewKey, Buffer.from(JSON.stringify(manifest)), {
        contentType: 'application/json',
      })
      return { previewKey, encoding: 'UTF8' }
    } finally {
      await cleanupTempFile(tmpPath)
    }
  }

  if (!format) return null
  const fmt = format.toLowerCase()

  if (isDocumentFormat(fmt)) {
    // One download for both halves of a workbook: its table and its text
    const document = await downloadDocument(storageKey, fmt, ctx)
    try {
      await hooks.onFile?.(document.path)
      const workbook = isExcelFormat(fmt)
        ? await interpretWorkbookTable(
            resourceId,
            packageId,
            source,
            fmt,
            writeToken,
            ctx,
            hooks,
            document.path
          )
        : undefined
      // An encrypted workbook has no text to read either, and reading it would
      // fail the step that records why
      if (workbook?.reason === 'encrypted') return workbook
      const documentText = await interpretDocument(resourceId, packageId, document, writeToken, ctx)
      // Markdown is text as well, of a fixed encoding (UTF-8 by convention)
      return {
        previewKey: null,
        ...workbook,
        ...(isMarkdownFormat(fmt) && { encoding: 'UTF8' }),
        documentText,
      }
    } finally {
      await cleanupTempFile(document.path)
    }
  }

  if (!isTextFormat(fmt)) {
    return null
  }

  // XML: only need first 200 bytes for encoding declaration
  if (fmt === 'xml') {
    const xmlStream = await ctx.storage.download(storageKey)
    const headBuffer = await streamToBuffer(xmlStream, 200)
    const encoding = detectEncoding(fmt, headBuffer)
    return { previewKey: null, encoding }
  }

  // Non-table text (TXT/HTML): labelled from a sample, with no table to produce.
  // No reason to record — the sweep never offers a format an interpretation
  // makes no table from, so there is nothing here to take out of it.
  if (!isTableSourceFormat(fmt)) {
    const sample = await readEncodingSample(await ctx.storage.download(storageKey))
    return { previewKey: null, encoding: detectEncoding(fmt, sample) }
  }

  return interpretTable(resourceId, packageId, source, fmt, writeToken, ctx, hooks)
}

/**
 * CSV/TSV, JSON/GeoJSON and workbooks: publish what the interpretation
 * produced. The interpretation itself is shared with the lake retry, which
 * wants the table and nothing else (ADR-046).
 */
async function interpretTable(
  resourceId: string,
  packageId: string,
  source: InterpretSource,
  fmt: string,
  writeToken: string,
  ctx: PipelineContext,
  hooks: InterpretHooks,
  localPath?: string
): Promise<InterpretResult> {
  const vocabularyPacks = (await ctx.vocabularyPacks?.()) ?? []
  const roleOverrides = (await ctx.roleOverrides?.(resourceId)) ?? undefined
  const { encoding, schema, used, reason, rowGroupRows, readingProposal } =
    await withInterpretedVersion(
      source,
      fmt,
      ctx,
      async (table) => {
        const previewKey = getPreviewKey(packageId, resourceId, 'parquet', writeToken)
        // Beside the preview and under the same token, so the two describe one
        // interpretation and a package purge takes both by prefix.
        const { path: profilePath, ...profile } = table.profile ?? { columns: [] }
        const profileKey = profilePath
          ? getPreviewKey(packageId, resourceId, 'profile.ndjson.zst', writeToken)
          : undefined
        await Promise.all([
          ctx.putObject(previewKey, createReadStream(table.parquetPath), {
            contentType: 'application/vnd.apache.parquet',
          }),
          profileKey &&
            ctx.putObject(profileKey, createReadStream(profilePath!), {
              contentType: 'application/zstd',
            }),
        ])
        // Dead once uploaded, and the hook below can wait on a catalog-wide lock
        if (profilePath) await rm(profilePath, { force: true })

        // Handed over after the upload, so the preview exists whatever the hook
        // does with it.
        await hooks.onTable?.(table.parquetPath)
        return {
          previewKey,
          ...(table.profile && { profile: { ...profile, ...(profileKey && { key: profileKey }) } }),
        }
      },
      hooks.onEncoding,
      {
        profile: { vocabularyPacks, ...(roleOverrides && { roleOverrides }) },
        reading: source.reading,
        ...(localPath !== undefined && { localPath }),
      }
    )

  // The schema goes back whether or not there was a table. An empty one is not
  // a missing answer: it records that this version has been interpreted and
  // holds nothing to load, which is what stops the hourly sweep handing it out
  // again for good (ADR-046).
  return {
    previewKey: null,
    ...(encoding !== undefined && { encoding }),
    schema: schema ?? undefined,
    reason,
    ...(readingProposal && { readingProposal }),
    // A preview written says what it was asked, even with no single size to
    // give: left unrecorded, it reads as never asked, and the dashboard asks
    // an operator to confirm it
    rowGroupRows: used ? (rowGroupRows ?? NO_ROW_GROUP_FIGURE) : rowGroupRows,
    ...used,
    ...(used?.profile && { vocabularyPacks }),
  }
}

/**
 * A workbook's table, from the download its text is read from too. Its
 * failure is not the step's: the text is read whatever came of the table, as
 * it was before tables were read from workbooks. What ends the run still does.
 */
async function interpretWorkbookTable(
  resourceId: string,
  packageId: string,
  source: InterpretSource,
  fmt: string,
  writeToken: string,
  ctx: PipelineContext,
  hooks: InterpretHooks,
  localPath: string
): Promise<InterpretResult | undefined> {
  try {
    return await interpretTable(
      resourceId,
      packageId,
      source,
      fmt,
      writeToken,
      ctx,
      hooks,
      localPath
    )
  } catch (err) {
    if (abandonsRun(err)) throw err
    log.warn({ err, resourceId }, 'A workbook was left a document: reading its table failed')
    return undefined
  }
}

/**
 * Read a document's text, with where in the file each part of it is, and keep
 * it beside where a preview would be, under the same token (ADR-063 keeps a
 * table's profile there the same way). The suggest side and the abstract read
 * the head of the text from it (ADR-040, ADR-053).
 *
 * Kept whether or not there is text: a scan's pages and figures are what
 * reading it later starts from.
 */
async function interpretDocument(
  resourceId: string,
  packageId: string,
  document: { path: string; fmt: string },
  writeToken: string,
  ctx: PipelineContext
): Promise<InterpretedDocument> {
  const artifactPath = siblingTempPath(document.path, 'text.ndjson.zst')
  // In the heavy process: parsing is where a document's memory goes
  const { bytes } = await runHeavy(
    { kind: 'extract-text', documentPath: document.path, format: document.fmt, artifactPath },
    ctx.keepHeld
  )
  const key = getPreviewKey(packageId, resourceId, 'text.ndjson.zst', writeToken)
  await ctx.putObject(key, createReadStream(artifactPath), {
    contentType: 'application/zstd',
  })
  return { key, bytes }
}

/**
 * The version's file on local disk, named as what its bytes are: an XLSX
 * published as `.xls` is read as XLSX, and named so, as officeparser goes by
 * the name. The caller removes it (`cleanupTempFile`).
 */
async function downloadDocument(
  storageKey: string,
  declared: string,
  ctx: PipelineContext
): Promise<{ path: string; fmt: string }> {
  const path = await streamToTempFile(await ctx.storage.download(storageKey), declared)
  try {
    const fmt = contentFormat(declared, await readHead(path, FORMAT_SIGNATURE_BYTES))
    if (fmt === declared) return { path, fmt }
    const renamed = siblingTempPath(path, `data.${fmt}`)
    await rename(path, renamed)
    return { path: renamed, fmt }
  } catch (err) {
    await cleanupTempFile(path)
    throw err
  }
}
