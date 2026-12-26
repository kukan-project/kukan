'use client'

import { useLocale, useTranslations } from 'next-intl'
import { StackedDateTime } from '@/components/date-time'

const DAY_MS = 24 * 60 * 60 * 1000

/** When something in the trash is purged (ADR-082); '-' until the worker has dated it */
export function PurgeDate({
  deletedAt,
  retentionDays,
}: {
  deletedAt?: string | null
  /** The site's, read once by the list; a site that never purges shows no date */
  retentionDays: number
}) {
  const t = useTranslations('common')
  if (!deletedAt) return <>-</>

  const due = new Date(deletedAt).getTime() + retentionDays * DAY_MS
  // The worker's next pass, within the hour
  if (due <= Date.now()) return <>{t('purgeSoon')}</>
  return <StackedDateTime value={new Date(due).toISOString()} />
}

/** A delete's confirmation, with when the trash is purged where the site does that */
export function useWithTrashNotice(retentionDays: number | null): (text: string) => string {
  const t = useTranslations('common')
  const locale = useLocale()
  if (!retentionDays) return (text) => text
  const notice = t('trashNotice', { days: retentionDays })
  return (text) => `${text}${locale === 'ja' ? '' : ' '}${notice}`
}
