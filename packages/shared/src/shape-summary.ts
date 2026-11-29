/**
 * A shape as a table cell shows it (ADR-066 §決定 7): its kind and how much it
 * holds, never all its coordinates — a point's two numbers are the exception,
 * being no more than the point. One form for both places a shape is shown: the
 * preview counts it from the GeoJSON the Parquet reader hands back, and the
 * row-level diff has DuckDB count it, so the coordinates never leave the lake.
 */
export interface ShapeSummary {
  /** The GeoJSON `type`: `Point`, `MultiPolygon`, `GeometryCollection`… */
  type: string
  /** Positions in the shape, every ring and part counted */
  points: number
  /** Shapes in a Multi- kind or a GeometryCollection; null for a single one */
  parts: number | null
  /** A Point's position; null for any other kind */
  coordinates: number[] | null
}

/** Whether a cell's value is a {@link ShapeSummary} — the diff's form of a shape. */
export function isShapeSummary(value: unknown): value is ShapeSummary {
  if (value === null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.type === 'string' && typeof v.points === 'number'
}

/** Positions under GeoJSON `coordinates`, however deep the kind nests them. */
function countPositions(coordinates: unknown): number {
  if (!Array.isArray(coordinates)) return 0
  if (coordinates.length > 0 && typeof coordinates[0] === 'number') return 1
  return coordinates.reduce((sum: number, c) => sum + countPositions(c), 0)
}

/** A GeoJSON geometry object summarized, or null where the value is none. */
export function shapeSummaryOf(geometry: unknown): ShapeSummary | null {
  if (geometry === null || typeof geometry !== 'object') return null
  const g = geometry as { type?: unknown; coordinates?: unknown; geometries?: unknown }
  if (typeof g.type !== 'string') return null
  if (g.type === 'GeometryCollection') {
    const members = Array.isArray(g.geometries) ? g.geometries : []
    return {
      type: g.type,
      points: members.reduce((sum: number, m) => sum + (shapeSummaryOf(m)?.points ?? 0), 0),
      parts: members.length,
      coordinates: null,
    }
  }
  const point =
    g.type === 'Point' &&
    Array.isArray(g.coordinates) &&
    g.coordinates.every((n) => typeof n === 'number')
  return {
    type: g.type,
    points: countPositions(g.coordinates),
    parts: g.type.startsWith('Multi') && Array.isArray(g.coordinates) ? g.coordinates.length : null,
    coordinates: point ? (g.coordinates as number[]) : null,
  }
}
