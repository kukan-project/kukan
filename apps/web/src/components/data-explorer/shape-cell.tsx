'use client'

import { MapPin, Pentagon, Shapes, Spline, type LucideIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { shapeSummaryOf, type ShapeSummary } from '@kukan/shared'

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
 * A shape as a table cell shows it (ADR-066 §決定 7): the kind's icon, the kind
 * and a short summary — a point's position, a line's or polygon's number of
 * points, a Multi- kind's or a collection's number of shapes. Never all the
 * coordinates.
 */
export function ShapeCell({ summary }: { summary: ShapeSummary }) {
  const t = useTranslations('resource')
  const { type, points, parts, coordinates } = summary
  const label = !KNOWN.has(type)
    ? t('shapeOther', { type, points })
    : type === 'Point'
      ? t('shapePoint', { coordinates: (coordinates ?? []).map(coordinate).join(', ') })
      : t(`shape${type}`, { points, parts: parts ?? 0 })
  const Icon = ICON[type.replace(/^Multi/, '')] ?? Shapes
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      {label}
    </span>
  )
}

/**
 * A preview cell's shape: the GeoJSON text the table rows carry, summarized.
 * Text that is no shape — a file written before shapes, a value cut short —
 * is shown as it is.
 */
export function ShapeText({ text }: { text: string }) {
  let summary: ShapeSummary | null = null
  try {
    summary = shapeSummaryOf(JSON.parse(text))
  } catch {
    // Not JSON: shown as text below
  }
  return summary ? <ShapeCell summary={summary} /> : <>{text}</>
}
