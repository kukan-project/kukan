/**
 * Canonical format names, MIME types, and detection utilities.
 * Single source of truth for file format mapping across the codebase.
 */

import type { ContentType } from './pipeline-types'

/** Extension (lowercase) → canonical format name */
const FORMAT_MAP: Record<string, string> = {
  csv: 'CSV',
  tsv: 'TSV',
  json: 'JSON',
  geojson: 'GeoJSON',
  xml: 'XML',
  xlsx: 'XLSX',
  xls: 'XLS',
  pdf: 'PDF',
  zip: 'ZIP',
  doc: 'DOC',
  docx: 'DOCX',
  ppt: 'PPT',
  pptx: 'PPTX',
  odt: 'ODT',
  odp: 'ODP',
  ods: 'ODS',
  rtf: 'RTF',
  // Ichitaro, and its compressed forms, which are named but not read (ADR-051)
  jtd: 'JTD',
  jtt: 'JTT',
  jtdc: 'JTDC',
  jttc: 'JTTC',
  txt: 'TXT',
  html: 'HTML',
  htm: 'HTML',
  rdf: 'RDF',
  png: 'PNG',
  jpg: 'JPEG',
  jpeg: 'JPEG',
  gif: 'GIF',
  webp: 'WebP',
  svg: 'SVG',
  bmp: 'BMP',
  tif: 'TIFF',
  tiff: 'TIFF',
  mp3: 'MP3',
  m4a: 'M4A',
  aac: 'AAC',
  wav: 'WAV',
  flac: 'FLAC',
  ogg: 'OGG',
  oga: 'OGG',
  opus: 'OPUS',
  mp4: 'MP4',
  m4v: 'M4V',
  mov: 'MOV',
  webm: 'WebM',
}

/** Extension (lowercase) → MIME type */
const MIME_MAP: Record<string, string> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  geojson: 'application/geo+json',
  xml: 'application/xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pdf: 'application/pdf',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  odp: 'application/vnd.oasis.opendocument.presentation',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  rtf: 'application/rtf',
  // No IANA registration; the name PRONOM and Apache's mime.types give it
  jtd: 'application/x-js-taro',
  jtt: 'application/x-js-taro',
  jtdc: 'application/x-js-taro',
  jttc: 'application/x-js-taro',
  txt: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  rdf: 'application/rdf+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  // An Opus file is Ogg-encapsulated (RFC 7845); `audio/opus` names the bare RTP stream
  opus: 'audio/ogg',
  mp4: 'video/mp4',
  // An MP4 under Apple's extension
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
}

function getExtension(filename: string): string | undefined {
  const dotIndex = filename.lastIndexOf('.')
  if (dotIndex <= 0) return undefined
  return filename.slice(dotIndex + 1).toLowerCase()
}

/**
 * Mark a download filename as a specific version without breaking its
 * extension: `data.csv` → `data.v2.csv`. Appending instead would yield
 * `data.csv.v2`, which the OS reads as a `.v2` file of unknown type.
 */
export function versionedFilename(filename: string, version: number): string {
  const dotIndex = filename.lastIndexOf('.')
  // No extension, or a leading-dot name like `.gitignore`: append.
  if (dotIndex <= 0) return `${filename}.v${version}`
  return `${filename.slice(0, dotIndex)}.v${version}${filename.slice(dotIndex)}`
}

/** Normalize a format string to its canonical case (e.g. 'csv' → 'CSV', 'geojson' → 'GeoJSON') */
export function normalizeFormat(format: string): string {
  return FORMAT_MAP[format.toLowerCase()] ?? format.toUpperCase()
}

/** Detect format from filename extension (e.g. 'data.csv' → 'CSV') */
export function detectFormat(filename: string): string | undefined {
  const ext = getExtension(filename)
  if (!ext) return undefined
  return normalizeFormat(ext)
}

/** Get MIME type from a format string (e.g. 'pdf' → 'application/pdf', 'CSV' → 'text/csv') */
export function getMimeType(format: string): string | undefined {
  return MIME_MAP[format.toLowerCase()]
}

