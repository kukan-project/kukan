/**
 * KUKAN Resources REST API Routes
 * /api/v1/resources endpoints
 */

import { Hono } from 'hono'
import { receiveMultipartFile } from '../streams/multipart-file'
import { html } from 'hono/html'
import { zValidator } from '../middleware/validator'
import { z } from 'zod'
import { webLakeConfig } from '../services/query/lake-scan'
import { callerOf, clientIp } from '../middleware/client-ip'
import {
  ResourceService,
  UPLOAD_TOO_LARGE,
  omitStoragePointers,
} from '../services/resource-service'
import { ResourceVersionService } from '../services/resource-version-service'
import { VersionDiffService } from '../services/version-diff-service'
import { getServedFileMetadata } from '../services/version-file-metadata'
import {
  PipelineService,
  isQueryable,
  profiledColumns,
  shownPrimaryKey,
} from '../services/pipeline/pipeline-service'
import {
  isGone,
  readDocumentOutline,
  readDocumentText,
  readSection,
  textVersions,
  type DocumentSectionPart,
} from '../services/document-text'
import {
  assertOriginalServed,
  fileScanView,
  releaseInfected,
  scanBlocksOfServed,
  scanBlocksOfVersions,
} from '../services/malware-scan-service'
import { withDocumentRead } from '../services/document-read-slot'
import { describeFeed } from '../services/odata/feed-eligibility'
import { cancelResourceRun } from '../services/pipeline/pipeline-claim'
import { QueryService } from '../services/query/query-service'
import { enqueueResourceEmbedsIfDue } from '../services/search/resource-embedding'
import { setResourceSummary } from '../services/ai/resource-summary-service'
import {
  updateResourceSchema,
  resourceSummaryBodySchema,
  uploadUrlSchema,
  uploadCompleteSchema,
  columnSettingsBodySchema,
  revertResourceSchema,
  typeReviewBodySchema,
  versionNumberSchema,
  runPipelineSchema,
  KukanError,
  UnauthorizedError,
  NotFoundError,
  ValidationError,
  ConflictError,
  PayloadTooLargeError,
  getMimeType,
  detectContentType,
  versionedFilename,
  toCharset,
  isOfficeFormat,
  isIchitaroFormat,
  isImageFormat,
  isAudioFormat,
  isVideoFormat,
  isPdfFormat,
  isJsonFormat,
  MAX_UPLOAD_SIZE,
  SysadminRequiredError,
  JSON_PREVIEW_LIMIT,
  TEXT_PREVIEW_LIMIT,
  updateRunsPipeline,
  publicVocabulary,
} from '@kukan/shared'
import type { ColumnRolesView, DiffUnavailableReason } from '@kukan/shared'
import {
  MCP_SECTION_MAX_CHARS,
  MCP_SECTION_MAX_UNIT,
  QUERY_MAX_SQL_LENGTH,
  UPLOAD_URL_EXPIRES_S,
  SECTION_HEADING_MAX_CHARS,
} from '../config'
import { JsonMinifyStream } from '../streams/json-minify-stream'
import {
  canWritePackage,
  checkPackageWrite,
  resolveUserOrgIds,
  buildVisibilityFilters,
  MANAGE_ROLE,
  type AuthUser,
} from '../auth/permissions'
import {
  rebuildRestoredResource,
  settleResourceWrites,
  writeMarkedResourceDocs,
} from '../services/search/search-index'
import { pipeline, Readable } from 'stream'
import type { Database } from '@kukan/db'
import type { SearchFilters } from '@kukan/search-adapter'
import { publicCache } from '../middleware/cache-control'
import type { AppContext } from '../context'
import type { Context } from 'hono'

export const resourcesRouter = new Hono<{ Variables: AppContext }>()

/** Parse a `:v` path param into a version number (rejects junk; the int4 cap
 *  and its reasoning live on the shared schema). */
function parseVersionParam(raw: string): number {
  const parsed = versionNumberSchema.safeParse(Number(raw))
  if (!parsed.success) {
    throw new ValidationError('Invalid version number')
  }
  return parsed.data
}

/**
 * Response headers for an attachment download. The filename is sent twice:
 * an ASCII-only form for old clients, and RFC 5987 UTF-8 for everyone else.
 */
export function downloadHeaders(
  filename: string,
  contentType: string,
  size: number | null
): Headers {
  // A backslash quotes the next character in a quoted-string, so `abc\"` would
  // leave where the name ends to the reader
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/[\\"]/g, '_')
  const headers = new Headers({
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=0',
  })
  if (size) headers.set('Content-Length', String(size))
  return headers
}

/** A read of an object that is not there (purged, or replaced since its key was read) is a 404 */
function throwIfNotFound(err: unknown, resourceId: string, what = 'Resource file'): never {
  if (isGone(err)) throw new NotFoundError(what, resourceId)
  throw err
}

/** What either upload path says when the file is over the cap. */

/**
 * The type to record for an uploaded part. busboy reports a part without a
 * Content-Type as text/plain (RFC 7578 §4.4), indistinguishable from an
 * explicit one; that and octet-stream say nothing of the file, so the
 * extension decides when it is known, as it does for the browser's uploads.
 */
function uploadContentType(partType: string, filename: string): string {
  if (partType !== 'text/plain' && partType !== 'application/octet-stream') return partType
  const byName = detectContentType(filename)
  return byName === 'application/octet-stream' ? partType : byName
}

/**
 * Create pipeline record and enqueue processing job. A run already waiting for
 * the resource is the one returned: requests repeated before a worker gets to
 * it add no run, nor a turn in the heavy section, of their own.
 */
async function enqueuePipeline(c: Context<{ Variables: AppContext }>, resourceId: string) {
  const pipelineService = new PipelineService(c.get('db'), c.get('queue'))
  const jobId = await pipelineService.enqueue(resourceId, {
    priority: 'high',
    unlessWaiting: true,
  })
  return { pipeline_status: 'queued' as const, job_id: jobId }
}

type StoredResource = { id: string; storageKey: string | null; hash: string | null }

/** Refuse the file a resource serves while it may not be served (ADR-088) */
function assertServed(db: Database, { id, storageKey, hash }: StoredResource): Promise<void> {
  return assertOriginalServed(db, { resourceId: id, storageKey, hash })
}

/**
 * The object holding the resource's content, or a 404 when none is stored
 * (ADR-043): a link-type resource never fetched, an upload never completed, or
 * content a purge removed with no version to fall back to. The one way to the
 * key here, so that none is read without asking whether it may be served.
 */
async function servedKey(db: Database, res: StoredResource): Promise<string> {
  if (!res.storageKey) throw new NotFoundError('Resource file', res.id)
  await assertServed(db, res)
  return res.storageKey
}

const siteScans = (c: Context<{ Variables: AppContext }>) =>
  (c.get('env').MALWARE_SCANNER ?? 'none') !== 'none'

/** Where an upload's scan is queued, or null where the site scans nothing */
function scanQueue(c: Context<{ Variables: AppContext }>) {
  return siteScans(c) ? c.get('queue') : null
}

type ByteRange =
  | { kind: 'bounded'; start: number; end: number }
  | { kind: 'open'; start: number }
  | { kind: 'suffix'; length: number }

/**
 * Parse a Range header as one RFC 9110 byte range. Open-ended and suffix forms
 * must be honored in full: DuckDB-WASM probes the object size with
 * `Range: bytes=0-` and trusts the response's Content-Length, so clamping an
 * open-ended range makes the client misread the file size (ADR-048).
 * 'ignore' = serve the full body instead — for a range unit we do not
 * understand (a MUST in RFC 9110 §14.2) and for multi-range (a MAY).
 * 'invalid' (416) is reserved for a malformed bytes specifier, including
 * numerals past 2^53: unguarded, 1e21+ turns into exponent notation in the
 * upstream Range header, which S3 ignores — a full 200 body the adapter would
 * then mislabel as a 206.
 */
function parseByteRange(header: string): ByteRange | 'invalid' | 'ignore' {
  if (!/^\s*bytes=/i.test(header) || header.includes(',')) return 'ignore'
  const m = header.match(/^\s*bytes=(\d*)-(\d*)\s*$/i)
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid'
  const first = m[1] === '' ? undefined : parseInt(m[1], 10)
  const second = m[2] === '' ? undefined : parseInt(m[2], 10)
  if (first !== undefined && !Number.isSafeInteger(first)) return 'invalid'
  if (second !== undefined && !Number.isSafeInteger(second)) return 'invalid'
  if (first === undefined) return { kind: 'suffix', length: second! }
  if (second === undefined) return { kind: 'open', start: first }
  return second < first ? 'invalid' : { kind: 'bounded', start: first, end: second }
}

/** Concrete offsets for a range against a known size; null = unsatisfiable (416). */
function resolveRange(range: ByteRange, size: number): { start: number; end: number } | null {
  if (range.kind === 'suffix') {
    if (range.length === 0 || size === 0) return null
    return { start: Math.max(0, size - range.length), end: size - 1 }
  }
  if (range.start >= size) return null
  return {
    start: range.start,
    end: range.kind === 'bounded' ? Math.min(range.end, size - 1) : size - 1,
  }
}

/** S3-compatible backends reject a start at/past EOF with InvalidRange. */
function isRangeNotSatisfiable(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'InvalidRange') ||
    (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 416
  )
}

