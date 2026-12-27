'use client'

import { useTranslations } from 'next-intl'
import { useFetch } from '@/hooks/use-fetch'
import { SearchExamplesCard } from './search-examples-card'
import { SiteMetadataCard } from './site-metadata-card'
import { VocabularyCard } from './vocabulary-card'

/**
 * The cards that edit a site setting. One answer holds every setting, so it is
 * read once here and each card starts from its own key. Without an answer there
 * is nothing to edit, and no card.
 */
export function SiteSettingCards() {
  const tc = useTranslations('common')
  const { data: settings, loading } = useFetch<Record<string, unknown>>('/api/v1/admin/settings')

  if (loading) {
    // A screen tall, so what follows is not in view to be pushed out of it
    return <p className="min-h-svh py-8 text-center text-muted-foreground">{tc('loading')}</p>
  }
  if (!settings) return null

  return (
    <>
      {/* Site-wide values brands read by key (ADR-064) */}
      <SiteMetadataCard settings={settings} />

      {/* Which country's codes table columns are read against (ADR-073) */}
      <VocabularyCard settings={settings} />

      {/* Example Query Chips */}
      <SearchExamplesCard settings={settings} />
    </>
  )
}
