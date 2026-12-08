/**
 * KUKAN column vocabulary — a location written as a pair of latitude and
 * longitude columns (ADR-073 §10)
 *
 * Nothing to match against, unlike an administrative area: numbers within ±90
 * and ±180 are everywhere. A pair is found by its column names first, and its
 * values confirm it. Both halves are the core's: a language is not a country,
 * and the world geodetic system is no country's.
 */

/**
 * The version of these rules: the column-name clues and the value rules. Kept
 * apart from the pack state, so that enabling a pack does not read every
 * location again, and a change here reads again only the tables it can reach.
 */
export const LOCATION_RULES_VERSION = '1'

/** The scheme every location is read in until a person settles another. */
export const WORLD_GEODETIC = 'world-geodetic'

/** The one way of writing a location read so far. */
export const DECIMAL_DEGREES = 'decimal-degrees'

/** Why a pair was recorded and still given no shape. */
export type LocationUndecided = 'several-pairs' | 'not-numeric' | 'sexagesimal' | 'other-datum'

/** A pair of columns whose names say latitude and longitude. */
export interface CluePair {
  lat: string
  lon: string
  /** The column names name a datum: the world geodetic system, or another one. */
  datum?: 'world' | 'other'
  /** The column names say sexagesimal (`60進`), which no shape is made from yet. */
  sexagesimal: boolean
}

/** What a column of a clue pair holds, counted over the whole table. */
export interface AxisCounts {
  /** DuckDB typed it as a number. */
  numeric: boolean
  /** Rows not NULL; for text, rows not blank. */
  withValue: number
  /** Rows whose value is 0, which stands in for a missing one. */
  zero: number
  /** Rows within the axis's range, 0 left out. */
  inRange: number
  /** Every value an integer: degrees alone, or no coordinate at all. */
  integersOnly: boolean
  /** For text: rows that read as a number. */
  readsAsNumber: number
}

export interface PairCounts {
  lat: AxisCounts
  lon: AxisCounts
  /** Rows whose two values make a point: both within range, and not `0,0`. */
  points: number
}

export type PairVerdict =
  | { decided: true; share: { lat: number; lon: number } }
  | { undecided: LocationUndecided; share: { lat: number; lon: number } }

/** Share of a column's values the rules require within range, or readable as numbers. */
export const LOCATION_SHARE = 0.9

/** A column split into degrees, minutes and seconds, or a precision beside one. */
const PART = /\(分\)|\(秒\)|分\(|秒\(|確度/

const LAT_WORDS = /緯度|北緯|南緯/
const LON_WORDS = /経度|東経|西経/
const separated = (words: string) => new RegExp(`(^|[_\\s(])(${words})($|[_\\s)])`)
const LAT_TOKEN = separated('latitude|lat')
// `long` alone only: beside a separator it is as often the English word (`long_name`)
const LON_TOKEN = separated('longitude|lon|lng')
const LON_ALONE = /^long$/
const LAT_GLUED = /座標lat|(10|60)進_y$/
const LON_GLUED = /座標(lng|lon)|(10|60)進_x$/

const OTHER_DATUM = /日本測地系|旧測地系|tokyo[_\s]datum|^日本_/
const WORLD_DATUM = /世界測地系|wgs84|jgd2000|jgd2011|^世界_/

/** A column name as the clues read it: NFKC, Latin letters in lower case. */
const normalized = (name: string) => name.normalize('NFKC').toLowerCase().trim()

/**
 * Which axis a column name says, and the name without it: the stem two columns
 * of one pair share (`教育機関_緯度`, `教育機関_経度`).
 */
function axisOf(name: string): { axis: 'lat' | 'lon'; stem: string } | null {
  const n = normalized(name)
  if (PART.test(n)) return null
  for (const [axis, patterns] of [
    ['lat', [LAT_WORDS, LAT_TOKEN, LAT_GLUED]],
    ['lon', [LON_WORDS, LON_TOKEN, LON_ALONE, LON_GLUED]],
  ] as const) {
    for (const re of patterns) {
      const m = n.match(re)
      if (m)
        return {
          axis,
          stem: n
            .replace(m[0], ' ')
            .replace(/[_\s()]+/g, ' ')
            .trim(),
        }
    }
  }
  return null
}

/**
 * The pairs of columns whose names say latitude and longitude (ADR-073 §10).
 * One column of each pairs up as it is; past that, columns pair by stem, and
 * a column with no partner of its stem is left out. `x` and `y` alone are no
 * clue: they are as often metres on a plane.
 */
export function locationClues(names: readonly string[]): CluePair[] {
  const lats: { name: string; stem: string }[] = []
  const lons: { name: string; stem: string }[] = []
  for (const name of names) {
    const found = axisOf(name)
    if (found) (found.axis === 'lat' ? lats : lons).push({ name, stem: found.stem })
  }
  const pairs =
    lats.length === 1 && lons.length === 1
      ? [{ lat: lats[0].name, lon: lons[0].name }]
      : lats.flatMap((lat) => {
          const same = (c: { stem: string }) => c.stem === lat.stem
          const partners = lons.filter(same)
          return partners.length === 1 && lats.filter(same).length === 1
            ? [{ lat: lat.name, lon: partners[0].name }]
            : []
        })
  return pairs.map(({ lat, lon }) => {
    const both = [normalized(lat), normalized(lon)]
    const datum = both.some((n) => OTHER_DATUM.test(n))
      ? 'other'
      : both.some((n) => WORLD_DATUM.test(n))
        ? 'world'
        : undefined
    return {
      lat,
      lon,
      ...(datum && { datum }),
      sexagesimal: both.some((n) => n.includes('60進')),
    }
  })
}

/**
 * Whether a clue pair is a location, from what its columns hold (ADR-073 §10).
 * Null where it is not one: out of range (swapped, a missing value of `-9999`),
 * empty, degrees alone, or no row whose two values make a point.
 *
 * A pair the reader left as text, its values nearly all numbers but for a mark
 * or two, is recorded for a person to settle the type of: no shape until then.
 */
export function judgePair(clue: CluePair, counts: PairCounts): PairVerdict | null {
  const { lat, lon } = counts
  const share = { lat: shareOf(lat), lon: shareOf(lon) }
  if (!lat.numeric || !lon.numeric) {
    const reads = (c: AxisCounts) =>
      c.withValue > 0 && (c.numeric || c.readsAsNumber >= LOCATION_SHARE * c.withValue)
    return reads(lat) && reads(lon) ? { undecided: 'not-numeric', share } : null
  }
  const holds = (c: AxisCounts, s: number) =>
    c.withValue > c.zero && s >= LOCATION_SHARE && !c.integersOnly
  if (!holds(lat, share.lat) || !holds(lon, share.lon) || counts.points === 0) return null
  if (clue.sexagesimal) return { undecided: 'sexagesimal', share }
  if (clue.datum === 'other') return { undecided: 'other-datum', share }
  return { decided: true, share }
}

/** Rows within range over the rows with a value other than 0. */
function shareOf(c: AxisCounts): number {
  const of = c.withValue - c.zero
  return of > 0 ? Math.min(1, c.inRange / of) : 0
}