/** Resolve preview storage key and content type for a resource */
async function resolvePreviewTarget(
  db: Database,
  resource: StoredResource & { format: string | null },
  table = false
): Promise<{ storageKey: string; contentType: string } | null> {
  // A workbook is drawn from its own bytes and read as a table from the
  // Parquet its interpretation wrote (ADR-057): the table reader asks for that
  if (
    !table &&
    (isPdfFormat(resource.format) ||
      isOfficeFormat(resource.format) ||
      isIchitaroFormat(resource.format) ||
      isImageFormat(resource.format) ||
      isAudioFormat(resource.format) ||
      isVideoFormat(resource.format))
  ) {
    return {
      storageKey: await servedKey(db, resource),
      contentType: getMimeType(resource.format!)!,
    }
  }
  const pipelineService = new PipelineService(db)
  const status = await pipelineService.getStatus(resource.id)
  if (!status?.previewKey) return null
  return { storageKey: status.previewKey, contentType: detectContentType(status.previewKey) }
}

/** Check the caller's role in the organization of the resource (or draft access, ADR-039) */
async function authorizeResource(
  db: Database,
  user: AuthUser,
  resourceService: ResourceService,
  resourceId: string,
  role: 'editor' | 'admin',
  states?: Parameters<ResourceService['getByIdWithOwnership']>[2]
): Promise<void> {
  // The parent by its id alone, joined to the resource: a dataset's name may be
  // another dataset's id, and a lookup by name or id answers with that one
  // wherever the id's own row is out of the states asked for (in the trash).
  // A resource the caller cannot see is not there, as the reads say
  const { pkg } = await resourceService.getByIdWithOwnership(resourceId, user, states)
  await checkPackageWrite(db, user, pkg, role)
}

/** The live resource, for a caller who may edit it */
async function checkResourcePermission(
  db: Database,
  user: AuthUser,
  resourceService: ResourceService,
  resourceId: string
) {
  await authorizeResource(db, user, resourceService, resourceId, 'editor')
  return resourceService.getById(resourceId)
}

// --- Read endpoints ---

// GET /api/v1/resources/count - Count active resources with same visibility as package search
resourcesRouter.get('/count', async (c) => {
  const user = c.get('user')
  const myOrg = c.req.query('my_org') === 'true'
  const db = c.get('db')

  // Visibility counts every membership; my_org narrows to the orgs the viewer
  // may write in, matching the dashboard listing it accompanies
  const userOrgIds = await resolveUserOrgIds(db, user)
  const manageOrgIds = myOrg ? await resolveUserOrgIds(db, user, MANAGE_ROLE) : undefined

  // No editor membership → 0
  if (manageOrgIds?.length === 0) {
    return c.json({ count: 0 })
  }

  // Build visibility filters (same logic as packages list)
  const filters: SearchFilters = {
    ...buildVisibilityFilters(user, userOrgIds),
    ...(manageOrgIds?.length && { ownerOrgIds: manageOrgIds }),
  }

  // Dashboard (my_org=true) uses PostgreSQL adapter for DB consistency
  const search = myOrg ? c.get('dbSearch') : c.get('search')
  const count = await search.sumResourceCount({ filters })
  return c.json({ count })
})

// GET /api/v1/resources/formats - Get distinct resource formats the viewer
// may see; publicCache() keeps only the anonymous response in the shared cache
resourcesRouter.get('/formats', publicCache(), async (c) => {
  const service = new ResourceService(c.get('db'))
  const formats = await service.getDistinctFormats(c.get('user'))
  return c.json(formats)
})

// GET /api/v1/resources/:id - Get resource by ID
resourcesRouter.get('/:id', async (c) => {
  const id = c.req.param('id')
  const user = c.get('user')
  const service = new ResourceService(c.get('db'))
  const [res, blocks] = await Promise.all([
    service.getByIdWithAccessCheck(id, user),
    scanBlocksOfServed(c.get('db'), { resourceIds: [id] }),
  ])
  return c.json({ ...omitStoragePointers(res), fileScan: blocks.get(res.id) ?? null })
})

