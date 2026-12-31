/**
 * A dataset's files as one ZIP (ADR-080), streamed from storage a file at a time:
 * neither memory nor disk holds more than what is on its way to the client.
 */
import type { Readable } from 'node:stream'
import { and, eq } from 'drizzle-orm'
import { ZipFile } from 'yazl'
import { resource, resourcePipeline, type Database } from '@kukan/db'
import {
  FileScanPendingError,
  isUnderHeading,
  NotFoundError,
  PACKAGE_DOWNLOAD_MAX_BYTES,
  ValidationError,
  isCsvFormat,
  isLinkedInPackage,
  isTextFormat,
  type Logger,
} from '@kukan/shared'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { PACKAGE_DOWNLOAD_HEAD_CONCURRENCY } from '../../config'
import { mapWithConcurrency } from '../concurrency/map-with-concurrency'
import { scanBlocksOfFiles } from '../malware-scan-service'
import type { PackageService } from '../package-service'
import { queryTargetFields, toQueryTarget } from '../pipeline/pipeline-service'
import { publicResourceColumns } from '../resource-service'
import { dataPackage, type PackagedResource } from './data-package'
import { tableDescriptor } from './table-schema'
import { DATAPACKAGE_FILENAME, safeSegment, zipPaths } from './zip-paths'

/** Which of the dataset's resources to pack: those either list names, or all when both are absent. */
export interface DownloadSelection {
  /** Labels as the page heads them: one covers the sections nested under it. */
  sections?: string[]
  resourceIds?: string[]
}

interface ZipEntry {
  path: string
  storageKey: string
  size: number
  /** Text only: most other formats are compressed already */
  compress: boolean
  modified: Date
}

export interface PackageDownload {
  filename: string
  descriptor: Record<string, unknown>
  entries: ZipEntry[]
}

function isSelected(
  row: { id: string; section: string | null },
  { sections, resourceIds }: DownloadSelection
): boolean {
  if (!sections && !resourceIds) return true
  return (
    !!resourceIds?.includes(row.id) ||
    !!sections?.some((heading) => isUnderHeading(row.section, heading))
  )
}

/**
 * What a download of `pkg` holds, settled before a byte is sent — everything
 * that can be refused is refused here. `pkg` has passed the caller's access check.
 *
 * Sizes are asked of storage, not read from the rows: yazl checks each file
 * against its own, and a wrong one would break the download every time.
 */
export async function planPackageDownload(
  db: Database,
  storage: Pick<StorageAdapter, 'head'>,
  logger: Pick<Logger, 'warn'>,
  pkg: Awaited<ReturnType<PackageService['getDetailByNameOrId']>>,
  selection: DownloadSelection,
  origin: string
): Promise<PackageDownload> {
  // Read here rather than taken from `pkg`: the pointer must be the one the
  // name, hash and columns beside it describe
  const rows = await db
    .select({
      ...publicResourceColumns,
      storageKey: resource.storageKey,
      target: queryTargetFields(db),
    })
    .from(resource)
    .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
    .where(and(eq(resource.packageId, pkg.id), eq(resource.state, 'active')))
    .orderBy(resource.position)
  const picked = rows.filter((row) => isSelected(row, selection))

  const missing = selection.resourceIds?.find((id) => !picked.some((row) => row.id === id))
  if (missing) throw new NotFoundError('Resource', missing)

  // Refused whole while one is being scanned, so that no file goes missing
  // unsaid; one with malware in it is left out, a link to it too (ADR-088)
  const blocks = await scanBlocksOfFiles(
    db,
    picked.flatMap(({ id, storageKey, hash }) =>
      storageKey ? [{ resourceId: id, storageKey, hash }] : []
    )
  )
  const blockOf = (row: (typeof picked)[number]) => row.storageKey && blocks.get(row.storageKey)
  if (picked.some((row) => blockOf(row) === 'pending')) {
    throw new FileScanPendingError()
  }
  const selected = picked.filter((row) => blockOf(row) !== 'infected')

  const found = await mapWithConcurrency(
    selected,
    PACKAGE_DOWNLOAD_HEAD_CONCURRENCY,
    async (row) => {
      // No content yet: an upload that never completed
      if (row.urlType !== 'upload' || !row.storageKey) return null
      const head = await storage.head(row.storageKey)
      if (!head) logger.warn({ resourceId: row.id }, 'Stored file missing; left out of the ZIP')
      return head && { row, storageKey: row.storageKey, size: head.size }
    }
  )
  const files = found.filter((f) => f !== null)
  const total = files.reduce((sum, f) => sum + f.size, 0)
  if (total > PACKAGE_DOWNLOAD_MAX_BYTES) {
    throw new ValidationError(
      `The files total ${total} bytes, over the ${PACKAGE_DOWNLOAD_MAX_BYTES} one download may hold; select fewer`
    )
  }

  const paths = zipPaths(
    files.map(({ row }) => ({ id: row.id, filename: row.url, section: row.section }))
  )
  const entries = files.map(({ row, storageKey, size }, i) => ({
    path: paths[i]!,
    storageKey,
    size,
    compress: isTextFormat(row.format),
    modified: row.lastModified ?? row.updated,
  }))
  const packed = new Map(files.map(({ row }, i) => [row.id, entries[i]!]))
  const resources = selected.flatMap((row): PackagedResource[] => {
    const entry = packed.get(row.id)
    if (entry) {
      // Asked first: the target's schema is validated as it is taken
      const table = isCsvFormat(row.format)
        ? tableDescriptor(row.format, toQueryTarget(row.target))
        : null
      return [{ resource: row, path: entry.path, bytes: entry.size, table }]
    }
    // Kept elsewhere: named by its URL, which the standard allows beside packed files
    return isLinkedInPackage(row) ? [{ resource: row, path: row.url! }] : []
  })
  // URLs alone still make a package; the standard asks for one resource at least
  if (resources.length === 0) throw new NotFoundError('Downloadable resource in package', pkg.name)
  return {
    filename: `${safeSegment(pkg.title ?? '') || pkg.name}.zip`,
    descriptor: dataPackage(pkg, resources, { origin, now: new Date() }),
    entries,
  }
}

/**
 * The ZIP itself. A read that fails destroys the stream; so does the caller, to
 * stop early.
 */
export function openPackageZip(
  storage: Pick<StorageAdapter, 'download'>,
  { descriptor, entries }: Pick<PackageDownload, 'descriptor' | 'entries'>
): Readable {
  const zip = new ZipFile()
  const stream = zip.outputStream as Readable
  let reading: Readable | undefined
  const fail = (err: unknown) => {
    stream.destroy(err instanceof Error ? err : new Error(String(err)))
  }
  zip.on('error', fail)
  // yazl pipes the file in and leaves it open when the output goes
  stream.once('close', () => reading?.destroy())

  zip.addBuffer(Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`), DATAPACKAGE_FILENAME, {
    compress: false,
  })
  for (const { path, storageKey, size, compress, modified } of entries) {
    // Level 1: a CSV comes out within a fifth of level 6's size, for a third of its CPU
    const options = { compressionLevel: compress ? 1 : 0, size, mtime: modified }
    zip.addReadStreamLazy(path, options, (cb) => {
      if (stream.destroyed) return
      storage.download(storageKey).then((source) => {
        reading = source
        // `pipe` does not pass a source's failure on
        source.once('error', fail)
        if (stream.destroyed) source.destroy()
        else cb(null, source)
      }, fail)
    })
  }
  zip.end()
  return stream
}
