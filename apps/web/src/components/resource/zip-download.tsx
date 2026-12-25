'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { FolderDown, ListChecks } from 'lucide-react'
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
  isUnderHeading,
  PACKAGE_DOWNLOAD_MAX_BYTES,
  PACKAGE_DOWNLOAD_MAX_MB,
  PACKAGE_DOWNLOAD_MAX_SELECTED,
} from '@kukan/shared'
import { formatBytes } from '@/lib/format-utils'
import { datasetZipPath } from '@/lib/paths'
import type { Resource } from './resource-explorer'

const isUpload = (r: Resource) => r.urlType === 'upload'

/**
 * Only an uploaded file goes in a ZIP: the rest are on other sites (ADR-080). The size
 * is written with the stored file, so a row without one never got its upload.
 */
const isPackable = (r: Resource) => isUpload(r) && r.size != null

const totalSize = (files: readonly Resource[]) => files.reduce((sum, r) => sum + (r.size ?? 0), 0)

/** What is being chosen from: the files under a heading, or the whole list without one */
interface Choosing {
  heading?: string
  ids: ReadonlySet<string>
}

const inScope = (r: Resource, heading: string | undefined) =>
  heading === undefined || isUnderHeading(r.section, heading)

/** What the list and the controls around it share: which files are being chosen. */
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
function trackZip(datasetName: string, href: string, count: number) {
  if (typeof window.gtag !== 'function') return
  window.gtag('event', 'file_download', {
    file_name: `${datasetName}.zip`,
    link_url: href,
    dataset_name: datasetName,
    resource_id: BULK_DOWNLOAD_RESOURCE_ID,
    format: 'zip',
    file_count: count,
  })
}

/**
 * Beside the list's title or a section's heading: the files under it as one ZIP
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
  const under = resources.filter((r) => inScope(r, heading))
  const files = under.filter(isPackable)
  // One file has its own button, and none has nothing to pack
  if (files.length < 2) return null

  const externalCount = under.filter((r) => !isUpload(r)).length
  const size = totalSize(files)
  const tooLarge = size > PACKAGE_DOWNLOAD_MAX_BYTES
  const href = datasetZipPath(packageName, { section: heading })
  const name = section ? t('zipMenuSection', { section: section.label }) : t('zipMenu')
  const label = (
    <>
      <FolderDown />
      {t('zipAll', { count: files.length })}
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
        {tooLarge ? (
          <DropdownMenuItem disabled>{label}</DropdownMenuItem>
        ) : (
          <DropdownMenuItem asChild>
            <a href={href} onClick={() => trackZip(packageName, href, files.length)}>
              {label}
            </a>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => start(heading)}>
          <ListChecks />
          {t('zipSelect')}
        </DropdownMenuItem>
        {(tooLarge || externalCount > 0) && (
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            {tooLarge && <p>{t('zipTooLarge', { max: PACKAGE_DOWNLOAD_MAX_MB })}</p>}
            {externalCount > 0 && <p>{t('zipExternal', { count: externalCount })}</p>}
          </DropdownMenuLabel>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Below the list while choosing: downloads the files chosen in it. Sticks to the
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
  const files = resources.filter((r) => isPackable(r) && inScope(r, heading))
  const picked = files.filter((f) => ids.has(f.id))
  const all = picked.length === files.length
  const size = totalSize(picked)
  const refusal =
    size > PACKAGE_DOWNLOAD_MAX_BYTES
      ? t('zipTooLarge', { max: PACKAGE_DOWNLOAD_MAX_MB })
      : !all && picked.length > PACKAGE_DOWNLOAD_MAX_SELECTED
        ? t('zipTooMany', { max: PACKAGE_DOWNLOAD_MAX_SELECTED })
        : null
  const href = datasetZipPath(
    packageName,
    all ? { section: heading } : { resourceIds: picked.map((f) => f.id) }
  )
  const label = (
    <>
      <FolderDown className="h-4 w-4" />
      {t('zipSelected', { count: picked.length })}
      {size > 0 && <span className="text-xs opacity-75">({formatBytes(size)})</span>}
    </>
  )

  return (
    <div className="sticky bottom-0 z-10 mt-2 flex flex-col gap-2 border-t bg-background py-3 shadow-[0_-6px_8px_-6px_rgb(0_0_0/0.2)]">
      {refusal || picked.length === 0 ? (
        <Button disabled>{label}</Button>
      ) : (
        <Button asChild>
          <a href={href} onClick={() => trackZip(packageName, href, picked.length)}>
            {label}
          </a>
        </Button>
      )}
      <div className="flex items-center justify-between gap-2 text-sm">
        <label className="flex items-center gap-2 pl-0.5">
          <Checkbox
            checked={all || (picked.length > 0 && 'indeterminate')}
            onCheckedChange={(on) => choose(on === true ? files.map((f) => f.id) : [])}
          />
          {t('zipSelectAll')}
        </label>
        <Button variant="link" size="sm" className="h-auto p-0" onClick={stop}>
          {t('zipSelectEnd')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground empty:hidden" role="status">
        {refusal}
      </p>
    </div>
  )
}

/** Before a resource's card while choosing; a file on another site keeps the space, without a box. */
export function ZipCheckbox({
  resource,
  selection: { choosing, toggle },
}: {
  resource: Resource
  selection: ZipSelection
}) {
  const t = useTranslations('resource')
  if (!choosing || !inScope(resource, choosing.heading)) return null
  if (!isPackable(resource)) return <span className="size-4 shrink-0" />
  return (
    <Checkbox
      aria-label={t('zipSelectOne', { name: resource.name || t('unnamed') })}
      checked={choosing.ids.has(resource.id)}
      onCheckedChange={(on) => toggle(resource.id, on === true)}
    />
  )
}