// GET /api/v1/resources/:id/text - Stream raw bytes with charset header
// Browser decodes via Content-Type charset; no server-side encoding conversion needed.
// Hard-limited to TEXT_PREVIEW_LIMIT for preview; use /download for full file.
resourcesRouter.get('/:id/text', async (c) => {
  const id = c.req.param('id')
  const db = c.get('db')
  const user = c.get('user')
  const [resource, pipelineStatus] = await Promise.all([
    new ResourceService(db).getByIdWithAccessCheck(id, user),
    new PipelineService(db).getStatus(id),
  ])
  const encoding =
    ((pipelineStatus?.metadata as Record<string, unknown> | null)?.encoding as
      string | undefined) ?? 'UNKNOWN'

  const charset = toCharset(encoding)
  const key = await servedKey(db, resource)
  const storage = c.get('storage')
  let result
  try {
    result = await storage.downloadRange(key, 0, TEXT_PREVIEW_LIMIT - 1)
  } catch (err) {
    throwIfNotFound(err, id)
  }
  const isTruncated = result.totalSize > TEXT_PREVIEW_LIMIT

  return new Response(Readable.toWeb(result.stream) as ReadableStream, {
    headers: {
      'Content-Type': `text/plain; charset=${charset}`,
      'X-Detected-Encoding': encoding,
      'X-Truncated': String(isTruncated),
      'Cache-Control': 'private, max-age=300',
    },
  })
})

/** The resource as the viewer may see it, and its document text artifact; 404 for either missing. */
async function openDocumentText(c: Context<{ Variables: AppContext }>, id: string) {
  const db = c.get('db')
  const [res, text] = await Promise.all([
    new ResourceService(db).getByIdWithAccessCheck(id, c.get('user')),
    new PipelineService(db).getDocumentText(id),
  ])
  if (!text) throw new NotFoundError('Document text', id)
  return { latestVersion: res.latestVersion, text }
}

/** A part of a section as a block: its text cut where the part is, and of a sheet, the rows that text is. */
function partBlock({ block, text, offset, rows }: DocumentSectionPart) {
  return { ...block, loc: rows ? { ...block.loc, rows } : block.loc, text, offset }
}

// GET /api/v1/resources/:id/document-text - A document's extracted text as
// blocks, with the page, slide or sheet each is from and the headings over it.
// Hard-limited to TEXT_PREVIEW_LIMIT bytes of text, like /text.
resourcesRouter.get('/:id/document-text', async (c) => {
  const id = c.req.param('id')
  const { latestVersion, text } = await openDocumentText(c, id)

  let content
  try {
    content = await readDocumentText(c.get('storage'), text.key, TEXT_PREVIEW_LIMIT)
  } catch (err) {
    throwIfNotFound(err, id, 'Document text')
  }
  c.header('Cache-Control', 'private, max-age=300')
  return c.json({ ...content, ...textVersions(latestVersion, text) })
})

const unitParam = z.coerce.number().int().min(1).max(MCP_SECTION_MAX_UNIT).optional()

// GET /api/v1/resources/:id/document-outline - A document's headings, or a
// workbook's sheets, with the pages, slides or rows each spans, and the pages
// whose text cannot be read. As get_document_outline lists them, uncut up to
// DOCUMENT_OUTLINE_MAX_ENTRIES; `truncated` says there was more.
resourcesRouter.get(
  '/:id/document-outline',
  zValidator('query', z.object({ from: unitParam, to: unitParam })),
  async (c) => {
    const id = c.req.param('id')
    const { from, to } = c.req.valid('query')
    const { latestVersion, text } = await openDocumentText(c, id)

    let outline
    try {
      const { signal } = c.req.raw
      outline = await withDocumentRead(
        () => readDocumentOutline(c.get('storage'), text.key, { from, to }, { signal }),
        { signal, caller: callerOf(c) }
      )
    } catch (err) {
      throwIfNotFound(err, id, 'Document text')
    }
    c.header('Cache-Control', 'private, max-age=300')
    return c.json({ ...outline, ...textVersions(latestVersion, text) })
  }
)

// GET /api/v1/resources/:id/document-section - A document's text by where it
// is: pages, slides or sheets (from/to), a heading, or both, up to max_chars.
// A section that goes on gives a cursor in `next`; so does one that stopped at
// what one request may read, with no parts where it found none yet, and each of
// /passages, to read on from its page. A cursor carries its selection, so
// from/to/heading are then not read.
resourcesRouter.get(
  '/:id/document-section',
  zValidator(
    'query',
    z.object({
      from: unitParam,
      to: unitParam,
      heading: z.string().regex(/\S/).max(SECTION_HEADING_MAX_CHARS).optional(),
      max_chars: z.coerce.number().int().min(1).max(MCP_SECTION_MAX_CHARS).optional(),
      cursor: z.string().min(1).optional(),
    })
  ),
  async (c) => {
    const id = c.req.param('id')
    const { from, to, heading, max_chars, cursor } = c.req.valid('query')
    const { latestVersion, text } = await openDocumentText(c, id)

    let read
    try {
      const { signal } = c.req.raw
      const request = { from, to, heading, cursor, maxChars: max_chars, signal }
      read = await withDocumentRead(() => readSection(c.get('storage'), text.key, request), {
        signal,
        caller: callerOf(c),
      })
    } catch (err) {
      throwIfNotFound(err, id, 'Document text')
    }
    if (read === 'malformed') throw new ValidationError('The cursor is not one this API gave')
    if (read === 'stale') {
      throw new ConflictError(
        'The cursor is from another document, or from before this one was extracted again'
      )
    }
    const { section, next } = read
    c.header('Cache-Control', 'private, max-age=300')
    return c.json({
      parts: section.parts.map(partBlock),
      next,
      ...(section.unmatched && { unmatched: section.unmatched }),
      ...textVersions(latestVersion, text),
    })
  }
)

// GET /api/v1/resources/:id/json - Serve minified JSON/GeoJSON.
// Returns 413 if file exceeds limit (truncated JSON is unparseable).
resourcesRouter.get('/:id/json', async (c) => {
  const id = c.req.param('id')
  const db = c.get('db')
  const user = c.get('user')
  const resource = await new ResourceService(db).getByIdWithAccessCheck(id, user)

  if (!isJsonFormat(resource.format)) {
    throw new KukanError(
      `Format "${resource.format ?? 'unknown'}" is not a JSON format`,
      'UNSUPPORTED_MEDIA_TYPE',
      415
    )
  }

  const jsonTooLarge = () =>
    new PayloadTooLargeError(`JSON file exceeds preview limit (${JSON_PREVIEW_LIMIT} bytes)`)

  // Fast reject by DB size (avoids storage round-trip)
  if (resource.size != null && resource.size > JSON_PREVIEW_LIMIT) {
    throw jsonTooLarge()
  }

  const key = await servedKey(db, resource)
  const storage = c.get('storage')

  // Single storage call: fetch up to limit bytes and check actual size
  let rangeResult
  try {
    rangeResult = await storage.downloadRange(key, 0, JSON_PREVIEW_LIMIT - 1)
  } catch (err) {
    throwIfNotFound(err, id)
  }
  if (rangeResult.totalSize > JSON_PREVIEW_LIMIT) {
    rangeResult.stream.destroy()
    throw jsonTooLarge()
  }

  const contentType = getMimeType(resource.format!) || 'application/json'
  // Not `.pipe()`, which leaves the storage read open when the client hangs up;
  // a failure reaches the client through `minified`
  const minified = pipeline(rangeResult.stream, new JsonMinifyStream(), () => {})

  return new Response(Readable.toWeb(minified) as ReadableStream, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=300',
    },
  })
})

