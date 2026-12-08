/**
 * KUKAN Pipeline — a table's location, from a pair of latitude and longitude
 * columns (ADR-073 §10)
 *
 * Judged before the Parquet is written, so the point column goes into it: the
 * Parquet, the schema and the profile all read `t`, and the point is added to
 * `t` itself. Worked out on every table whatever packs a site enables, and
 * whatever asked for the reading — the lake's own reads too — so a version's
 * schema has the same columns whichever path wrote it last.
 */

import type { DuckDBConnection } from '@duckdb/node-api'
import { isGeometryType, isNoValueMark, readsAsNumber, sqlIdentifier } from '@kukan/lake'
import {
  DECIMAL_DEGREES,
  WORLD_GEODETIC,
  judgePair,
  locationClues,
  type AxisCounts,
  type CluePair,
  type PairVerdict,
} from '@kukan/vocabulary'
import type { LocationVocabulary } from '@kukan/shared'
import { semanticType, type Column } from './write-table'

/** A clue pair, and what its values made of it. */
export interface JudgedPair {
  clue: CluePair
  verdict: PairVerdict
  /** The pair's place among the clues, which names its aggregates. */
  k: number
}

/** What the interpretation found of the table's location. */
export interface TableLocation {
  /** The pairs recorded: decided, or left for a person. */
  pairs: JudgedPair[]
  /** The point column, where exactly one pair was decided. */
  point?: {
    name: string
    lat: string
    lon: string
    /** Rows whose point is not NULL. */
    points: number
    /** West, south, east, north. */
    extent: [number, number, number, number]
  }
}

const NUMERIC = new Set(['integer', 'float', 'decimal'])
const isNumeric = (column: Column) => NUMERIC.has(semanticType(column.duckType))

/** The column as a double; text never reaches this. */
const asDouble = (name: string) => `CAST(${sqlIdentifier(name)} AS DOUBLE)`

/** Both values within range, and not `0,0`, which stands in for none. */
function makesPoint(lat: string, lon: string): string {
  const y = asDouble(lat)
  const x = asDouble(lon)
  return `(${y} BETWEEN -90 AND 90 AND ${x} BETWEEN -180 AND 180 AND NOT (${y} = 0 AND ${x} = 0))`
}

/** What one column of a pair holds, as SQL aggregates named `<prefix>_*`. */
function axisAggregates(column: Column, limit: number, prefix: string): string[] {
  const c = sqlIdentifier(column.name)
  if (isNumeric(column)) {
    const d = asDouble(column.name)
    return [
      `count(${c}) AS ${prefix}_value`,
      `count(*) FILTER (WHERE ${d} = 0) AS ${prefix}_zero`,
      `count(*) FILTER (WHERE ${d} BETWEEN -${limit} AND ${limit} AND ${d} <> 0) AS ${prefix}_range`,
      `coalesce(bool_and(${d} = trunc(${d})), false) AS ${prefix}_int`,
    ]
  }
  // A mark standing for no value is none, as the profile counts it
  const text = `nullif(trim(CAST(${c} AS VARCHAR)), '')`
  const value = `${text} IS NOT NULL AND NOT ${isNoValueMark(text)}`
  return [
    `count(*) FILTER (WHERE ${value}) AS ${prefix}_value`,
    `count(*) FILTER (WHERE ${value} AND ${readsAsNumber(text)}) AS ${prefix}_reads`,
  ]
}

function axisCounts(column: Column, row: Record<string, unknown>, prefix: string): AxisCounts {
  // An aggregate the column's kind did not ask for reads as 0
  const n = (key: string) => Number(row[`${prefix}_${key}`] ?? 0)
  return {
    numeric: isNumeric(column),
    withValue: n('value'),
    zero: n('zero'),
    inRange: n('range'),
    integersOnly: row[`${prefix}_int`] === true,
    readsAsNumber: n('reads'),
  }
}

/** `geometry`, or with a suffix past a column of the table's own (named without regard to case, as DuckDB does). */
function pointColumnName(columns: Column[]): string {
  const taken = new Set(columns.map((c) => c.name.toLowerCase()))
  if (!taken.has('geometry')) return 'geometry'
  let n = 2
  while (taken.has(`geometry_${n}`)) n++
  return `geometry_${n}`
}