/** Detect MIME type from filename extension (e.g. 'data.csv' → 'text/csv') */
export function detectContentType(filename: string): string {
  const ext = getExtension(filename)
  return (ext && MIME_MAP[ext]) || 'application/octet-stream'
}

const CSV_MIMES = new Set(['text/csv', 'application/csv', 'text/tab-separated-values'])

/** Check if a format/mimetype indicates CSV or TSV */
export function isCsvFormat(format?: string | null, mimetype?: string | null): boolean {
  const f = format?.toLowerCase()
  const m = mimetype?.toLowerCase()
  return f === 'csv' || f === 'tsv' || (!!m && CSV_MIMES.has(m))
}

const JSON_FORMATS = new Set(['json', 'geojson'])

/** Check if a format is JSON-based (JSON or GeoJSON) */
export function isJsonFormat(format: string | null): boolean {
  if (!format) return false
  return JSON_FORMATS.has(format.toLowerCase())
}

/**
 * The formats an interpretation may read as a table: CSV/TSV always, JSON and
 * GeoJSON when the file is a list of records (ADR-063 §決定 10). Whether a
 * given version did make one is that version's schema, not its format. The
 * layer-2 sweep names the same set in SQL, so the two cannot drift apart.
 */
export const TABLE_SOURCE_FORMATS = ['csv', 'tsv', 'json', 'geojson'] as const

const TABLE_SOURCE_SET: ReadonlySet<string> = new Set(TABLE_SOURCE_FORMATS)

/** {@link TABLE_SOURCE_FORMATS}, or a CSV/TSV MIME type. */
export function isTableSourceFormat(format?: string | null, mimetype?: string | null): boolean {
  const f = format?.toLowerCase()
  return (!!f && TABLE_SOURCE_SET.has(f)) || isCsvFormat(null, mimetype)
}

/**
 * Excel workbooks: a document whose sheet may also be read as a table, where
 * its version's schema has columns (ADR-057 decision 9). The layer-2 sweep
 * names them in SQL too.
 */
export const WORKBOOK_FORMATS = ['xlsx', 'xls'] as const

/** Check if a format is an Excel workbook (XLSX or XLS) */
export function isExcelFormat(format?: string | null): boolean {
  const f = format?.toLowerCase()
  return f === 'xlsx' || f === 'xls'
}

/**
 * Whether a resource of this format may have a table to show: a table source,
 * or an Excel workbook, which is one only when its version's schema has columns
 * (ADR-057 decision 9). For the UI, deciding where to look for a schema — not
 * whether one is there.
 */
export function mayHoldTable(format?: string | null, mimetype?: string | null): boolean {
  return isTableSourceFormat(format, mimetype) || isExcelFormat(format)
}

/**
 * Whether a resource is shown as a table: a table source always — it lists its
 * fields, or says it has none — and a workbook where its schema has columns
 * (ADR-057 decision 9).
 */
export function showsAsTable(
  format?: string | null,
  mimetype?: string | null,
  schema?: { columns: readonly unknown[] } | null
): boolean {
  return (
    isTableSourceFormat(format, mimetype) ||
    (mayHoldTable(format, mimetype) && !!schema?.columns.length)
  )
}

/** Text, and a document too: read for its headings ({@link isDocumentFormat}). */
const MARKDOWN_FORMATS = ['md', 'markdown']

const TEXT_FORMATS = new Set([
  'txt',
  'text',
  'json',
  'geojson',
  'xml',
  'html',
  'htm',
  ...MARKDOWN_FORMATS,
])

/** Check if a format is text-based (CSV/TSV or plain text variants) */
export function isTextFormat(format: string | null): boolean {
  if (!format) return false
  const f = format.toLowerCase()
  return isCsvFormat(format) || TEXT_FORMATS.has(f)
}

/**
 * Normalize encoding name to WHATWG charset label.
 * Accepts IANA names from chardet (e.g. "Shift_JIS", "UTF-8") and
 * legacy encoding-japanese names (e.g. "SJIS", "UTF8") for backward
 * compatibility with existing pipeline data.
 * @see https://encoding.spec.whatwg.org/#names-and-labels
 */
