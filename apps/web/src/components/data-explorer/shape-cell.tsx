'use client'

import { useMemo } from 'react'
import dynamic from 'next/dynamic'
import { MapPin, Pentagon, Shapes, Spline, type LucideIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { shapeSummaryOf, type ShapeSummary } from '@kukan/shared'
import { cn, Popover, PopoverContent, PopoverTrigger, Skeleton } from '@kukan/ui'

/** The small map's height, in pixels: a shape's whereabouts, not its study */
const MAP_HEIGHT = 240

const GeoJsonMap = dynamic(() => import('@/components/preview/geojson-map'), {
  ssr: false,
  loading: () => <Skeleton className="w-full rounded-lg" style={{ height: MAP_HEIGHT }} />,
})

/** The icon by the kind's base, a Multi- kind sharing its single kind's */
const ICON: Record<string, LucideIcon> = {
  Point: MapPin,
  LineString: Spline,
  Polygon: Pentagon,
}

const KNOWN = new Set([
  'Point',
  'LineString',
  'Polygon',
  'MultiPoint',
  'MultiLineString',
  'MultiPolygon',
  'GeometryCollection',
])

/** A coordinate as a cell shows it: six decimals at most, about 10 cm on the ground */
const coordinate = (n: number) => String(Number(n.toFixed(6)))

/**
 * What a cell shows of a shape, its wording aside: two shapes that agree here
 * read the same. A point by its rounded position, a Multi- kind or a
 * collection by its parts, any other by its points.
 */
export function shownOf({ type, points, parts, coordinates }: ShapeSummary): string {
  if (type === 'Point') return `${type} ${(coordinates ?? []).map(coordinate).join(', ')}`
  if (KNOWN.has(type) && (type.startsWith('Multi') || type === 'GeometryCollection')) {
    return `${type} ${parts ?? 0}`
  }
  return `${type} ${points}`
}

/**
 * A shape as a table cell shows it (ADR-066 §決定 7): the kind's icon, the kind
 * and a short summary — a point's position, a line's or polygon's number of
 * points, a Multi- kind's or a collection's number of shapes. Never all the
 * coordinates.
 */
export function ShapeCell({ summary, className }: { summary: ShapeSummary; className?: string }) {
  const t = useTranslations('resource')
  const { type, points, parts, coordinates } = summary
  const label = !KNOWN.has(type)
    ? t('shapeOther', { type, points })
    : type === 'Point'
      ? t('shapePoint', { coordinates: (coordinates ?? []).map(coordinate).join(', ') })
      : t(`shape${type}`, { points, parts: parts ?? 0 })
  const Icon = ICON[type.replace(/^Multi/, '')] ?? Shapes
  return (
    // The class reaches the text itself: an ancestor's line-through stops at
    // an inline-flex box
    <span className={cn('inline-flex items-center gap-1 whitespace-nowrap', className)}>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      {label}
    </span>
  )
}

/**
 * A preview cell's shape: the GeoJSON text the table rows carry, summarized,
 * and drawn on a small map when pressed (ADR-066 §決定 7). Text that is no
 * shape — a file written before shapes, a value cut short — is shown as it is.
 */
export function ShapeText({ text }: { text: string }) {
  const t = useTranslations('resource')
  const shape = useMemo(() => {
    try {
      const geometry = JSON.parse(text) as GeoJSON.GeoJsonObject
      const summary = shapeSummaryOf(geometry)
      return summary ? { geometry, summary } : null
    } catch {
      // Not JSON: shown as text below
      return null
    }
  }, [text])
  if (!shape) return <>{text}</>
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={t('shapeShowMap')}
          className="group rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ShapeCell
            summary={shape.summary}
            className="underline decoration-dotted underline-offset-4 group-hover:decoration-solid"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-1" align="start">
        <GeoJsonMap data={shape.geometry} height={MAP_HEIGHT} baseMapChoice={false} />
      </PopoverContent>
    </Popover>
  )
}
