import { useTranslations } from 'next-intl'
import { Button } from '@kukan/ui'
import type { VersionView } from '@kukan/shared'
import { FileScanBadge } from './file-scan-notice'

/** A version's download, or why it is not served now (ADR-088) */
export function VersionDownload({
  resourceId,
  version: { version, fileScan },
}: {
  resourceId: string
  version: Pick<VersionView, 'version' | 'fileScan'>
}) {
  const t = useTranslations('resource.versions')
  if (fileScan) return <FileScanBadge block={fileScan} />
  return (
    <Button variant="ghost" size="sm" asChild>
      <a href={`/api/v1/resources/${resourceId}/versions/${version}/download`}>{t('download')}</a>
    </Button>
  )
}
