'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ExternalLink, FolderDown, ListChecks } from 'lucide-react'
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@kukan/ui'
import {
  BULK_DOWNLOAD_RESOURCE_ID,
  isLinkedInPackage,
  isUnderHeading,
  PACKAGE_DOWNLOAD_MAX_BYTES,
  PACKAGE_DOWNLOAD_MAX_MB,
  PACKAGE_DOWNLOAD_MAX_SELECTED,
} from '@kukan/shared'
import { formatBytes } from '@/lib/format-utils'
import { datasetZipPath } from '@/lib/paths'
import { trackFileDownload } from '@/lib/track-download'
import type { Resource } from './resource-explorer'

const isUpload = (r: Resource) => r.urlType === 'upload'

/**
 * What a ZIP can carry, as a file or as a URL. The size is written with the stored
 * file, so an upload without one never finished. One malware was found in is left out.
 */
const isListed = (r: Resource) =>
  r.fileScan !== 'infected' && (isLinkedInPackage(r) || (isUpload(r) && r.size != null))

/** Files and URLs apart: only files have a size to add up, and count as downloaded */
function summarize(listed: readonly Resource[]) {
  const files = listed.filter(isUpload)
  const size = files.reduce((sum, r) => sum + (r.size ?? 0), 0)
  return {
    size,
    tooLarge: size > PACKAGE_DOWNLOAD_MAX_BYTES,
    /** The server refuses the whole ZIP while one of its files is being scanned */
    scanning: listed.some((r) => r.fileScan === 'pending'),
    fileCount: files.length,
    externalCount: listed.length - files.length,
  }
}

/** Why the server would refuse the ZIP, in the reader's words, or null */
function refusalOf(
  t: ReturnType<typeof useTranslations<'resource'>>,
  { tooLarge, scanning }: ReturnType<typeof summarize>,
  tooMany = false
): string | null {
  if (tooLarge) return t('zipTooLarge', { max: PACKAGE_DOWNLOAD_MAX_MB })
  if (tooMany) return t('zipTooMany', { max: PACKAGE_DOWNLOAD_MAX_SELECTED })
  return scanning ? t('zipScanning') : null
}

/** What is being chosen from: what is under a heading, or the whole list without one */
interface Choosing {
  heading?: string
  ids: ReadonlySet<string>
}

const inScope = (r: Resource, heading: string | undefined) =>
  heading === undefined || isUnderHeading(r.section, heading)

/** What the list and the controls around it share: which resources are being chosen. */
export function useZipSelection(resources: readonly Resource[]) {
  /** Null while not choosing: the list then shows no boxes */
  const [choosing, setChoosing] = useState<Choosing | null>(null)
  return {
    resources,
    choosing,
    start: (heading?: string) => setChoosing({ heading, ids: new Set() }),
    stop: () => setChoosing(null),
    choose: (ids: Iterable<string>) =>
      setChoosing((prev) => prev && { ...prev, ids: new Set(ids) }),
    toggle: (id: string, on: boolean) =>
      setChoosing((prev) => {
        if (!prev) return prev
        const ids = new Set(prev.ids)
        if (on) ids.add(id)
        else ids.delete(id)
        return { ...prev, ids }
      }),
  }
}

export type ZipSelection = ReturnType<typeof useZipSelection>

/** One event per ZIP, whatever number of files it holds (ADR-080 decision 7) */
function trackZip(datasetName: string, href: string, fileCount: number) {
  trackFileDownload({
    file_name: `${datasetName}.zip`,
    link_url: href,
    dataset_name: datasetName,
    resource_id: BULK_DOWNLOAD_RESOURCE_ID,
    format: 'zip',
    file_count: fileCount,
  })
}

/**
 * Beside the list's title or a section's heading: what is under it as one ZIP
 * (nested sections included), or a start on choosing among them.
 */
