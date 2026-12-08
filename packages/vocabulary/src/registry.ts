/**
 * KUKAN column vocabulary — the registry a site's enabled packs make
 * (ADR-073 §決定 7, §決定 8)
 */

import { fold, foldName, TRANSFORMS } from './fold'
import { intersect, isValidOn, overlap, union } from './period'
import type {
  CodeEntry,
  Name,
  CodeRepresentation,
  IsoDate,
  Level,
  NameRepresentation,
  Pack,
  Period,
  SchemeDefinition,
} from './types'

/**
 * The version of the inference rules: the matching, the thresholds, the
 * folding. Part of the registry state, so that a release changing only these
 * still rebuilds the inferences made under the old ones (ADR-073 §決定 4).
 */
export const RULES_VERSION = '6'

/**
 * A code, its level, and the spans in which a value named it: a set, so a code
 * retired and later given out again is not taken for valid in between. A group
 * of areas has no level.
 */
export interface Hit {
  code: string
  level?: Level
  spans: Period[]
}

/** Whether an entry or a hit is a group of areas, which has no level. */
export const isGroup = (e: { level?: Level }) => e.level === undefined

/**
 * What a folded name stands for: one place — with every code it went by, when
 * it was renumbered — or several it cannot be told between.
 */
export type NameIndexEntry = { hit: Hit; codes: string[] } | { ambiguous: true; hits: Hit[] }

export interface IndexedScheme {
  pack: string
  def: SchemeDefinition
  /** Folded code → the place it names, over every period it was used in. */
  byCode: Map<string, Hit>
  byName: Map<string, NameIndexEntry>
  /**
   * Code → its place where it was renumbered: the code valid today, and every
   * code it went by (`221309` and `222020` are 浜松市).
   */
  placeOfCode: Map<string, { code: string; codes: string[] }>
  /** Folded values that stand for no area — totals, `全国` — left out of a name column's count. */
  notAreas: Set<string>
  /** The scheme's `notAreaPatterns`, as one expression matched whole; null where it has none. */
  notAreaPattern: RegExp | null
  codeReps: { rep: CodeRepresentation; whole: RegExp }[]
  nameReps: NameRepresentation[]
  /** Areas valid on the registry's date, per level: what coverage is counted against. */
  validNow: Map<Level, number>
  /** Code → the place's official name, as of the registry's date or its last use. */
  nameOf: Map<string, Name[]>
  /**
   * Code → its parents' codes, nearest first, for each use of it: a ward's
   * city, then its prefecture; a code given out again may sit elsewhere.
   */
  ancestorsOf: Map<string, string[][]>
}

