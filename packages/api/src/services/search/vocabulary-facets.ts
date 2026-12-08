/**
 * KUKAN — searching by what tables' columns stand for (ADR-073 Step 1c;
 * experimental): the area filters as the index holds them, and the counts
 * named and kept to what was asked
 */

import { NATIONWIDE, type FacetCounts, type FacetItem } from '@kukan/shared'
import { lookUpPlace, placeName, placeRoots, registryFor, type Registry } from '@kukan/vocabulary'
import { VOCABULARY_PACKS_KEY, type SystemSettingService } from '../system-setting'

/**
 * The registry of the packs the site enables, read through the app's shared
 * settings, whose cache spans requests: none read, where the setting cannot be.
 */
export async function siteRegistry(settings: SystemSettingService): Promise<Registry> {
  return registryFor(await settings.getSetting(VOCABULARY_PACKS_KEY).catch(() => []))
}

/**
 * How a request's area values were read. `codes` is each place by its
 * canonical code however written (`13` and `130001` are Tokyo), or by a name it
 * has alone (`東京都`, `東京都中央区`), `*` as it is: what the screen marks.
 * `searched` adds the codes a place named went by before, which tables written
 * then are indexed by (`浜松市`'s `222020`). A value no pack knows, or a name
 * several places share, is kept, so it matches nothing rather than nothing
 * narrowing.
 */
export interface AreaReading {
  codes: string[]
  searched: string[]
  /** Values no pack knows, kept among the codes */
  unknown: string[]
  /** Names several places share, kept among the codes, with the places' codes */
  ambiguous: { value: string; candidates: string[] }[]
}

export function readAreas(registry: Registry, values: string[]): AreaReading {
  const reading: AreaReading = { codes: [], searched: [], unknown: [], ambiguous: [] }
  for (const value of values) {
    const place =
      value === NATIONWIDE ? { code: value, codes: [value] } : lookUpPlace(registry, value)
    if (place && 'code' in place) {
      reading.codes.push(place.code)
      reading.searched.push(...place.codes)
      continue
    }
    reading.codes.push(value)
    reading.searched.push(value)
    if (place) reading.ambiguous.push({ value, candidates: place.candidates })
    else reading.unknown.push(value)
  }
  return {
    ...reading,
    codes: [...new Set(reading.codes)],
    searched: [...new Set(reading.searched)],
  }
}

type VocabularyFacets = Pick<FacetCounts, 'areas' | 'areaPlaces' | 'meanings'>

/**
 * The vocabulary counts, named from the registry, with the places below kept
 * to the top-level places asked for — and every place asked for there, at 0
 * if nothing holds it, so a choice never vanishes from the screen while the
 * results are still narrowed by it (Step 1c §5.2).
 */
export function nameVocabularyFacets(
  facets: VocabularyFacets,
  registry: Registry,
  asked: { areas?: string[]; places?: string[]; meanings?: string[]; lang?: string }
): VocabularyFacets {
  const name = (code: string) => placeName(registry, code, asked.lang) ?? null
  const under = new Set(asked.areas ?? [])
  const parentOf = (code: string) => {
    const roots = placeRoots(registry, code)
    return roots.find((r) => under.has(r)) ?? roots[0]
  }
  const merged = byPlace(registry, facets.areaPlaces)
  const places: FacetItem[] = merged
    .filter((b) => placeRoots(registry, b.name).some((r) => under.has(r)))
    .map((b) => ({ ...b, title: name(b.name), parent: parentOf(b.name) }))
  const shown = new Set(places.map((p) => p.name))
  for (const code of asked.places ?? []) {
    if (shown.has(code)) continue
    const count = merged.find((b) => b.name === code)?.count ?? 0
    places.push({ name: code, title: name(code), count, parent: parentOf(code) })
  }
  const areas = withAsked(facets.areas, asked.areas).map((b) => ({
    ...b,
    title: b.name === NATIONWIDE ? null : name(b.name),
  }))
  return { areas, areaPlaces: places, meanings: withAsked(facets.meanings, asked.meanings) }
}

/**
 * The places' buckets, one a place: a renumbered place's codes (`222020` and
 * `221309`, 浜松市) are added under the code valid today, as both search it. A
 * dataset holding both is counted twice, the index keeping no place to count by.
 */
function byPlace(registry: Registry, buckets: FacetItem[]): FacetItem[] {
  const merged = new Map<string, FacetItem>()
  for (const b of buckets) {
    const place = lookUpPlace(registry, b.name)
    const code = place && 'code' in place ? place.code : b.name
    const seen = merged.get(code)
    merged.set(code, { ...b, name: code, count: (seen?.count ?? 0) + b.count })
  }
  return [...merged.values()]
}

/** The buckets, and each value asked for that none holds, at 0: still there to take away. */
function withAsked(buckets: FacetItem[], asked: string[] = []): FacetItem[] {
  const held = new Set(buckets.map((b) => b.name))
  return [...buckets, ...asked.filter((v) => !held.has(v)).map((name) => ({ name, count: 0 }))]
}
