'use client'

import { useEffect, useState } from 'react'
import { Card, CardContent } from '@kukan/ui'
import { useTranslations } from 'next-intl'
import type { ResourceColumn, ResourceSchema } from '@kukan/shared'
import { formatCell } from '@/lib/format-utils'
import { spellDecimals, withUnscaledDecimals } from '@/lib/parquet-decimals'
import { tablePreviewUrl } from '@/lib/paths'
import { GeoJsonMap, MapSkeleton } from './geojson-preview'
import { PreviewError } from './resource-preview'

/**
 * The largest table a map reads: every row is read with all its columns, for
 * the popups. 80,000 points drew in 3 s (geojson-map.tsx), and past either
 * bound the table is the way to look at them.
 */
export const TABLE_MAP_ROW_LIMIT = 100_000
export const TABLE_MAP_CELL_LIMIT = 2_000_000

/** The point column a table's location added (ADR-073 §10), if it has one. */
export function locationColumn(schema?: ResourceSchema | null): ResourceColumn | undefined {
  return schema?.columns.find((c) => c.fromLocation)
}

/**
 * A table's rows as the features a map draws: the point, and the row's other
 * values as the popup shows them. A row with no point is left off.
 */
export function pointFeatures(
  rows: Record<string, unknown>[],
  point: string,
  others: ResourceColumn[]
): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: rows.flatMap((row) => {
      const geometry = row[point] as GeoJSON.Geometry | null | undefined
      if (!geometry) return []
      const properties = Object.fromEntries(
        others.map((c) => [c.name, row[c.name] == null ? null : formatCell(row[c.name], c.type)])
      )
      return [{ type: 'Feature' as const, geometry, properties }]
    }),
  }
}

/**
 * The points of a table with a location, on the map a GeoJSON is drawn on.
 * Read from the table's Parquet, which holds the point column, rather than
 * from the file: a CSV or a workbook has no shapes of its own.
 */
export function TableMap({
  resourceId,
  schema,
  point,
}: {
  resourceId: string
  schema: ResourceSchema
  /** The point column's name */
  point: string
}) {
  const t = useTranslations('resource')
  const tooLarge =
    schema.rowCount > TABLE_MAP_ROW_LIMIT ||
    schema.rowCount * schema.columns.length > TABLE_MAP_CELL_LIMIT
  const [data, setData] = useState<GeoJSON.FeatureCollection | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (tooLarge) return
    let cancelled = false
    const load = async () => {
      try {
        const [{ asyncBufferFromUrl, parquetMetadataAsync, parquetReadObjects }, zstd] =
          await Promise.all([import('hyparquet'), import('@/lib/parquet-codecs')])
        const file = await asyncBufferFromUrl({ url: tablePreviewUrl(resourceId) })
        const { metadata, scales } = withUnscaledDecimals(await parquetMetadataAsync(file))
        if (cancelled) return
        // The table's other shapes, if any, are no popup's text
        const others = schema.columns.filter((c) => c.type !== 'geometry')
        const rows = await parquetReadObjects({
          file,
          metadata,
          compressors: zstd.compressors,
          columns: [point, ...others.map((c) => c.name)],
        })
        if (!cancelled) setData(pointFeatures(spellDecimals(rows, scales), point, others))
      } catch {
        if (!cancelled) setError(true)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [resourceId, schema, point, tooLarge])

  if (tooLarge)
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          {t('previewMapTooLarge')}
        </CardContent>
      </Card>
    )
  if (error) return <PreviewError />
  return data ? <GeoJsonMap data={data} /> : <MapSkeleton />
}
