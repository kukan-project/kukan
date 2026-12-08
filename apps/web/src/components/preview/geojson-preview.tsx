'use client'

import { useEffect, useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
import { Card, CardContent, Skeleton } from '@kukan/ui'
import { useTranslations } from 'next-intl'
import type { ResourceSchema } from '@kukan/shared'
import { DataExplorer } from '@/components/data-explorer/data-explorer'
import { JsonText, fetchJson, highlightJson, indentJsonHead } from './json-preview'
import { SourceToggle, TableSize, type PreviewView } from './resource-preview'

export const GeoJsonMap = dynamic(() => import('./geojson-map'), {
  ssr: false,
  loading: () => <MapSkeleton />,
})

type PreviewSource = Extract<PreviewView, 'map' | 'table' | 'original'>

interface GeoJsonPreviewProps {
  resourceId: string
  /**
   * The features' properties as the interpretation read them (ADR-063
   * extension) — the attribute table behind the map. Absent where it made none.
   */
  schema?: ResourceSchema | null
  /** The resource's settled primary key, marked in the table as a CSV's is */
  primaryKey?: string[] | null
  /** The view shown, where its owner keeps it; otherwise this keeps its own, opening on the map */
  view?: PreviewSource
  onViewChange?: (view: PreviewSource) => void
}

export function GeoJsonPreview({
  resourceId,
  schema,
  primaryKey,
  view,
  onViewChange,
}: GeoJsonPreviewProps) {
  const t = useTranslations('resource')
  const [own, setOwn] = useState<PreviewSource>('map')
  const source = view ?? own
  const setSource = (key: PreviewSource) => {
    setOwn(key)
    onViewChange?.(key)
  }
  const hasTable = (schema?.columns.length ?? 0) > 0
  const [geoJson, setGeoJson] = useState<GeoJSON.GeoJsonObject | null>(null)
  // The original's head, taken while the text is in hand so the text itself is not kept
  const [head, setHead] = useState<{ text: string; truncated: boolean } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<'generic' | 'too-large' | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const res = await fetchJson(resourceId)
        if (!res.ok) {
          if (!cancelled) setError(res.status === 413 ? 'too-large' : 'generic')
          return
        }
        const text = await res.text()
        const parsed = JSON.parse(text) as GeoJSON.GeoJsonObject
        if (!cancelled) {
          setGeoJson(parsed)
          setHead(indentJsonHead(text))
        }
      } catch {
        if (!cancelled) setError('generic')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [resourceId])

  const jsonNodes = useMemo(
    () => (source === 'original' && head ? highlightJson(head.text) : null),
    [source, head]
  )

  // The table is read from the Parquet, so it stands where the file is too
  // large to draw or has not arrived yet
  const file = loading ? (
    <MapSkeleton />
  ) : error || !geoJson ? (
    <Card>
      <CardContent className="py-8 text-center text-sm text-muted-foreground">
        {t(error === 'too-large' ? 'previewJsonTooLarge' : 'previewError')}
      </CardContent>
    </Card>
  ) : null
  if (file && !hasTable) return file

  const sources: { key: PreviewSource; label: string }[] = [
    // The original first, as every preview orders its views; the map is what it opens on
    { key: 'original', label: t('previewSourceOriginal', { format: 'GEOJSON' }) },
    { key: 'map', label: t('previewSourceMap') },
    ...(hasTable ? [{ key: 'table' as const, label: t('previewSourceTable') }] : []),
  ]

  return (
    <div className="flex flex-col gap-2">
      <SourceToggle
        sources={sources}
        value={source}
        onChange={setSource}
        aside={<TableSize schema={schema} />}
      />
      {source === 'map' && (file ?? <GeoJsonMap data={geoJson!} />)}
      {source === 'table' && (
        <DataExplorer
          resourceId={resourceId}
          primaryKey={primaryKey}
          schemaColumns={schema!.columns}
        />
      )}
      {source === 'original' && file}
      {source === 'original' && jsonNodes && (
        <JsonText nodes={jsonNodes} truncated={head!.truncated} />
      )}
    </div>
  )
}

export function MapSkeleton() {
  return (
    <Card>
      <CardContent className="p-0">
        <Skeleton className="h-[500px] w-full rounded-lg" />
      </CardContent>
    </Card>
  )
}
