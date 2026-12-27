/**
 * KUKAN — what a table's column vocabulary puts in its search document
 * (ADR-073 Step 1c §4.1; experimental)
 */

import type { z } from 'zod'
import { columnVocabularySchema, type vocabularySearchSchema } from './pipeline-schemas'
import { isLocationVocabulary, type ColumnVocabulary } from './pipeline-types'

/**
 * Top-level places a table has to cover to be nationwide: indexed as such, not
 * under each prefecture, where it would bury the data of that area (§4.2). Set
 * for Japan's 47 prefectures, the one pack there is; a second pack decides
 * whether it becomes the pack's to say.
 */
export const NATIONWIDE_ROOTS = 40

/** The `area_roots` value of a nationwide table. */
export const NATIONWIDE = '*'

/**
 * Every kind a meaning is indexed under, `<concept>:<kind>`: a concept asked for
 * alone stands for each of them, so a search by concept needs no reindex.
 */
const MEANING_KINDS = Object.keys({
  code: true,
  name: true,
  point: true,
} satisfies Record<NonNullable<ColumnVocabulary['kind']>, true>)

/** The concept of an indexed meaning (`admin-area` of `admin-area:code`, as an older link asked), or a concept as it is. */
function meaningConcept(value: string): string {
  const colon = value.indexOf(':')
  return colon < 0 ? value : value.slice(0, colon)
}

/** The concepts meanings ask for, each once: an older link's `admin-area:code` asks for `admin-area`. */
export function meaningConcepts(values: readonly string[]): string[] {
  return [...new Set(values.map(meaningConcept))]
}

/**
 * The meaning filter as the index holds it: each concept (`admin-area`) widened
 * to its kinds — `012025` and `北海道函館市` are one concept written two ways
 * (ADR-073 §1).
 */
export function expandMeanings(values?: readonly string[]): string[] | undefined {
  if (!values?.length) return undefined
  return values.flatMap((v) => MEANING_KINDS.map((k) => `${v}:${k}`))
}

export type VocabularySearchFields = z.infer<typeof vocabularySearchSchema>

/**
 * The search fields of a table's column vocabularies, as its profile holds
 * them: decided ones only, over every column together. Top-level places are
 * roots and never places; a table whose columns cover most of them is
 * nationwide, whichever column covers them. A field with nothing is left out.
 */
export function vocabularySearchFields(
  vocabularies: readonly unknown[] | null | undefined
): VocabularySearchFields {
  const meanings = new Set<string>()
  const roots = new Set<string>()
  const places = new Set<string>()
  for (const raw of vocabularies ?? []) {
    const parsed = columnVocabularySchema.safeParse(raw)
    if (!parsed.success) continue
    const v = parsed.data
    if (isLocationVocabulary(v)) {
      if (!v.undecided) meanings.add(`${v.concept}:${v.kind}`)
      continue
    }
    if (v.alternatives || !v.kind) continue
    meanings.add(`${v.concept}:${v.kind}`)
    for (const r of v.roots ?? []) roots.add(r)
    for (const p of v.places ?? []) places.add(p)
  }
  for (const r of roots) places.delete(r)
  const nationwide = roots.size >= NATIONWIDE_ROOTS
  const sorted = (set: Set<string>) => [...set].sort()
  return {
    ...(meanings.size > 0 && { vocab_meanings: sorted(meanings) }),
    ...(roots.size > 0 && { area_roots: nationwide ? [NATIONWIDE] : sorted(roots) }),
    ...(places.size > 0 && !nationwide && { area_places: sorted(places) }),
  }
}