const ENCODING_TO_CHARSET: Record<string, string> = {
  // Legacy encoding-japanese names
  UTF8: 'utf-8',
  ASCII: 'utf-8',
  SJIS: 'shift_jis',
  EUCJP: 'euc-jp',
  JIS: 'iso-2022-jp',
  UNICODE: 'utf-8',
  UNKNOWN: 'utf-8',
}

/** Convert encoding name to WHATWG charset label (defaults to utf-8).
 *  Unknown or invalid encoding names are rejected and fall back to utf-8. */
export function toCharset(encoding: string): string {
  const legacy = ENCODING_TO_CHARSET[encoding]
  if (legacy) return legacy
  const lower = encoding.toLowerCase()
  if (lower === 'ascii') return 'utf-8'
  if (!lower) return 'utf-8'
  return isEncodingLabel(lower) ? lower : 'utf-8'
}

/** Whether `label` names an encoding a TextDecoder knows (a WHATWG label). */
export function isEncodingLabel(label: string): boolean {
  try {
    new TextDecoder(label)
    return true
  } catch {
    return false
  }
}

/** Maximum upload file size in MB — shared between client and server */
/**
 * The leading bytes a format's own specification fixes (ADR-047).
 *
 * Only formats whose first bytes are settled by a specification are here: the
 * point is a test that admits no interpretation, unlike Content-Type, which
 * government servers routinely get wrong. A format absent from this table has
 * no verdict — {@link declaredFormatMismatch} answers `false` for it.
 */
/** The first bytes of a ZIP archive, and so of an Office 2007 package. */
export const ZIP_SIGNATURE = 'PK\x03\x04'

/** The first bytes of a compound file (MS-CFB), the container of the Office formats before 2007. */
export const COMPOUND_FILE_SIGNATURE = '\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1'

const FORMAT_SIGNATURES: Record<string, readonly string[]> = {
  PDF: ['%PDF-'],
  ZIP: [ZIP_SIGNATURE],
  XLSX: [ZIP_SIGNATURE],
  DOCX: [ZIP_SIGNATURE],
  PPTX: [ZIP_SIGNATURE],
  // Or the package that followed: a file saved as XLSX is published as `.xls` often enough
  XLS: [COMPOUND_FILE_SIGNATURE, ZIP_SIGNATURE],
  DOC: [COMPOUND_FILE_SIGNATURE, ZIP_SIGNATURE],
  PPT: [COMPOUND_FILE_SIGNATURE, ZIP_SIGNATURE],
  JTD: [COMPOUND_FILE_SIGNATURE],
  JTT: [COMPOUND_FILE_SIGNATURE],
  PNG: ['\x89PNG\r\n'],
  JPEG: ['\xFF\xD8\xFF'],
  GIF: ['GIF87a', 'GIF89a'],
  // A RIFF container, its size in the four bytes between: WAV and AVI are RIFF too.
  // Keyed as `normalizeFormat` spells it, as every key here is
  WebP: ['RIFF????WEBP'],
}

/** Longest signature above — how many bytes a caller has to hold to ask */
export const FORMAT_SIGNATURE_BYTES = 12

function startOf(head: Uint8Array): string {
  return String.fromCharCode(...head.subarray(0, FORMAT_SIGNATURE_BYTES))
}

/** Whether these bytes open with this signature, a `?` in it standing for any byte. */
export function hasSignature(head: Uint8Array, signature: string): boolean {
  return opensWith(startOf(head), signature)
}

function opensWith(start: string, signature: string): boolean {
  if (start.length < signature.length) return false
  for (let i = 0; i < signature.length; i++) {
    if (signature[i] !== '?' && signature[i] !== start[i]) return false
  }
  return true
}