// GET /api/v1/resources/:id/download - Stream file download (public)
// Upload resources: stream from Storage. External URL: 302 redirect.
resourcesRouter.get('/:id/download', async (c) => {
  const id = c.req.param('id')
  const user = c.get('user')
  const service = new ResourceService(c.get('db'))
  const resource = await service.getByIdWithAccessCheck(id, user)

  // External URL: redirect to original URL (http/https only to prevent open redirect)
  if (resource.urlType !== 'upload' && resource.url) {
    if (!/^https?:\/\//i.test(resource.url)) {
      throw new ValidationError('Resource URL has an unsupported scheme')
    }
    await assertServed(c.get('db'), resource)
    return c.redirect(resource.url, 302)
  }

  const key = await servedKey(c.get('db'), resource)
  // Built before the read is opened: a stored value no header can carry throws here
  const filename = resource.url || resource.id
  const headers = downloadHeaders(
    filename,
    resource.mimetype || detectContentType(filename),
    resource.size
  )

  // Uploaded file: stream from Storage
  const storage = c.get('storage')
  let nodeStream
  try {
    nodeStream = await storage.download(key)
  } catch (err) {
    throwIfNotFound(err, id)
  }

  return new Response(Readable.toWeb(nodeStream) as ReadableStream, { headers })
})

