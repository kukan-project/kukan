'use client'

import { useTranslations } from 'next-intl'
import { carriesFileMetadata, isRunActive, type FileMetadataCheck } from '@kukan/shared'
import { Alert, AlertDescription } from '@kukan/ui'
import { useFetch } from '@/hooks/use-fetch'
import { editorStateQuery, resourceEditPath } from '@/lib/paths'
import { useDatasetEditor } from './dataset-editor-context'
import { DashboardLink } from '@/components/dashboard-link'

/**
 * Beside the button that saves or publishes a dataset: which of its files hold
 * names or places to look at, and which could not be read (ADR-081 decision 5).
 * On a published one too, whose replaced files are public before anyone looks.
 * It says so and stops nothing.
 */
export function FileMetadataChecks({ packageId }: { packageId: string }) {
  const t = useTranslations('fileMetadata')
  const editor = useDatasetEditor()
  const pkg = editor?.pkg
  const files = pkg?.resources.filter((r) => carriesFileMetadata(r.format ?? null)) ?? []
  // Asked once every run has settled: until then the answer is of the file
  // before, and "nothing was found" must not be read as said of the new one
  const busy = editor?.uploading || files.some((r) => isRunActive(r.pipelineStatus))
  const { data, error, loading } = useFetch<{ items: FileMetadataCheck[] }>(
    files.length > 0 && !busy
      ? `/api/v1/packages/${encodeURIComponent(packageId)}/file-metadata`
      : null,
    files.map((r) => `${r.id}:${r.latestVersion}:${r.format}`).join()
  )
  if (files.length === 0) return null
  if (busy || error) {
    return (
      <p className="text-sm text-muted-foreground">{t(busy ? 'checksWaiting' : 'checksFailed')}</p>
    )
  }
  if (loading || !data) {
    return <p className="text-sm text-muted-foreground">{t('checksLoading')}</p>
  }
  if (data.items.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('noChecks')}</p>
  }

  const { items } = data
  // One with something to check is listed for that, though a part went unread
  const toCheck = items.filter((i) => i.kinds.length > 0)
  const rest = items.filter((i) => i.kinds.length === 0)
  const sections = [
    { title: 'toCheck', items: toCheck },
    { title: 'couldNotRead', items: rest.filter((i) => i.status !== 'unread') },
    { title: 'notRead', items: rest.filter((i) => i.status === 'unread') },
  ] as const

  return (
    <Alert variant={toCheck.length > 0 ? 'warning' : 'default'} role="status">
      <AlertDescription className="flex flex-col gap-3">
        {sections.map(
          ({ title, items }) =>
            items.length > 0 && (
              <div key={title} className="flex flex-col gap-1">
                <p className="font-medium">{t(title, { count: items.length })}</p>
                <ul className="max-h-40 list-inside list-disc overflow-y-auto">
                  {items.map((item) => (
                    <CheckedResource
                      key={item.resourceId}
                      item={item}
                      name={files.find((r) => r.id === item.resourceId)?.name}
                      href={`${resourceEditPath(packageId, item.resourceId)}${editorStateQuery(pkg?.state)}`}
                    />
                  ))}
                </ul>
              </div>
            )
        )}
      </AlertDescription>
    </Alert>
  )
}

function CheckedResource({
  item,
  name,
  href,
}: {
  item: FileMetadataCheck
  name?: string | null
  href: string
}) {
  const t = useTranslations('fileMetadata')
  const td = useTranslations('dataset')
  const editor = useDatasetEditor()
  return (
    <li className="wrap-anywhere">
      <DashboardLink
        href={href}
        className="underline underline-offset-2"
        // The metadata is on that tab, whichever was open last
        onClick={() => editor?.setResourceTab?.('basic')}
      >
        {name || td('untitled')}
      </DashboardLink>
      {item.kinds.length > 0 && (
        <span className="text-muted-foreground">
          {t('kindList', {
            kinds: item.kinds.map((k) => t(`kinds.${k}`)).join(t('kindSeparator')),
          })}
          {item.status === 'partial' && t('partly')}
        </span>
      )}
    </li>
  )
}
