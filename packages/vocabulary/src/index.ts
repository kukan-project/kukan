// Packs are imported on their own (`@kukan/vocabulary/packs/jp`): a code table
// is hundreds of kilobytes, and loading the core must not load a country's
export type * from './types'
export { CONCEPTS, LEVELS } from './types'
export { RULES_VERSION, createRegistry, lookUpPlace, placeName, placeRoots } from './registry'
export type { Hit, IndexedScheme, PlaceLookup, Registry } from './registry'
export {
  INFERENCE_RULES,
  corroborate,
  inferColumn,
  judgeColumn,
  judgeNamesByCodes,
  matchValues,
  nameSchemes,
  outranks,
  sharedNames,
  summarizeCodes,
  verdictOf,
} from './infer'
export type {
  CodeSummary,
  ColumnContext,
  ColumnInference,
  ColumnVerdict,
  RepresentationMatch,
  SettledVerdict,
} from './infer'
export {
  DECIMAL_DEGREES,
  LOCATION_RULES_VERSION,
  WORLD_GEODETIC,
  judgePair,
  locationClues,
} from './location'
export type { AxisCounts, CluePair, PairVerdict } from './location'
export { registryFor } from './catalog'
export { PACK_IDS, PACK_ID_PATTERN, isPackId } from './pack-ids'
export type { PackId } from './pack-ids'