// GET /api/v1/resources/:id/preview - Server-proxied preview with Range support. `?as=table`
// asks for the table the interpretation wrote, which a workbook has beside its original
// Used by hyparquet (Parquet preview) and local storage (file:// URLs).
resourcesRouter.get('/:id/preview', async (c) => {
  const id = c.req.param('id')
  const user = c.get('user')
  const service = new ResourceService(c.get('db'))
  const resource = await service.getByIdWithAccessCheck(id, user)
  const storage = c.get('storage')

  const target = await resolvePreviewTarget(c.get('db'), resource, c.req.query('as') === 'table')
  if (!target) {
    return c.json({ error: 'Preview not available' }, 404)
  }
  const { storageKey, contentType } = target

  const baseHeaders = {
    // Security headers for user-uploaded content served inline:
    // - nosniff: prevent MIME-sniffing (e.g. HTML disguised as .png)
    // - CSP: no script, form or access to the site's origin in SVG opened
    //   directly in browser tab
    //   (<img> tags ignore CSP on sub-resource loads, so preview rendering is unaffected)
    'X-Content-Type-Options': 'nosniff',
    ...(contentType === 'image/svg+xml' && {
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    }),
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=300',
  }

  // HEAD: range handling is defined for GET only (RFC 9110 §14.2), so Range is
  // ignored — before it is even parsed, or a malformed header would 416 here —
  // and the full size answered from object metadata alone. Hono routes HEAD
  // through this GET handler and drops the body, which would otherwise open
  // (and discard) a storage stream per probe — and a HEAD without
  // Content-Length forces hyparquet/DuckDB-WASM onto their fallback paths.
  if (c.req.method === 'HEAD') {
    const meta = await storage.head(storageKey)
    if (!meta) {
      return c.json({ error: 'Preview not available' }, 404)
    }
    return new Response(null, {
      headers: { ...baseHeaders, 'Content-Length': String(meta.size) },
    })
  }

  // Range requests for Parquet pagination and remote-file readers (RFC 9110)
  const rangeHeader = c.req.header('range')
  const parsed = rangeHeader ? parseByteRange(rangeHeader) : null
  if (parsed === 'invalid') {
    return new Response('Invalid Range', { status: 416 })
  }
  const range = parsed === 'ignore' ? null : parsed
  const notSatisfiable = (size?: number) =>
    new Response(null, {
      status: 416,
      headers: size !== undefined ? { 'Content-Range': `bytes */${size}` } : undefined,
    })

  if (range) {
    let result
    try {
      if (range.kind === 'suffix') {
        // The (start, end?) adapter surface cannot express `bytes=-N` — kept
        // that small on purpose for one rare request form — so the suffix is
        // resolved against the object size first.
        const meta = await storage.head(storageKey)
        if (!meta) {
          return c.json({ error: 'Preview not available' }, 404)
        }
        const resolved = resolveRange(range, meta.size)
        if (!resolved) {
          return notSatisfiable(meta.size)
        }
        result = await storage.downloadRange(storageKey, resolved.start, resolved.end)
      } else {
        result = await storage.downloadRange(
          storageKey,
          range.start,
          range.kind === 'bounded' ? range.end : undefined
        )
      }
    } catch (err) {
      if (isRangeNotSatisfiable(err)) {
        const meta = await storage.head(storageKey)
        return notSatisfiable(meta?.size)
      }
      throwIfNotFound(err, id)
    }

    // A backend that ignored the Range sent the whole object; labeling that
    // 206 would make range readers treat the full body as the requested slice.
    if (!result.partial) {
      return new Response(Readable.toWeb(result.stream) as ReadableStream, {
        headers: { ...baseHeaders, 'Content-Length': String(result.totalSize) },
      })
    }

    return new Response(Readable.toWeb(result.stream) as ReadableStream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${result.start}-${result.end}/${result.totalSize}`,
        'Content-Length': String(result.end - result.start + 1),
      },
    })
  }

  // Full response (no Range header, or a multi-range we choose not to serve)
  let nodeStream
  try {
    nodeStream = await storage.download(storageKey)
  } catch (err) {
    throwIfNotFound(err, id)
  }

  return new Response(Readable.toWeb(nodeStream) as ReadableStream, {
    headers: baseHeaders,
  })
})

/**
 * What the page a resource links to may do in its frame. It has an origin of
 * its own to be itself in, and none of these reaches ours; what is left out is
 * taking the whole tab elsewhere, and dialogs that would look like this site's.
 */
const ORIGINAL_PAGE_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads'

// GET /api/v1/resources/:id/original-page - The page an external HTML resource links to,
// in a frame (ADR-086). A page of its own so that its policy, not the site's, is what lets
// another host in: the site's `frame-src` keeps an Office document from leaving its frame
// (ADR-065 decision 2). For the same reason it takes nothing from the request but the id,
// and answers no frame but one a page of ours opened.
resourcesRouter.get('/:id/original-page', async (c) => {
  const id = c.req.param('id')
  const { framedUrl, resource } = await new ResourceService(c.get('db')).getByIdWithOwnership(
    id,
    c.get('user')
  )
  if (!framedUrl) throw new NotFoundError('Original page', id)
  await assertServed(c.get('db'), resource)
  c.header('Cache-Control', 'private, no-store')
  // Any other way in goes to the site itself. Opened as a page, this would show it under our
  // address. A document's sandboxed frame that navigated itself here is of another origin,
  // and its sibling could post to the window this would open; the site's `frame-src` stops
  // the redirect.
  if (
    c.req.header('sec-fetch-site') !== 'same-origin' ||
    c.req.header('sec-fetch-dest') !== 'iframe'
  )
    return c.redirect(framedUrl, 302)

  c.header('X-Content-Type-Options', 'nosniff')
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-src https:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
  )
  const { href, host } = new URL(framedUrl)
  return c.html(
    html`<!doctype html>
      <meta charset="utf-8" />
      <title>${host}</title>
      <style>
        body {
          margin: 0;
        }
        iframe {
          display: block;
          width: 100%;
          height: 100vh;
          border: 0;
        }
      </style>
      <iframe
        src="${href}"
        title="${host}"
        sandbox="${ORIGINAL_PAGE_SANDBOX}"
        referrerpolicy="no-referrer"
      ></iframe>`
  )
})

// GET /api/v1/resources/:id/file-metadata - What is embedded in the file served now
// (ADR-081): names and locations, so for those who may edit the dataset only.
resourcesRouter.get('/:id/file-metadata', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  await authorizeResource(db, user, new ResourceService(db), id, 'editor')
  c.header('Cache-Control', 'private, no-store')
  return c.json({ reading: await getServedFileMetadata(db, id) })
})

// GET /api/v1/resources/:id/file-scan - Whether the malware scan holds the original back
// (ADR-088). What the scan came to is for those who may edit the dataset.
resourcesRouter.get('/:id/file-scan', async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { resource, pkg } = await new ResourceService(db).getByIdWithOwnership(
    c.req.param('id'),
    user
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(
    await fileScanView(db, resource.id, {
      scans: siteScans(c),
      isEditor: async () => !!user && (await canWritePackage(db, user, pkg, 'editor')),
    })
  )
})

// POST /api/v1/resources/:id/file-scan/release - Serve a file again whose find was false.
// Sysadmin only. By its hash, so that a file replaced meanwhile is not the one let go.
resourcesRouter.post(
  '/:id/file-scan/release',
  zValidator('json', z.object({ hash: z.string().min(1).max(200) })),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()
    if (!user.sysadmin) throw new SysadminRequiredError('Only sysadmin can release a scanned file')

    const db = c.get('db')
    const res = await new ResourceService(db).getById(c.req.param('id'))
    await releaseInfected(
      db,
      { resourceId: res.id, packageId: res.packageId, hash: c.req.valid('json').hash },
      user
    )
    return c.json(
      await fileScanView(db, res.id, { scans: siteScans(c), isEditor: async () => true })
    )
  }
)

// GET /api/v1/resources/:id/pipeline-status - Check pipeline progress
resourcesRouter.get('/:id/pipeline-status', async (c) => {
  const id = c.req.param('id')
  const db = c.get('db')
  const user = c.get('user')
  // Same visibility check as download/preview/schema — draft/private resources stay hidden
  const { pkg, framedUrl } = await new ResourceService(db).getByIdWithOwnership(id, user)
  const pipelineService = new PipelineService(db)
  // Where a revert would put the content, and the generation it would be acting
  // on. Served with the status because the revert control lives on it and
  // echoes both back (ADR-044 §4): the destination is what makes a resend land
  // in the same place, the generation is what refuses a request that was
  // overtaken by newer content.
  const [status, revert] = await Promise.all([
    pipelineService.getStatus(id),
    new ResourceVersionService(db).revertContext(id),
  ])
  const resourceFields = {
    revert_target: revert.revertTarget,
    live_revision: revert.liveRevision,
    has_content: revert.hasContent,
    // Whether `GET /:id/original-page` has a page to show. It tells its callers apart by
    // Fetch Metadata, which a browser does not send to a site served over plain http
    has_original_page: framedUrl !== null && c.req.header('sec-fetch-site') !== undefined,
  }

  if (!status) {
    return c.json({ id, pipeline_status: null, steps: [], ...resourceFields })
  }

  // Whoever can edit the resource entered the URL, so they get to see why it
  // failed; everyone else gets a generic message rather than error text that
  // could be used to probe hosts. Resolved only when there is an error to
  // show, since the dashboard polls this endpoint.
  const hasError = !!status.error || status.steps.some((s) => s.error)
  const showDetail = hasError && !!user && (await canWritePackage(db, user, pkg, 'editor'))
  const sanitizeError = (err: string | null) =>
    !err ? null : showDetail ? err : 'Processing failed'

  return c.json({
    id,
    pipeline_status: status.status,
    error: sanitizeError(status.error),
    updated: status.updated,
    ...resourceFields,
    steps: status.steps.map((s) => ({
      id: s.id,
      step_name: s.stepName,
      status: s.status,
      error: sanitizeError(s.error),
      started_at: s.startedAt,
      completed_at: s.completedAt,
    })),
  })
})

// GET /api/v1/resources/:id/schema - Column schema for a tabular resource (ADR-032)
// Lets clients (and the MCP get_resource_schema tool) discover field names/types
// before downloading the data. `queryable` matches what POST /:id/query will
// actually accept: a live preview Parquet plus a non-empty schema. The schema
// itself is still returned when only the preview is gone.
resourcesRouter.get('/:id/schema', async (c) => {
  const id = c.req.param('id')
  const db = c.get('db')
  const user = c.get('user')
  // Same visibility check as preview/download — the schema reveals the data's shape.
  const { resource: res, pkg } = await new ResourceService(db).getByIdWithOwnership(id, user)
  const read = await new PipelineService(db).getProfiledTarget(id)
  const target = read?.target ?? null
  const profile = read?.profile ?? null
  // Whether `/odata/v1/resources/:id` serves this table, why not when it does
  // not, what identifies its rows and whether a page of it may fail to read —
  // one answer, shared with the MCP tool that reports the same four things
  // (ADR-055). A page that simply omitted the URL would leave a publisher
  // comparing two resources and guessing which of them is broken.
  const [feed, noTableReasons] = await Promise.all([
    describeFeed(db, { id, size: res.size }, pkg, target),
    // Why a workbook is not a table is for its editors, as the dashboard shows
    // it; asked only where there is no table
    user &&
      !target?.schema?.columns.length &&
      canWritePackage(db, user, pkg, 'editor').then((editor) =>
        editor ? new ResourceVersionService(db).noTableReasonsOfServed(id) : null
      ),
  ])
  // `primaryKey` is the setting, not what the standing version was read under:
  // the public pages mark the key the way the picker's own sample does, and the
  // per-version reading is the versions endpoint's story.
  return c.json({
    id,
    queryable: isQueryable(target),
    odataRefusal: feed.refusal,
    odataWideRows: feed.wideRows,
    odataKey: feed.key,
    // The headings a BI tool sees under another name (ADR-055 決定 7)
    odataRenamed: feed.renamed,
    primaryKey: shownPrimaryKey(target),
    schema: target?.schema ?? null,
    // Why the version served is not a table, where it was read and is not one:
    // a workbook says every condition it missed (ADR-057). Its editors only
    ...(noTableReasons && { noTableReasons }),
    // Each column's role (ADR-063), at its position in `schema`, with what it
    // stands for where that is decided (ADR-073). Without the values —
    // get_resource_schema is where an agent reads those — and without the rule
    // or the evidence behind either, which the dashboard shows its editors.
    columnRoles:
      profile?.columns.map(({ role, vocabulary }) => {
        const shown = publicVocabulary(vocabulary)
        return { role, ...(shown && { vocabulary: shown }) }
      }) ?? null,
  })
})

// POST /api/v1/resources/:id/query - Run a read-only SQL query over the resource's
// preview Parquet (ADR-032 Part B). The data is exposed as a table named `data`.
// Visibility, "queryable" checks, sandboxing, and limits live in QueryService.
resourcesRouter.post(
  '/:id/query',
  zValidator('json', z.object({ sql: z.string().min(1).max(QUERY_MAX_SQL_LENGTH) })),
  async (c) => {
    const id = c.req.param('id')
    const { sql } = c.req.valid('json')
    const service = new QueryService(c.get('db'), c.get('storage'), c.get('logger'))
    const result = await service.query(id, sql, c.get('user'), {
      signal: c.req.raw.signal,
      ip: clientIp(c),
    })
    return c.json({ id, ...result })
  }
)

// --- Resource versions (ADR-043, layer 1) ---

// GET /api/v1/resources/:id/versions - List canonical file versions (newest first).
// Same visibility check as download/preview. Purged versions appear as tombstones.
// publicCache() marks only the anonymous variant cacheable — the public page's
// history section reads this — and holds it briefly, because a purge rewrites
// rows in place (ADR-026). Private resources 404 anonymously and stay uncached:
// the middleware tags successful responses only (pinned by integration test).
resourcesRouter.get('/:id/versions', publicCache(), async (c) => {
  const id = c.req.param('id')
  const db = c.get('db')
  await new ResourceService(db).getByIdWithAccessCheck(id, c.get('user'))
  const [versions, blocks] = await Promise.all([
    new ResourceVersionService(db).listByResource(id),
    scanBlocksOfVersions(db, id),
  ])
  // Over in seconds as a rule, and the page reads the list again when it is
  if ([...blocks.values()].includes('pending')) c.header('Cache-Control', 'private, no-store')
  return c.json({
    id,
    versions: versions.map((v) => ({ ...v, fileScan: blocks.get(String(v.version)) ?? null })),
  })
})

// GET /api/v1/resources/:id/versions/:v - Single version metadata. Cached on
// the same terms as the list; not longer, for the same purge reason.
resourcesRouter.get('/:id/versions/:v', publicCache(), async (c) => {
  const id = c.req.param('id')
  const version = parseVersionParam(c.req.param('v'))
  const db = c.get('db')
  await new ResourceService(db).getByIdWithAccessCheck(id, c.get('user'))
  const view = await new ResourceVersionService(db).getVersion(id, version)
  return c.json(view)
})

/**
 * Whether a reason a diff is unavailable is told to anyone who can see the
 * resource, or only to its editors (see the route). A record rather than a
 * list, so a reason added to the union has to be placed here.
 */
const DIFF_REASON_FOR_READERS: Record<DiffUnavailableReason, boolean> = {
  'no-previous-version': true,
  purged: true,
  'not-ingested': true,
  'key-missing': false,
  'key-null': false,
  'key-not-unique': false,
  'ingest-failed': false,
}

// GET /api/v1/resources/:id/versions/:v/diff - Row-level diff against another
// version (ADR-043 layer 2). `from` defaults to the preceding version. The SQL
// is composed server-side from version numbers; the ADR-032 query sandbox is a
// separate path and is not involved.
resourcesRouter.get('/:id/versions/:v/diff', async (c) => {
  const id = c.req.param('id')
  const version = parseVersionParam(c.req.param('v'))
  const fromRaw = c.req.query('from')
  const from = fromRaw === undefined ? undefined : parseVersionParam(fromRaw)
  const db = c.get('db')
  // Visibility, as for the version list and downloads: a diff shows rows of two
  // versions anyone who can see the resource can download. The cost of scanning
  // both snapshots is bounded where /query's is — the shared DuckDB slot, with
  // its per-caller cap and anonymous callers behind signed-in ones.
  const user = c.get('user')
  const { pkg } = await new ResourceService(db).getByIdWithOwnership(id, user)
  const service = new VersionDiffService(
    db,
    webLakeConfig(c.get('env')),
    c.get('storage'),
    c.get('queue')
  )
  // The request's own signal: a browser that hangs up (a page left, or dev's
  // double-fired fetch discarding its first attempt) must not keep scanning
  // both snapshots and holding the one DuckDB slot the live request needs.
  let view = await service.diff(id, version, from, c.req.raw.signal, callerOf(c))
  // A refused load says something an editor can act on (a key to correct, a
  // load to look into); to anyone else it is only that there is no snapshot
  if (
    !view.available &&
    !DIFF_REASON_FOR_READERS[view.reason] &&
    !(user && (await canWritePackage(db, user, pkg, 'editor')))
  ) {
    view = { ...view, reason: 'not-ingested' }
  }
  // Held briefly, because this is the most expensive GET here and the UI
  // re-expands the same diff as the user works. Not `immutable` for a day, which
  // is what it was: a snapshot is written once and never changes, but purging a
  // version destroys it (ADR-043 §5), and `immutable` is a promise not even a
  // reload will re-check — so rows from a purged version stayed on screen for
  // the rest of the day for anyone who had opened that diff. A minute covers the
  // re-expand and bounds the other thing to a minute.
  //
  // An unavailable answer is not cached at all: a version reported as
  // not-ingested becomes ingestable the moment the backfill runs.
  if (view.available) c.header('Cache-Control', 'private, max-age=60, must-revalidate')
  return c.json(view)
})

// GET /api/v1/resources/:id/versions/:v/download - Stream a specific version's bytes.
resourcesRouter.get('/:id/versions/:v/download', async (c) => {
  const id = c.req.param('id')
  const version = parseVersionParam(c.req.param('v'))
  const db = c.get('db')
  const resource = await new ResourceService(db).getByIdWithAccessCheck(id, c.get('user'))
  const { storageKey, size } = await new ResourceVersionService(db).getDownloadTarget(id, version)

  // Before the read is opened, as in the download above
  const original = resource.url || resource.id
  const headers = downloadHeaders(
    versionedFilename(original, version),
    resource.mimetype || detectContentType(original),
    size
  )

  const storage = c.get('storage')
  let nodeStream
  try {
    nodeStream = await storage.download(storageKey)
  } catch (err) {
    throwIfNotFound(err, id)
  }

  return new Response(Readable.toWeb(nodeStream) as ReadableStream, { headers })
})

// POST /api/v1/resources/:id/versions/:v/purge - make one version unobtainable.
// Sysadmin only; a reason is required and recorded. Claims the version (async),
// then a worker job destroys the content (rolling back the live version if needed).
// Layer 2 is rebuilt without the version — ADR-067.
resourcesRouter.post(
  '/:id/versions/:v/purge',
  zValidator('json', z.object({ reason: z.string().trim().min(1) })),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()
    if (!user.sysadmin) throw new SysadminRequiredError('Only sysadmin can purge resource versions')

    const id = c.req.param('id')
    const version = parseVersionParam(c.req.param('v'))
    const { reason } = c.req.valid('json')
    const db = c.get('db')

    // 404 if the resource doesn't exist.
    await new ResourceService(db).getById(id)

    const { view } = await new ResourceVersionService(db).claimPurge(
      id,
      version,
      user,
      reason,
      c.get('queue')
    )
    return c.json(view, 202)
  }
)

// POST /api/v1/resources/:id/versions/:v/type-review - A person's choice for
// each column the version's reading needs looked at (Versioning ii-c §8.4).
// Editor+, as the column settings it may write are.
resourcesRouter.post(
  '/:id/versions/:v/type-review',
  zValidator('json', typeReviewBodySchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const id = c.req.param('id')
    const version = parseVersionParam(c.req.param('v'))
    await checkResourcePermission(db, user, new ResourceService(db), id)

    const result = await new ResourceVersionService(db).reviewTypeChanges(
      id,
      version,
      c.req.valid('json').choices,
      { queue: c.get('queue'), logger: c.get('logger'), actor: user }
    )
    return c.json({ id, version, ...result })
  }
)

// --- Upload flow: upload-url → upload → upload-complete ---

// POST /api/v1/resources/:id/upload-url - Get presigned upload URL (new upload or replacement)
resourcesRouter.post('/:id/upload-url', zValidator('json', uploadUrlSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  const input = c.req.valid('json')

  const resourceService = new ResourceService(db)
  const existing = await checkResourcePermission(db, user, resourceService, id)

  const pendingKey = await resourceService.prepareForUpload(
    id,
    {
      filename: input.filename,
      contentType: input.contentType,
      format: input.format,
      presigned: true,
    },
    existing
  )

  const storage = c.get('storage')
  const uploadUrl = await storage.getSignedUploadUrl(
    pendingKey,
    input.contentType,
    UPLOAD_URL_EXPIRES_S,
    { originalFilename: input.filename }
  )

  return c.json({ upload_url: uploadUrl })
})

// POST /api/v1/resources/:id/upload - Server-side upload (multipart, for local storage).
// Streamed via receiveMultipartFile: never buffered, 413 over MAX_UPLOAD_SIZE.
resourcesRouter.post('/:id/upload', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')

  const resourceService = new ResourceService(db)
  const existing = await checkResourcePermission(db, user, resourceService, id)
  const storage = c.get('storage')

  const { result: pendingKey, size } = await receiveMultipartFile(
    c.req.raw,
    { field: 'file', maxFileSize: MAX_UPLOAD_SIZE, limitMessage: UPLOAD_TOO_LARGE },
    async (file) => {
      // The rule upload-url holds the name to. Refused before the stream is
      // read, which the helper turns into closing the body.
      const filename = uploadUrlSchema.shape.filename.safeParse(file.filename)
      if (!filename.success) {
        throw new ValidationError('The file part needs a filename of 1 to 500 characters')
      }
      const contentType = uploadContentType(file.contentType, filename.data)
      const pendingKey = await resourceService.prepareForUpload(
        id,
        { filename: filename.data, contentType },
        existing
      )
      await storage.upload(pendingKey, file.stream, {
        contentType,
        originalFilename: filename.data,
      })
      return pendingKey
    }
  )

  // Promote the key we wrote to, not whatever is pending now: a concurrent
  // request may have replaced it, and promoting that one would point the
  // resource at an object nobody has uploaded yet. Published as it lies: the
  // server wrote it, so nothing can write it again (contrast `completeUpload`).
  if (
    !(await resourceService.promoteUpload(
      id,
      pendingKey,
      { size, key: pendingKey },
      user,
      scanQueue(c)
    ))
  ) {
    throw new ValidationError(
      'A newer upload replaced this one before it completed',
      undefined,
      'upload-superseded'
    )
  }
  // The promotion marked the row: the replacement's name and format
  const [, queued] = await Promise.all([
    writeMarkedResourceDocs(c.get('db'), c.var, { resourceIds: [id] }),
    enqueuePipeline(c, id),
  ])
  return c.json(queued, 200)
})

// POST /api/v1/resources/:id/upload-complete - Notify upload done, enqueue pipeline
resourcesRouter.post(
  '/:id/upload-complete',
  zValidator('json', uploadCompleteSchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const id = c.req.param('id')

    const resourceService = new ResourceService(db)
    const existing = await checkResourcePermission(db, user, resourceService, id)

    // The precondition is that an upload is pending, which the service states
    // exactly. `url_type` no longer says so: it describes the content being
    // served, and only becomes 'upload' once this call publishes the new object.
    if (
      !(await resourceService.completeUpload(id, c.get('storage'), user, existing, scanQueue(c)))
    ) {
      throw new ValidationError(
        'No upload is pending for this resource',
        undefined,
        'upload-not-pending'
      )
    }
    // The promotion marked the row: the replacement's name and format
    const [, queued] = await Promise.all([
      writeMarkedResourceDocs(c.get('db'), c.var, { resourceIds: [id] }),
      enqueuePipeline(c, id),
    ])
    return c.json(queued, 200)
  }
)

// POST /api/v1/resources/:id/run-pipeline - Manually trigger pipeline processing (reprocess)
//
// `rebuildOnly` regenerates the derivatives from the object the resource already
// holds, fetching nothing (ADR-044 §4). Its own action rather than something a
// client has to remember: repairing a rebuild that failed after a revert is
// otherwise only reachable by resending that revert, and a request nobody kept
// is a repair nobody can make — leaving the plain reprocess, which re-reads an
// external URL and undoes the revert.
resourcesRouter.post(
  '/:id/run-pipeline',
  zValidator('json', runPipelineSchema.optional()),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const id = c.req.param('id')
    const resourceService = new ResourceService(db)
    await checkResourcePermission(db, user, resourceService, id)

    // `rebuildOnly` is the repair, not a variant of the run: an emptied
    // resource has nothing to rebuild from, and queueing one against it only
    // fails. The service reads which case applies so the caller does not have
    // to have kept the answer.
    if (c.req.valid('json')?.rebuildOnly) {
      const result = await new ResourceVersionService(db).repairDerivatives(id, {
        storage: c.get('storage'),
        search: c.get('search'),
        queue: c.get('queue'),
        logger: c.get('logger'),
      })
      return c.json({ id, ...result }, 200)
    }
    return c.json(await enqueuePipeline(c, id), 200)
  }
)

// POST /api/v1/resources/:id/cancel-pipeline - Stop the run processing this
// resource (ADR-044 §4). The content is left alone: putting it back is the next
// rung up, and not a decision to make for someone stopping a stuck run.
resourcesRouter.post('/:id/cancel-pipeline', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  const resourceService = new ResourceService(db)
  await checkResourcePermission(db, user, resourceService, id)

  // False means there was nothing running — reported rather than treated as an
  // error, since the caller's intent (this resource is not being processed) is
  // satisfied either way.
  return c.json({ id, cancelled: await cancelResourceRun(db, id) })
})

// POST /api/v1/resources/:id/revert - Stop the run and put the live content
// back to the newest surviving version (ADR-044 §4). For the wrong file having
// been uploaded: stopping alone leaves it live and downloadable.
resourcesRouter.post('/:id/revert', zValidator('json', revertResourceSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  const resourceService = new ResourceService(db)
  await checkResourcePermission(db, user, resourceService, id)

  const result = await new ResourceVersionService(db).revertLiveContent(id, c.req.valid('json'), {
    storage: c.get('storage'),
    search: c.get('search'),
    queue: c.get('queue'),
    logger: c.get('logger'),
    actor: user,
  })
  return c.json({ id, ...result })
})

// GET /api/v1/resources/:id/column-settings - What a person has settled about
// this resource's columns, and what there is to settle it over (spec §6.4).
// Editor+, matching the two writes below: this is the settings screen's read,
// not a description of the data.
resourcesRouter.get('/:id/column-settings', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  await checkResourcePermission(db, user, new ResourceService(db), id)

  const view = await new ResourceVersionService(db).columnSettings(id)
  return c.json({ id, ...view })
})

// POST /api/v1/resources/:id/column-settings/check - Would this key identify the
// resource's rows? Asked by the confirm screen before the settings are applied,
// because a key the content cannot be identified by is otherwise refused hours
// later at the ingest, on a version created regardless (spec §6.4).
resourcesRouter.post(
  '/:id/column-settings/check',
  zValidator('json', columnSettingsBodySchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const id = c.req.param('id')
    await checkResourcePermission(db, user, new ResourceService(db), id)

    const result = await new ResourceVersionService(db).checkPrimaryKey(
      id,
      c.req.valid('json'),
      // The caller's own abort, like a query and a diff: a picker that changes
      // re-fires this, and the abandoned scan must not hold the one slot the
      // live request needs.
      { lake: webLakeConfig(c.get('env')), signal: c.req.raw.signal, caller: callerOf(c) }
    )
    return c.json({ id, ...result })
  }
)

// PUT /api/v1/resources/:id/column-settings - Settle what a person decided about
// this resource's columns (spec §6.2). Today that is the primary key; ii-c adds
// settled types to the same body, because one apply has to be one version
// (§6.5). Editor+, like every other write to the resource.
//
// The version carrying the new reading is created by the rebuild this queues,
// not here — `queued` says a job is on its way and nothing more, the same two
// values the revert ladder answers with.
resourcesRouter.put(
  '/:id/column-settings',
  zValidator('json', columnSettingsBodySchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const id = c.req.param('id')
    await checkResourcePermission(db, user, new ResourceService(db), id)

    const result = await new ResourceVersionService(db).setColumnSettings(id, c.req.valid('json'), {
      queue: c.get('queue'),
      logger: c.get('logger'),
      actor: user,
    })
    return c.json({ id, ...result })
  }
)

// GET /api/v1/resources/:id/column-roles - Each column's role with the rule
// behind it (ADR-063 §決定 5). Editor+: the reasons are for whoever checks the
// rules; the public pages show the role alone.
resourcesRouter.get('/:id/column-roles', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  await checkResourcePermission(db, user, new ResourceService(db), id)

  // Not for content the resource no longer serves: an interpretation that
  // failed on new bytes leaves the previous one, and its reasons point at
  // values that are gone
  const read = await new PipelineService(db).getProfiledTarget(id)
  const columns = read?.target.describesLiveContent
    ? profiledColumns(read.target.schema, read.profile)
    : null
  return c.json({ columns } satisfies ColumnRolesView)
})

// PUT /api/v1/resources/:id/summary - Take an abstract off the page (org editor+)
//
// Hiding only. Overriding the text is withheld until the provenance it leaves
// behind is settled (`resourceSummaryBodySchema`), and this half carries none
// of that: one flag, no claim about who wrote what, and the only answer to a
// generated sentence that should not be on the page.
//
// No screen calls it yet — an editor reaches it through the API.
resourcesRouter.put('/:id/summary', zValidator('json', resourceSummaryBodySchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  await checkResourcePermission(db, user, new ResourceService(db), id)

  const result = await setResourceSummary(db, id, c.req.valid('json'), user)
  // The projection takes a hidden abstract off the resource's search document
  // and out of what its vector is built from, so both are stale the moment it
  // is hidden — and a document that kept it answers searches with text
  // somebody took down (ADR-053 §9.2). The service marked both; each is asked
  // for whenever its mark stands, so the retry of a request whose side effects
  // failed still asks again.
  await Promise.all([
    enqueueResourceEmbedsIfDue(db, c.var, { resourceIds: [id] }),
    writeMarkedResourceDocs(db, c.var, { resourceIds: [id] }),
  ])
  return c.json(result)
})

// --- CRUD endpoints ---

// PUT /api/v1/resources/:id - Update resource (org editor+)
resourcesRouter.put('/:id', zValidator('json', updateResourceSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  const resourceService = new ResourceService(db)
  await checkResourcePermission(db, user, resourceService, id)

  const input = c.req.valid('json')
  // Against the source the write replaced, not the one the permission check
  // read: another save can land in between
  const { updated: res, previous } = await resourceService.update(id, input, user)

  await Promise.all([
    settleResourceWrites(db, c.var, [res], 'high', () => updateRunsPipeline(previous, res)),
    enqueueResourceEmbedsIfDue(db, c.var, { packageId: res.packageId }),
  ])
  return c.json(res)
})

// DELETE /api/v1/resources/:id - Put the resource in its dataset's trash (org editor+)
resourcesRouter.delete('/:id', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const search = c.get('search')
  const id = c.req.param('id')
  const resourceService = new ResourceService(db)
  await checkResourcePermission(db, user, resourceService, id)

  const res = await resourceService.delete(id, user)
  await Promise.all([
    enqueueResourceEmbedsIfDue(db, c.var, { packageId: res.packageId }),
    // The delete marked the row: the document is removed under the sync's
    // lock, so a sync that read the row while it was live cannot restore it
    writeMarkedResourceDocs(db, c.var, { resourceIds: [res.id] }),
    // The resource is deleted whatever the index says: the delete marked the
    // row, and the content sweep removes the chunks this could not
    search.deleteContent(res.id).catch((err: unknown) => {
      c.get('logger').warn(
        { err, resourceId: res.id },
        'Content of a deleted resource not removed from the search index; the sweep will retry'
      )
    }),
  ])
  return c.json(res)
})

// POST /api/v1/resources/:id/restore - Take the resource out of the trash (org editor+)
resourcesRouter.post('/:id/restore', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  const resourceService = new ResourceService(db)
  await authorizeResource(db, user, resourceService, id, 'editor', ['deleted', 'active'])

  const res = await resourceService.restore(id, user)
  await rebuildRestoredResource(db, c.var, res.id)
  return c.json(res)
})

// POST /api/v1/resources/:id/purge - Erase a resource in the trash for good (org admin+)
// A job erases it: the answer says only that it is under way
resourcesRouter.post('/:id/purge', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const id = c.req.param('id')
  const resourceService = new ResourceService(db)
  await authorizeResource(db, user, resourceService, id, 'admin', ['deleted'])

  return c.json(await resourceService.purge(id, { actor: user, queue: c.get('queue') }), 202)
})
