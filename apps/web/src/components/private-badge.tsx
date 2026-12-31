import { Lock } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Badge, cn } from '@kukan/ui'

/** Tinted, as the plain badge is what the tags and formats beside it wear. */
export function PrivateBadge({ className }: { className?: string }) {
  const t = useTranslations('common')
  return (
    <Badge
      variant="outline"
      className={cn(
        'gap-1 border-warning/40 bg-warning/15 text-warning-tint-foreground',
        className
      )}
    >
      <Lock className="h-3 w-3" aria-hidden />
      {t('private')}
    </Badge>
  )
}