export interface Registry {
  /**
   * The rules' version and each enabled pack's, which a profile records so a
   * change of any of them can find the inferences to rebuild.
   */
  state: string
  schemes: IndexedScheme[]
  schemeById: Map<string, IndexedScheme>
  /**
   * The span of the codes written in digits alone, as numbers; null where no
   * scheme has any. An integer column outside it holds counts or amounts, and
   * need not be listed to know it names no code.
   */
  integerRange: { min: number; max: number } | null
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/**
 * The registry of the packs a site has enabled. No pack is enabled by default:
 * which country's codes a site reads is the site's setting, not the core's.
 *
 * @param today - the day coverage counts entries on, for tests
 */
export function createRegistry(
  packs: Pack[],
  today: IsoDate = new Date().toISOString().slice(0, 10)
): Registry {
  const ids = packs.map((p) => p.id)
  if (new Set(ids).size !== ids.length) throw new Error(`Pack enabled twice: ${ids.join(', ')}`)
  const versions = [...packs]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((p) => `${p.id}@${p.version}`)
  const digits = packs.flatMap((p) =>
    p.schemes.flatMap((s) => s.codes.flatMap((e) => (/^\d+$/.test(e.code) ? [Number(e.code)] : [])))
  )
  const schemes = packs.flatMap((pack) =>
    pack.schemes.map((def) => indexScheme(pack.id, def, today))
  )
  return {
    state: [`rules@${RULES_VERSION}`, ...versions].join(';'),
    schemes,
    schemeById: new Map(schemes.map((s) => [s.def.id, s])),
    integerRange:
      digits.length === 0
        ? null
        : {
            min: digits.reduce((a, b) => Math.min(a, b)),
            max: digits.reduce((a, b) => Math.max(a, b)),
          },
  }
}

function indexScheme(pack: string, def: SchemeDefinition, today: IsoDate): IndexedScheme {
  const repIds = def.representations.map((r) => r.id)
  if (new Set(repIds).size !== repIds.length) {
    throw new Error(`Representation named twice in ${def.id}: ${repIds.join(', ')}`)
  }
  const entries = new Map<string, CodeEntry[]>()
  for (const entry of def.codes) push(entries, entry.code, entry)

  const byCode = new Map<string, Hit>()
  for (const [code, list] of entries) {
    byCode.set(fold(def.codeFolding, code), { code, level: list[0].level, spans: union(list) })
  }

  const nameReps = def.representations.filter((r): r is NameRepresentation => r.kind === 'name')
  // One index of names serves the scheme, and a match is the same for each of
  // its name representations: a second, in another language, would be matched
  // by the first's names. Until each has an index of its own, a scheme has one
  if (nameReps.length > 1) {
    throw new Error(`More than one name representation in ${def.id}: one index serves them all`)
  }
  // Only names in the language it reads: a table's English or kana names are
  // not what a column of names is matched against until a representation does
  const lang = nameReps[0]?.lang
  const langs = lang === undefined ? null : new Set([lang])
  const named = new Map<string, Hit[]>()
  // A group's names stand for no area in a column of names: matched only in a
  // pair with the group's code, as a total is
  const groupNames = new Set<string>()
  const index = (entry: CodeEntry, key: string, hit: Hit) =>
    isGroup(entry) ? groupNames.add(key) : push(named, key, hit)
  for (const entry of def.codes) {
    const chains = ancestorChains(entry, entries)
    for (const name of entry.names) {
      if (langs && !langs.has(name.lang)) continue
      const spans = intersect([entry], [name])
      if (spans.length === 0) continue
      index(entry, foldName(def, name.text), { code: entry.code, level: entry.level, spans })
      for (const { qualified } of nameReps) {
        if (!qualified) continue
        for (const { chain, spans: pathSpans } of chains) {
          // Every name each ancestor had, so a prefecture renamed still qualifies
          // under its old name, and only while both names were in use
          for (const parents of namings(chain, name.lang)) {
            const both = parents.reduce(
              (acc, p) => intersect(acc, [p]),
              intersect(spans, pathSpans)
            )
            if (both.length === 0) continue
            const texts = parents.map((p) => p.text)
            const parts =
              qualified.order === 'parent-first'
                ? [...texts, name.text]
                : [name.text, ...texts.reverse()]
            index(entry, foldName(def, parts.join(qualified.separator)), {
              code: entry.code,
              level: entry.level,
              spans: both,
            })
          }
        }
      }
    }
  }
  const byName = new Map<string, NameIndexEntry>()
  for (const [key, hits] of named) byName.set(key, resolve(hits, entries, today))
  const placeOfCode = new Map<string, { code: string; codes: string[] }>()
  for (const entry of byName.values()) {
    if ('ambiguous' in entry || entry.codes.length < 2) continue
    const place = { code: entry.hit.code, codes: entry.codes }
    for (const code of entry.codes) placeOfCode.set(code, place)
  }

  const ancestorsOf = new Map<string, string[][]>()
  for (const [code, list] of entries) {
    const paths = list.flatMap((entry) => ancestorPaths(entry, entries))
    const codes = paths.map((path) => path.map((e) => e.code).reverse())
    ancestorsOf.set(code, [...new Map(codes.map((up) => [up.join(), up])).values()])
  }

  const validNow = new Map<Level, number>()
  for (const entry of def.codes) {
    const { level } = entry
    if (!isGroup(entry) && isValidOn(entry, today)) {
      validNow.set(level!, (validNow.get(level!) ?? 0) + 1)
    }
  }

  // Each code's official names as of today, or as of its last use for one retired
  const nameOf = new Map<string, Name[]>()
  for (const [code, list] of entries) {
    const entry = list.find((e) => isValidOn(e, today)) ?? list[list.length - 1]
    const names = entry.names.filter((n) => n.kind === 'official')
    const current = names.filter((n) => isValidOn(n, today))
    nameOf.set(code, current.length > 0 ? current : names)
  }

  return {
    pack,
    def,
    byCode,
    byName,
    placeOfCode,
    codeReps: def.representations
      .filter((r): r is CodeRepresentation => r.kind === 'code')
      .map((rep) => ({ rep, whole: new RegExp(`^(?:${rep.pattern})$`) })),
    nameReps,
    notAreas: new Set([...(def.notAreas ?? []).map((v) => foldName(def, v)), ...groupNames]),
    notAreaPattern: def.notAreaPatterns?.length
      ? new RegExp(`^(?:${def.notAreaPatterns.join('|')})$`)
      : null,
    validNow,
    ancestorsOf,
    nameOf,
  }
}

/**
 * The place a name stands for. Several codes are one place when they took
 * turns under one parent — `浜松市`, whose code changed when it became a
 * designated city — and the name is then the code valid today, across every
 * span the name was in use: a 2005 table writing 浜松市 is not from 2007.
 * Otherwise they are several places (`府中市` in Tokyo and in Hiroshima, and
 * `大和町` in Miyagi and in Saga, one of them retired), which a value cannot
 * pick between.
 */
function resolve(hits: Hit[], entries: Map<string, CodeEntry[]>, today: IsoDate): NameIndexEntry {
  const perCode = new Map<string, Hit>()
  for (const h of hits) {
    const seen = perCode.get(h.code)
    perCode.set(h.code, seen ? { ...h, spans: union([...seen.spans, ...h.spans]) } : h)
  }
  const codes = [...perCode.values()]
  if (codes.length === 1) return { hit: codes[0], codes: [codes[0].code] }

  const parents = new Set(codes.map((h) => entries.get(h.code)?.[0]?.parent))
  const inTurn = codes.every((a, i) =>
    codes.every((b, j) => i === j || intersect(a.spans, b.spans).length === 0)
  )
  const current = codes.filter((h) => h.spans.some((p) => isValidOn(p, today)))
  // The places it may be, for a code on the same row to pick between
  if (parents.size !== 1 || !inTurn || current.length !== 1) return { ambiguous: true, hits: codes }
  const [{ code, level }] = current
  return {
    hit: { code, level, spans: union(codes.flatMap((h) => h.spans)) },
    codes: codes.map((h) => h.code),
  }
}

/**
 * Every way up from an entry, top first: each step to the parent entries whose
 * period meets the child's. A parent code retired and given out again is two
 * entries, which may sit under different grandparents, and a parent that moved
 * while the child was in it led up both ways in turn.
 */
function ancestorPaths(entry: CodeEntry, entries: Map<string, CodeEntry[]>): CodeEntry[][] {
  const paths: CodeEntry[][] = []
  const walk = (child: CodeEntry, path: CodeEntry[]) => {
    const parents = (child.parent ? (entries.get(child.parent) ?? []) : []).filter(
      (p) => !path.includes(p) && overlap(p, child) !== null
    )
    if (parents.length === 0) paths.push(path)
    for (const p of parents) walk(p, [p, ...path])
  }
  walk(entry, [])
  // Each step meeting its child is not the whole way meeting at once: a ward
  // made after its town's region was gone was never in that region
  return paths.filter(
    (path) => path.reduce<Period[]>((acc, e) => intersect(acc, [e]), [entry]).length > 0
  )
}

/**
 * The ancestors a name can be written with, top first: each one alone and each
 * run of them — `北海道`, `札幌市` and `北海道 札幌市` for a ward of Sapporo —
 * along each of its `ancestorPaths`.
 */
function ancestorChains(
  entry: CodeEntry,
  entries: Map<string, CodeEntry[]>
): { chain: CodeEntry[]; spans: Period[] }[] {
  const paths = ancestorPaths(entry, entries)
  // Every subsequence of each path in order: few, since schemes are a handful
  // of levels deep and codes are seldom reused. A subsequence keeps the span of
  // its whole path, so an ancestor left out of the name still bounds it — the
  // city's own county, when the city changed counties
  const chains = new Map<string, { chain: CodeEntry[]; spans: Period[] }>()
  for (const path of paths) {
    const spans = path.reduce<Period[]>((acc, e) => intersect(acc, [e]), [entry])
    for (const chain of path.reduce<CodeEntry[][]>(
      (subs, a) => [...subs, ...subs.map((s) => [...s, a])],
      [[]]
    )) {
      if (chain.length === 0) continue
      const key = chain.map(entryKey).join('|')
      const seen = chains.get(key)
      chains.set(key, { chain, spans: seen ? union([...seen.spans, ...spans]) : spans })
    }
  }
  return [...chains.values()]
}

/** One entry's identity among the reuses of its code. */
const entryKey = (e: CodeEntry) => `${e.code}@${e.validFrom ?? ''}`

/** Each way the chain's names could be written together: every official name of each, with its span. */
function namings(chain: CodeEntry[], lang: string): Name[][] {
  return chain.reduce<Name[][]>(
    (combos, e) => {
      const names = e.names
        .filter((n) => n.kind === 'official' && n.lang === lang)
        .flatMap((n) => intersect([e], [n]).map((span) => ({ ...n, ...span })))
      return combos.flatMap((c) => names.map((n) => [...c, n]))
    },
    [[]]
  )
}

/**
 * The code a value already folded by the scheme stands for in `rep`, as the
 * table's folded key, or null when it is not one.
 */
export function canonicalCode(
  scheme: IndexedScheme,
  { rep, whole }: { rep: CodeRepresentation; whole: RegExp },
  folded: string
): string | null {
  if (!whole.test(folded)) return null
  const padded = rep.padEnd === undefined ? folded : folded.padEnd(rep.padEnd, '0')
  if (rep.toCanonical === undefined) return padded
  const code = TRANSFORMS[rep.toCanonical].apply(scheme.def.checkDigit, padded)
  return code === null ? null : fold(scheme.def.codeFolding, code)
}

/** Whether a folded value stands for no area — a total, or a group of areas. */
export function isNotArea(scheme: IndexedScheme, folded: string): boolean {
  return scheme.notAreas.has(folded) || !!scheme.notAreaPattern?.test(folded)
}

/** The codes a name entry may stand for: its place's, under any code it went by, or each candidate's. */
export function codesOf(entry: NameIndexEntry): string[] {
  return 'ambiguous' in entry ? entry.hits.map((h) => h.code) : entry.codes
}

/** Whether the place coded `code` is the one coded `outer`, or lies in it. */
export function liesIn(scheme: IndexedScheme, code: string, outer: string): boolean {
  return code === outer || (scheme.ancestorsOf.get(code) ?? []).some((up) => up.includes(outer))
}

/**
 * A place's canonical code from however a request writes it — `13` or `130001`
 * for Tokyo — or null where no enabled scheme has it.
 */
export function canonicalPlace(registry: Registry, value: string): string | null {
  for (const scheme of registry.schemes) {
    const folded = fold(scheme.def.codeFolding, value)
    const direct = scheme.byCode.get(folded)
    if (direct) return direct.code
    for (const cr of scheme.codeReps) {
      const key = canonicalCode(scheme, cr, folded)
      const hit = key === null ? undefined : scheme.byCode.get(key)
      if (hit) return hit.code
    }
  }
  return null
}

/**
 * What a request's place stands for: one place by the code valid today — and
 * every code it went by, as tables are indexed by the code they write
 * (`浜松市` is `221309` and, before 2007, `222020`) — or several places a name
 * cannot tell between.
 */
export type PlaceLookup = { code: string; codes: string[] } | { candidates: string[] }

/**
 * The place a request names, by code however written (`13`, `130001`) or by
 * name (`東京都`, `東京都中央区`): null where no pack knows it. A name several
 * places share (`中央区`) gives their codes, for the caller to choose from.
 */
export function lookUpPlace(registry: Registry, value: string): PlaceLookup | null {
  const code = canonicalPlace(registry, value)
  if (code) {
    for (const scheme of registry.schemes) {
      const place = scheme.placeOfCode.get(code)
      if (place) return place
    }
    return { code, codes: [code] }
  }
  for (const scheme of registry.schemes) {
    const entry = scheme.byName.get(foldName(scheme.def, value))
    if (!entry) continue
    if ('ambiguous' in entry) return { candidates: [...new Set(codesOf(entry))] }
    return { code: entry.hit.code, codes: entry.codes }
  }
  return null
}

/** A place's official name in `lang`, or in any language where none is in it. */
export function placeName(registry: Registry, code: string, lang = 'ja'): string | undefined {
  for (const scheme of registry.schemes) {
    const names = scheme.nameOf.get(code)
    if (names?.length) return (names.find((n) => n.lang === lang) ?? names[0]).text
  }
  return undefined
}

/** The top-level places a place lies in; the place itself where it is top-level. */
export function placeRoots(registry: Registry, code: string): string[] {
  for (const scheme of registry.schemes) {
    const paths = scheme.ancestorsOf.get(code)
    if (!paths) continue
    const tops = [...new Set(paths.flatMap((up) => up.slice(-1)))]
    return tops.length > 0 ? tops : [code]
  }
  return []
}

/** Whether a value written in `rep` carries the digit that checks it. */
export function carriesCheckDigit(scheme: IndexedScheme, rep: CodeRepresentation): boolean {
  return (
    scheme.def.checkDigit !== undefined &&
    (rep.toCanonical === undefined || TRANSFORMS[rep.toCanonical].carriesCheckDigit)
  )
}