/**
 * Whether these bytes cannot be what the resource says they are.
 *
 * **A false answer is not a promise that they can.** It means either the
 * format's first bytes match, or the format has no signature to check — the
 * test is one-sided on purpose, so that acting on a true answer is safe.
 *
 * What it catches is a publisher's dead link answered with a page instead of a
 * 404: a resource declaring PDF whose bytes open `<!doctype html>` (ADR-047).
 */
export function declaredFormatMismatch(format: string | null, head: Uint8Array): boolean {
  const signatures = FORMAT_SIGNATURES[normalizeFormat(format ?? '')]
  if (!signatures || head.length === 0) return false
  const start = startOf(head)
  return !signatures.some((signature) => opensWith(start, signature))
}

/** The Office 2007 format that followed each before it. */
const OFFICE_SUCCESSORS: Record<string, string> = { xls: 'xlsx', doc: 'docx', ppt: 'pptx' }

/**
 * The format a file's bytes are, where they settle it apart from what it is
 * declared as: a legacy Office format (`xls`) whose bytes are a ZIP package is
 * its successor (`xlsx`). Any other format is given back, lower-cased.
 */
export function contentFormat(format: string, head: Uint8Array): string {
  const declared = format.toLowerCase()
  const successor = OFFICE_SUCCESSORS[declared]
  return successor && startOf(head).startsWith(ZIP_SIGNATURE) ? successor : declared
}

export const MAX_UPLOAD_SIZE_MB = 100

/** Maximum upload file size in bytes */
export const MAX_UPLOAD_SIZE = MAX_UPLOAD_SIZE_MB * 1024 * 1024

/**
 * Largest CSV/TSV an interpretation will read (ADR-046). Shared rather than the
 * worker's own: the sweep that finds versions layer 2 has not loaded has to
 * apply the same bound, or it re-enqueues files nothing will ever interpret.
 * Equal to {@link MAX_UPLOAD_SIZE} today, but an independent cap — measured
 * against interpretation cost, not what ingress admits.
 */
export const MAX_PARQUET_SOURCE_SIZE = 100 * 1024 * 1024

/**
 * Most bytes of text in one chunk of the content index. Shared rather than the
 * worker's own: the index and a passage search cut a document's text into
 * chunks by the one rule (`content-chunks.ts`, ADR-061 §決定 4).
 */
export const MAX_CONTENT_CHUNK_SIZE = 64 * 1024

/**
 * How much of a file a preview shows. Shared so the dashboard can tell an
 * editor about them before a reader finds out on the public page.
 */
export const TEXT_PREVIEW_LIMIT_MB = 1
/** Bytes the text preview returns; longer files are cut off with a notice */
export const TEXT_PREVIEW_LIMIT = TEXT_PREVIEW_LIMIT_MB * 1024 * 1024
/**
 * The worker's own bound on a JSON file it reads whole (`MAX_JSON_OBJECT_SIZE`),
 * so a file whose table was made is one whose map is drawn too. Measured, a
 * 44 MB GeoJSON drew in 4 s at 0.5 GB of browser memory
 */
export const JSON_PREVIEW_LIMIT_MB = 32
/** Largest JSON / GeoJSON the preview (and so the map) will load */
export const JSON_PREVIEW_LIMIT = JSON_PREVIEW_LIMIT_MB * 1024 * 1024
export const OFFICE_PREVIEW_LIMIT_MB = 10
/** Largest file the Office Online Viewer accepts */
export const OFFICE_PREVIEW_LIMIT = OFFICE_PREVIEW_LIMIT_MB * 1024 * 1024

/** Storage key prefix for resource raw files */
export const RESOURCE_PREFIX = 'resources/'

/**
 * Storage key prefix for the objects presigned upload URLs write. Never served:
 * the upload's completion copies them under {@link RESOURCE_PREFIX}. Apart from
 * it so that a scan of what lands there covers an upload once, not twice
 * (ADR-088).
 */
export const UPLOAD_PREFIX = 'uploads/'

/** Storage key prefix for preview files */
export const PREVIEW_PREFIX = 'previews/'

/** Every prefix that holds a package's files, at `{prefix}{packageId}/` */
export const PACKAGE_OBJECT_PREFIXES = [RESOURCE_PREFIX, UPLOAD_PREFIX, PREVIEW_PREFIX] as const

