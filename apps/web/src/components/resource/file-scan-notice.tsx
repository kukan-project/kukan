import { useTranslations } from 'next-intl'
import { ScanSearch, ShieldAlert } from 'lucide-react'
import { Badge, Card, CardContent } from '@kukan/ui'
import type { FileScanBlock } from '@kukan/shared'

/** Where a file's download would be, while its malware scan holds it back (ADR-088) */
export function FileScanBadge({ block }: { block: FileScanBlock }) {
  const t = useTranslations('resource.fileScan')
  const Icon = block === 'infected' ? ShieldAlert : ScanSearch
  return (
    <Badge variant={block === 'infected' ? 'destructive' : 'secondary'} title={t(block)}>
      <Icon className="mr-1 h-3 w-3" aria-hidden="true" />
      {t(`${block}Badge`)}
    </Badge>
  )
}

/** Where the file itself would be drawn */
export function FileScanCard({ block }: { block: FileScanBlock }) {
  const t = useTranslations('resource.fileScan')
  return (
    <Card role="status">
      <CardContent className="py-8 text-center text-sm text-muted-foreground">
        {t(block)}
      </CardContent>
    </Card>
  )
}