export function ZipMenu({
  packageName,
  section,
  selection: { resources, start },
}: {
  packageName: string
  /** `heading` is the whole path, as the API takes it; `label` is what the page shows */
  section?: { heading: string; label: string }
  selection: ZipSelection
}) {
  const t = useTranslations('resource')
  const heading = section?.heading
  const listed = resources.filter((r) => inScope(r, heading) && isListed(r))
  // One is enough, file or URL: the ZIP adds a datapackage.json, which names them all
  if (listed.length === 0) return null

  const summary = summarize(listed)
  const { size, fileCount, externalCount } = summary
  const refusal = refusalOf(t, summary)
  const href = datasetZipPath(packageName, { section: heading })
  const name = section ? t('zipMenuSection', { section: section.label }) : t('zipMenu')
  const label = (
    <>
      <FolderDown />
      {t('zipAll', { count: listed.length })}
      {size > 0 && <span className="text-xs text-muted-foreground">({formatBytes(size)})</span>}
    </>
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={name}
        title={name}
        className="shrink-0 rounded p-0.5 text-primary hover:bg-accent data-[state=open]:bg-accent"
      >
        <FolderDown className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-80">
        {refusal ? (
          <DropdownMenuItem disabled>{label}</DropdownMenuItem>
        ) : (
          <DropdownMenuItem asChild>
            <a href={href} onClick={() => trackZip(packageName, href, fileCount)}>
              {label}
            </a>
          </DropdownMenuItem>
        )}
        {listed.length > 1 && (
          <DropdownMenuItem onSelect={() => start(heading)}>
            <ListChecks />
            {t('zipSelect')}
          </DropdownMenuItem>
        )}
        {(refusal || externalCount > 0) && (
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            {refusal && <p>{refusal}</p>}
            {externalCount > 0 && <p>{t('zipExternal', { count: externalCount })}</p>}
          </DropdownMenuLabel>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Below the list while choosing: downloads what is chosen in it. Sticks to the
 * window's bottom edge, so that a long list keeps the button in sight.
 */
export function ZipSelectionBar({
  packageName,
  selection: { resources, choosing, choose, stop },
}: {
  packageName: string
  selection: ZipSelection
}) {
  const t = useTranslations('resource')
  if (!choosing) return null

  const { heading, ids } = choosing
  const listed = resources.filter((r) => inScope(r, heading) && isListed(r))
  const picked = listed.filter((r) => ids.has(r.id))
  const all = picked.length === listed.length
  const summary = summarize(picked)
  const { size, fileCount, externalCount } = summary
  const refusal = refusalOf(t, summary, !all && picked.length > PACKAGE_DOWNLOAD_MAX_SELECTED)
  const href = datasetZipPath(
    packageName,
    all ? { section: heading } : { resourceIds: picked.map((r) => r.id) }
  )
  const label = (
    <>
      <FolderDown className="h-4 w-4" />
      {t('zipSelected', { count: picked.length })}
      {size > 0 && <span className="text-xs">({formatBytes(size)})</span>}
    </>
  )

  return (
    <div className="sticky bottom-0 z-10 mt-2 flex flex-col gap-2 border-t bg-background py-3 shadow-[0_-6px_8px_-6px_rgb(0_0_0/0.2)]">
      {refusal || picked.length === 0 ? (
        <Button disabled>{label}</Button>
      ) : (
        <Button asChild>
          <a href={href} onClick={() => trackZip(packageName, href, fileCount)}>
            {label}
          </a>
        </Button>
      )}
      <div className="flex items-center justify-between gap-2 text-sm">
        <label className="flex items-center gap-2 pl-0.5">
          <Checkbox
            checked={all || (picked.length > 0 && 'indeterminate')}
            onCheckedChange={(on) => choose(on === true ? listed.map((r) => r.id) : [])}
          />
          {t('zipSelectAll')}
        </label>
        <Button variant="link" size="sm" className="h-auto p-0" onClick={stop}>
          {t('zipSelectEnd')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground empty:hidden" role="status">
        {refusal ?? (externalCount > 0 && t('zipExternal', { count: externalCount }))}
      </p>
    </div>
  )
}

/** Before a resource's card while choosing; an upload that never finished keeps the space, without a box. */
export function ZipCheckbox({
  resource,
  selection: { choosing, toggle },
}: {
  resource: Resource
  selection: ZipSelection
}) {
  const t = useTranslations('resource')
  if (!choosing || !inScope(resource, choosing.heading)) return null
  if (!isListed(resource)) return <span className="size-4 shrink-0" />
  return (
    <Checkbox
      aria-label={t(isLinkedInPackage(resource) ? 'zipSelectOneExternal' : 'zipSelectOne', {
        name: resource.name || t('unnamed'),
      })}
      checked={choosing.ids.has(resource.id)}
      onCheckedChange={(on) => toggle(resource.id, on === true)}
    />
  )
}

/** In a resource's card while choosing: marks what the ZIP will have as a URL, not a file. */
export function ZipExternalMark({
  resource,
  selection: { choosing },
}: {
  resource: Resource
  selection: ZipSelection
}) {
  const t = useTranslations('resource')
  if (!choosing || !inScope(resource, choosing.heading) || !isLinkedInPackage(resource)) return null
  const label = t('zipExternalMark')
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex shrink-0 items-center text-muted-foreground"
    >
      <ExternalLink className="size-3.5" aria-hidden />
    </span>
  )
}
