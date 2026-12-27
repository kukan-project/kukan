import { Suspense } from 'react'
import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { getLocale, getTranslations } from 'next-intl/server'
import { getSiteSettings, serverFetch } from '@/lib/server-api'
import { queryRobots } from '@/lib/page-metadata'
import { meaningConcepts } from '@kukan/shared'
import { toArray } from '@/lib/query'
import { DatasetList, type DatasetData } from '@/components/search/dataset-list'

interface Props {
  searchParams: Promise<{
    q?: string
    offset?: string
    limit?: string
    organization?: string | string[]
    groups?: string | string[]
    tags?: string | string[]
    res_format?: string | string[]
    license_id?: string | string[]
    area?: string | string[]
    area_place?: string | string[]
    meaning?: string | string[]
    sort_by?: string
    sort_order?: string
  }>
}

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const [t, sp] = await Promise.all([getTranslations('dataset'), searchParams])
  return { title: t('title'), ...queryRobots(sp) }
}

export default async function DatasetsPage({ searchParams }: Props) {
  const params = await searchParams
  const q = params.q || ''

  // An older link chose a meaning with its kind (`admin-area:code`), which the
  // API refuses: take it to its concept once, so every reader of the URL sees one
  const meanings = toArray(params.meaning)
  if (meanings.some((m) => m.includes(':'))) {
    const url = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (key !== 'meaning') for (const v of toArray(value)) url.append(key, v)
    }
    for (const m of meaningConcepts(meanings)) url.append('meaning', m)
    redirect(`/dataset?${url}`)
  }

  // SSR: fetch initial data only when no query (listing page, SEO-relevant)
  // With query: DatasetList fetches client-side (avoids OpenSearch blocking SSR)
  let initialData: DatasetData | null = null
  // With a query too: besides the example queries, the settings decide the
  // semantic switch and the placeholder. Read in the browser, they would change
  // the page after it is on screen
  const settingsPromise = getSiteSettings()

  if (!q) {
    try {
      const query = new URLSearchParams()
      query.set('offset', String(Number(params.offset) || 0))
      query.set('limit', String(Number(params.limit) || 20))
      const filterKeys = [
        'organization',
        'groups',
        'tags',
        'res_format',
        'license_id',
        'area',
        'area_place',
        'meaning',
      ] as const
      for (const key of filterKeys) {
        for (const v of toArray(params[key])) query.append(key, v)
      }
      query.set('include_facets', 'true')
      query.set('lang', await getLocale())
      if (params.sort_by) query.set('sort_by', params.sort_by)
      if (params.sort_order) query.set('sort_order', params.sort_order)

      const res = await serverFetch(`/api/v1/packages?${query}`)
      if (res.ok) initialData = await res.json()
    } catch {
      // API unavailable
    }
  }
  const settings = await settingsPromise

  return (
    <div className="mx-auto max-w-[var(--kukan-container-max-width)] px-4 py-8">
      <Suspense>
        <DatasetList
          initialData={initialData}
          semanticSearchEnabled={settings?.semanticSearchEnabled !== false}
          exampleQueries={settings?.searchExampleQueries ?? []}
        />
      </Suspense>
    </div>
  )
}
