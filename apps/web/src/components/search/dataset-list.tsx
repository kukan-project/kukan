'use client'

import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  EMPTY_FACETS,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_RESULT_WINDOW,
  type PaginatedResult,
  type FacetCounts,
  type SemanticState,
} from '@kukan/shared'
import { Button, Separator } from '@kukan/ui'
import { clientFetch } from '@/lib/client-api'
import { DatasetCard, type DatasetCardItem } from '@/components/dataset/dataset-card'
import { DatasetFilters } from './dataset-filters'
import { DatasetSort } from './dataset-sort'
import { ExampleQueries } from './example-queries'
import { SemanticToggle } from './semantic-toggle'
import { useSiteSettings } from '@/hooks/use-site-settings'
import { PaginationNav } from '@/components/pagination-nav'
import { SearchForm } from './search-form'
import { foldMatched } from '@/lib/matched-resources'

export type DatasetData = PaginatedResult<DatasetCardItem> & {
  facets?: FacetCounts
  semantic?: SemanticState
  /** The area filters as the API read them: `13` comes back as `130001` (experimental) */
  vocabularyFilters?: { area: string[]; area_place: string[] }
}

const emptyFacets = EMPTY_FACETS

const orUndefined = (values: string[]) => (values.length > 0 ? values : undefined)

interface Props {
  /** SSR-fetched initial data (only when no query and initial page load) */
  initialData: DatasetData | null
}