/**
 * Judge the table's pairs of latitude and longitude, and where exactly one
 * holds, add its points to `t` as a column of shapes. Returns the columns as
 * `t` now has them.
 *
 * `t` is made again rather than given a column and updated: an `UPDATE`
 * writes its rows again and moves every `rowid`, which the profile reads as
 * the row's number; a table made again numbers them from 0 in the same order.
 */
export async function addLocation(
  conn: DuckDBConnection,
  columns: Column[]
): Promise<{ columns: Column[]; location: TableLocation }> {
  // Rows with shapes of their own (a FeatureCollection, ADR-066): a latitude
  // and longitude among their properties would only draw them again
  const clues = columns.some((c) => isGeometryType(c.duckType))
    ? []
    : locationClues(columns.map((c) => c.name))
  if (clues.length === 0) return { columns, location: { pairs: [] } }
  const byName = new Map(columns.map((c) => [c.name, c]))

  const aggregates = clues.flatMap((clue, k) => {
    const lat = byName.get(clue.lat)!
    const lon = byName.get(clue.lon)!
    const both = isNumeric(lat) && isNumeric(lon)
    // The points and their extent, counted here with the rest: nothing is
    // asked of `t` once it is made again, so a failure leaves it as it was
    const point = (agg: string, expr: string, as: string) =>
      `${agg}(${expr}) FILTER (WHERE ${makesPoint(clue.lat, clue.lon)}) AS p${k}_${as}`
    return [
      ...axisAggregates(lat, 90, `p${k}_lat`),
      ...axisAggregates(lon, 180, `p${k}_lon`),
      ...(both
        ? [
            point('count', '*', 'points'),
            point('min', asDouble(clue.lon), 'w'),
            point('min', asDouble(clue.lat), 's'),
            point('max', asDouble(clue.lon), 'e'),
            point('max', asDouble(clue.lat), 'n'),
          ]
        : [`0 AS p${k}_points`]),
    ]
  })
  const [row] = (
    await conn.runAndReadAll(`SELECT ${aggregates.join(', ')} FROM t`)
  ).getRowObjectsJson() as Record<string, unknown>[]

  const pairs = clues.flatMap((clue, k): JudgedPair[] => {
    const verdict = judgePair(clue, {
      lat: axisCounts(byName.get(clue.lat)!, row, `p${k}_lat`),
      lon: axisCounts(byName.get(clue.lon)!, row, `p${k}_lon`),
      points: Number(row[`p${k}_points`] ?? 0),
    })
    return verdict ? [{ clue, verdict, k }] : []
  })
  const decided = pairs.filter((p) => 'decided' in p.verdict)
  if (decided.length !== 1) {
    // More than one: a person chooses, and none is drawn meanwhile
    return {
      columns,
      location: {
        pairs: pairs.map((p) =>
          'decided' in p.verdict
            ? { ...p, verdict: { undecided: 'several-pairs', share: p.verdict.share } }
            : p
        ),
      },
    }
  }

  const {
    clue: { lat, lon },
    k,
  } = decided[0]
  const at = (key: string) => Number(row[`p${k}_${key}`])
  const name = pointColumnName(columns)
  const point =
    `CASE WHEN ${makesPoint(lat, lon)} THEN ST_GeomFromGeoJSON(json_object(` +
    `'type', 'Point', 'coordinates', [${asDouble(lon)}, ${asDouble(lat)}])) END`
  await conn.run(`CREATE OR REPLACE TABLE t AS SELECT *, ${point} AS ${sqlIdentifier(name)} FROM t`)
  // Judged decided only with a row that makes a point, so there is an extent
  return {
    columns: [...columns, { name, duckType: 'GEOMETRY' }],
    location: {
      pairs,
      point: {
        name,
        lat,
        lon,
        points: at('points'),
        extent: [at('w'), at('s'), at('e'), at('n')],
      },
    },
  }
}

/** A pair's two columns as their profiles record them. */
export function locationVocabularies(pair: JudgedPair): [LocationVocabulary, LocationVocabulary] {
  const { clue, verdict } = pair
  const axis = (a: 'lat' | 'lon'): LocationVocabulary => ({
    concept: 'location',
    scheme: WORLD_GEODETIC,
    representation: DECIMAL_DEGREES,
    kind: 'point',
    axis: a,
    pair: a === 'lat' ? clue.lon : clue.lat,
    schemeBasis: clue.datum ? 'column-name' : 'default',
    share: verdict.share[a],
    ...('undecided' in verdict && { undecided: verdict.undecided }),
  })
  return [axis('lat'), axis('lon')]
}