/**
 * Compute storage key for a resource's canonical bytes — the object a fetch or
 * a server-side upload lands in, and the object a version or a completed
 * presigned upload is copied to.
 *
 * One shape for all of them, because nothing reads the key to learn what an
 * object is: every reader follows a pointer, and what an object is only becomes
 * true after it is written — content fetched unchanged never becomes a version
 * at all.
 *
 * @param writeToken - makes the key unique to the write that produces it,
 *   exactly as {@link getPreviewKey} does. Derived from anything stable instead
 *   — a version number, say — a creation that failed and is retried would
 *   reserve, copy and record *the same key*, and the orphan sweep decides what
 *   to delete from a list it read moments earlier, so a retry landing in
 *   between would have its object deleted with the row already pointing at it
 *   (ADR-045 §3).
 */
export function getStorageKey(packageId: string, resourceId: string, writeToken: string): string {
  return `${RESOURCE_PREFIX}${packageId}/${resourceId}.${writeToken}`
}

/** Compute storage key for the object a presigned upload URL writes. */
export function getUploadKey(packageId: string, resourceId: string, writeToken: string): string {
  return `${UPLOAD_PREFIX}${packageId}/${resourceId}.${writeToken}`
}

/**
 * How a created version's content was obtained (ADR-043): an explicit upload, a
 * snapshot observed when fetching an external URL, or a revert issuing the
 * content of an earlier version again (ADR-044 §4).
 *
 * `revert` is named rather than carried over from the version the content came
 * from. Both other values say someone put those bytes there; a revert says the
 * resource went back to bytes it already had, and the history is where that is
 * read.
 */
export type VersionOrigin = 'upload' | 'fetch' | 'revert'

/** The origin of a version a pipeline run creates, from how the content arrives. */
export function versionOrigin(urlType: string | null): VersionOrigin {
  return urlType === 'upload' ? 'upload' : 'fetch'
}

/**
 * Compute storage key for a resource's preview file.
 *
 * @param writeToken - makes the key unique to one pipeline run. Readers follow
 *   `resource_pipeline.preview_key` rather than recomputing the key, so a fresh
 *   token per run means the object a reader resolved can never be rewritten
 *   underneath it — which is what lets DuckLake ingest (ADR-043 layer 2) trust
 *   that the Parquet it reads is the version it was told to record. Required, as
 *   in {@link getStorageKey}: omitting it yields a key a retry would reuse, and
 *   the orphan sweep decides what to delete from a list it read moments earlier
 *   (ADR-045 §3).
 */
export function getPreviewKey(
  packageId: string,
  resourceId: string,
  ext: 'parquet' | 'json' | 'profile.ndjson.zst' | 'text.ndjson.zst',
  writeToken: string
): string {
  return `${PREVIEW_PREFIX}${packageId}/${resourceId}.${writeToken}.${ext}`
}

const OFFICE_FORMATS = new Set(['xlsx', 'xls', 'doc', 'docx', 'ppt', 'pptx'])

/** Check if a format is viewable via Office Online Viewer (Excel/Word/PowerPoint) */
export function isOfficeFormat(format: string | null): boolean {
  if (!format) return false
  return OFFICE_FORMATS.has(format.toLowerCase())
}

const DOCUMENT_FORMATS = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'jtd',
  'jtt',
  'odt',
  'odp',
  'ods',
  'rtf',
  ...MARKDOWN_FORMATS,
])

/** Check if a format is a document Interpret extracts text from */
export function isDocumentFormat(format: string | null): boolean {
  if (!format) return false
  return DOCUMENT_FORMATS.has(format.toLowerCase())
}

/** Check if a format is an Ichitaro document Interpret reads (not its compressed forms) */
export function isIchitaroFormat(format: string | null): boolean {
  if (!format) return false
  const f = format.toLowerCase()
  return f === 'jtd' || f === 'jtt'
}