export function DatasetList({ initialData }: Props) {
  const t = useTranslations()
  const locale = useLocale()
  const { semanticSearchEnabled, searchExampleQueries } = useSiteSettings()
  const searchParams = useSearchParams()
  const paramsKey = searchParams.toString()

  // A query from the URL can run past what the search box allows; the API refuses it
  const q = (searchParams.get('q') || '').slice(0, SEARCH_QUERY_MAX_CHARS)
  const offset = Number(searchParams.get('offset')) || 0
  const limit = Number(searchParams.get('limit')) || 20
  const currentOrgs = searchParams.getAll('organization')
  const currentGroups = searchParams.getAll('groups')
  const currentTags = searchParams.getAll('tags')
  const currentFormats = searchParams.getAll('res_format')
  const currentLicenses = searchParams.getAll('license_id')
  const currentAreas = searchParams.getAll('area')
  const currentAreaPlaces = searchParams.getAll('area_place')
  const currentMeanings = searchParams.getAll('meaning')
  const sortBy = searchParams.get('sort_by') ?? undefined
  const sortOrder = searchParams.get('sort_order') ?? undefined

  const hasQuery = q.length > 0

  // Track whether this is the very first render with SSR data
  const ssrUsed = useRef(false)
  const isInitialSsr = !ssrUsed.current && !hasQuery && paramsKey === '' && initialData !== null
  if (isInitialSsr) ssrUsed.current = true

  const [data, setData] = useState<DatasetData | null>(isInitialSsr ? initialData : null)
  // The search the data answers: kept until the next lands, so what it read
  // the filters as is only for links while the URL still asks the same
  const [dataFor, setDataFor] = useState<string | null>(isInitialSsr ? paramsKey : null)
  const [loading, setLoading] = useState(!isInitialSsr)
  // Distinguish a backend failure (e.g. search 503) from a genuine empty result set.
  const [error, setError] = useState(false)
  // Bumped by the retry button to re-run the fetch effect.
  const [reloadKey, setReloadKey] = useState(0)

  // Single source of truth for params carried across search navigation
  // (search form, pagination, facet links) — add new carried params here only
  const filterParams: Record<string, string | string[] | undefined> = {
    organization: currentOrgs.length ? currentOrgs : undefined,
    groups: currentGroups.length ? currentGroups : undefined,
    tags: currentTags.length ? currentTags : undefined,
    res_format: currentFormats.length ? currentFormats : undefined,
    license_id: currentLicenses.length ? currentLicenses : undefined,
    area: currentAreas.length ? currentAreas : undefined,
    area_place: currentAreaPlaces.length ? currentAreaPlaces : undefined,
    meaning: currentMeanings.length ? currentMeanings : undefined,
    sort_by: sortBy,
    sort_order: sortOrder,
    semantic: searchParams.get('semantic') ?? undefined,
    // A sysadmin's comparison of the engines (ADR-061 stage 1)
    engine: searchParams.get('engine') ?? undefined,
  }
  // q included — the search form is the only consumer that must exclude it
  const carriedParams = { q: q || undefined, ...filterParams }

  // Abort controller to cancel stale requests on rapid param changes
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    // SSR data covers the initial no-query, no-filter case
    if (isInitialSsr) return

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setLoading(true)
    setError(false)

    // Build query string directly from searchParams to avoid stale closures
    const query = new URLSearchParams(searchParams.toString())
    if (q) query.set('q', q)
    query.set('include_facets', 'true')
    // Places are named in the screen's language
    query.set('lang', locale)
    if (!query.has('limit')) query.set('limit', '20')
    const asked = paramsKey

    clientFetch(`/api/v1/packages?${query}`, { signal: controller.signal })
      .then(async (res) => {
        if (controller.signal.aborted) return
        if (!res.ok) {
          // Backend failure (e.g. search 503) — surface as an error, not "no results".
          setError(true)
          return
        }
        const result: DatasetData = await res.json()
        setData(result)
        setDataFor(asked)

        // Lazy-load content highlights after rendering search results
        if (query.get('q')) {
          fetchSnippets(result, query.get('q')!, controller.signal)
        }
      })
      .catch(() => {
        // Network error (ignore aborts — those fire a new request)
        if (!controller.signal.aborted) setError(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [paramsKey, isInitialSsr, searchParams, q, reloadKey, locale])

  /** Fetch content snippets for matched resources and merge into state */
  function fetchSnippets(result: DatasetData, queryText: string, signal: AbortSignal) {
    // Map the keys asked for (chunk doc IDs, or resource IDs) to resource IDs for stable lookup
    const keyToResource = new Map<string, string>()
    const keys: string[] = []
    // PostgreSQL's search names no chunks: it is asked for the resources' own highlights
    const postgres = searchParams.get('engine') === 'postgres'
    for (const item of result.items) {
      // Only for the rows the card draws: the rest would be fetched for nothing
      for (const { resource: mr } of foldMatched(item.matchedResources ?? []).shown) {
        if (mr.matchSource !== 'content') continue
        const key = postgres ? mr.id : mr._contentDocId
        if (key) {
          keyToResource.set(key, mr.id)
          keys.push(key)
        }
      }
    }
    if (keys.length === 0) return

    clientFetch('/api/v1/packages/highlights', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        postgres
          ? { q: queryText, engine: 'postgres', resources: keys }
          : { q: queryText, chunks: keys }
      ),
      signal,
    })
      .then(async (res) => {
        if (signal.aborted || !res.ok) return
        const highlights: Record<string, string> = await res.json()

        // Build resourceId → snippet map
        const snippetsByResource = new Map<string, string>()
        for (const [docId, snippet] of Object.entries(highlights)) {
          const resourceId = keyToResource.get(docId)
          if (resourceId) snippetsByResource.set(resourceId, snippet)
        }
        if (snippetsByResource.size === 0) return

        setData((prev) => {
          if (!prev) return prev
          const updatedItems = [...prev.items]
          let changed = false
          for (const [i, item] of updatedItems.entries()) {
            if (!item.matchedResources?.some((mr) => snippetsByResource.has(mr.id))) continue
            updatedItems[i] = {
              ...item,
              matchedResources: item.matchedResources!.map((mr) => {
                const snippet = snippetsByResource.get(mr.id)
                return snippet ? { ...mr, contentSnippets: [snippet] } : mr
              }),
            }
            changed = true
          }
          return changed ? { ...prev, items: updatedItems } : prev
        })
      })
      .catch(() => {
        // Best-effort: cards still render without snippets
      })
  }

  // On error the previous search's data is stale — show empty facets/pagination.
  const facets = error ? emptyFacets : (data?.facets ?? emptyFacets)
  // What the search on screen answered. Facets and pagination hold the previous
  // page across a refetch rather than collapsing the sidebar and footer; a
  // statement about the results — their count, how they were found — cannot.
  const current = loading || error ? null : data

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="text-2xl font-bold tracking-tight">{t('dataset.title')}</h1>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <p className="text-sm text-muted-foreground">
            {current ? t('common.count', { count: current.total }) : '\u00A0'}
          </p>
          <SemanticToggle
            semanticEnabled={semanticSearchEnabled}
            degraded={current?.semantic === 'degraded'}
          />
          <DatasetSort />
        </div>
      </div>

      <SearchForm
        action="/dataset"
        defaultValue={q}
        hiddenParams={filterParams}
        placeholder={
          semanticSearchEnabled === false ? t('dataset.searchPlaceholderKeyword') : undefined
        }
      />
      {!q && <ExampleQueries queries={searchExampleQueries ?? []} />}

      <Separator />

      <div className="flex flex-col gap-6 md:flex-row">
        <aside className="w-full shrink-0 md:w-64">
          <DatasetFilters
            baseParams={
              // Marked and undone by the codes the counts carry, however the URL
              // wrote them — only by an answer to the search the URL asks now
              data?.vocabularyFilters && dataFor === paramsKey
                ? {
                    ...carriedParams,
                    area: orUndefined(data.vocabularyFilters.area),
                    area_place: orUndefined(data.vocabularyFilters.area_place),
                  }
                : carriedParams
            }
            facets={facets}
          />
        </aside>

        <div className="min-w-0 flex-1">
          {loading ? (
            <div className="flex flex-col gap-4">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-32 animate-pulse rounded-lg border bg-muted/30" />
              ))}
            </div>
          ) : error ? (
            <div className="flex flex-col items-center gap-4 py-12 text-center">
              <p className="text-muted-foreground">{t('dataset.searchError')}</p>
              <Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
                {t('common.retry')}
              </Button>
            </div>
          ) : !data || data.items.length === 0 ? (
            <p className="py-12 text-center text-muted-foreground">
              {q ? t('dataset.noMatchingDatasets', { query: q }) : t('dataset.noDatasets')}
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              {data.items.map((pkg) => (
                <DatasetCard key={pkg.id} pkg={pkg} />
              ))}
            </div>
          )}

          {!error && data && data.total > 0 && (
            <div className="mt-6">
              <PaginationNav
                basePath="/dataset"
                params={carriedParams}
                offset={offset}
                limit={limit}
                total={data.total}
                maxResults={SEARCH_RESULT_WINDOW}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