/** Check if a format is a PDF document */
export function isPdfFormat(format: string | null): boolean {
  if (!format) return false
  return format.toLowerCase() === 'pdf'
}

/** Check if a format is GeoJSON */
export function isGeoJsonFormat(format: string | null): boolean {
  if (!format) return false
  return format.toLowerCase() === 'geojson'
}

/** Check if a format is HTML (an upload is drawn as a page on the resource page) */
export function isHtmlFormat(format: string | null): boolean {
  return ['html', 'htm'].includes(format?.toLowerCase() ?? '')
}

/** Check if a format is Markdown (drawn as a document on the resource page) */
export function isMarkdownFormat(format: string | null): boolean {
  if (!format) return false
  return MARKDOWN_FORMATS.includes(format.toLowerCase())
}

const IMAGE_FORMATS = new Set(['png', 'jpeg', 'jpg', 'gif', 'webp', 'svg', 'bmp', 'tif', 'tiff'])

/** Check if a format is an image */
export function isImageFormat(format: string | null): boolean {
  if (!format) return false
  return IMAGE_FORMATS.has(format.toLowerCase())
}

/**
 * Formats current browsers play in `<audio>` (Ogg only from Safari 17 or so;
 * an older one shows the preview's error). AIFF plays in Safari only, and WMA,
 * AMR and MIDI in none, so they are left to the download.
 */
const AUDIO_FORMATS = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus'])

/** Check if a format is audio the browser plays */
export function isAudioFormat(format: string | null): boolean {
  if (!format) return false
  return AUDIO_FORMATS.has(format.toLowerCase())
}

/**
 * Formats current browsers play in `<video>`. What is inside decides too: an
 * iPhone's HEVC, or a MOV of ProRes, plays in some browsers only; the others
 * show the preview's error, or play the sound without the picture. AVI, WMV, MPEG and FLV play in none, and Theora
 * (`ogv`) has been dropped by most, so they are left to the download.
 */
const VIDEO_FORMATS = new Set(['mp4', 'm4v', 'mov', 'webm'])

/** Check if a format is video the browser plays */
export function isVideoFormat(format: string | null): boolean {
  if (!format) return false
  return VIDEO_FORMATS.has(format.toLowerCase())
}

/** Check if a format is a ZIP archive */
export function isZipFormat(format: string | null): boolean {
  if (!format) return false
  return format.toLowerCase() === 'zip'
}

/** How a format's content goes into the content index, or null where it does not (ADR-021) */
export function contentTypeOf(format: string | null): ContentType | null {
  if (isCsvFormat(format)) return 'tabular'
  if (isZipFormat(format)) return 'manifest'
  // Before text: Markdown is both, and is indexed from its text artifact
  if (isDocumentFormat(format)) return 'document'
  if (isTextFormat(format)) return 'text'
  return null
}

/**
 * Rows per Parquet row group. Far below DuckDB's default: the preview reads the
 * file over HTTP range requests, so a small group is what keeps the first screen
 * of rows to a short read.
 *
 * **A multiple of DuckDB's 2,048-row vector, because it rounds up to one.** Ask
 * for 5,000, as this did, and the file holds 6,144 — a number nothing in the
 * code said and every reader had to discover. It matters to more than tidiness:
 * a group is what a Parquet read decodes to hand out one row, so the OData feed
 * sizes its pages by this figure and cannot serve a table whose group will not
 * fit the read (ADR-055). At 4,096 that ceiling is ~3.9 KB a row, against
 * ~2.6 KB at 6,144.
 *
 * **What the smaller group costs, since two readers pay it.** The file measures
 * 4% larger on 20 columns and 28% on 40, where the groups have more column
 * chunks to compress separately — paid on storage, and on every range read the
 * browser preview makes (ADR-048), the reader this constant was originally sized
 * for and which a smaller group otherwise suits. And a feed page of a wide table
 * now ends at 4,096 rows rather than 6,144, so an extract of one makes about half
 * again as many requests. Weigh both readers before moving it.
 */
export const PARQUET_PREVIEW_ROW_GROUP_ROWS = 4_096
