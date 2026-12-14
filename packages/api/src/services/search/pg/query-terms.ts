/**
 * A query as PostgreSQL's keyword search reads it: its terms as dictionary
 * IDs, and each term's weight per field from the statistics (ADR-061 §決定 3;
 * docs/specs/jp/phase-search-postgresql.md §4.2, §7.1).
 */

import { knownTermIds, searchFieldStats, searchTermDf, type Database } from '@kukan/db'
import { queryTerms } from '@kukan/search-adapter'
import { BM25_K1, CONTENT_UNIT_STATS_FIELD } from '@kukan/shared'
import type { Analyze } from '@kukan/text-analysis'
import { inArray } from 'drizzle-orm'
import {
  DATASET_FIELDS,
  RESOURCE_FIELDS,
  RESOURCE_STATS_FIELD_BASE,
  termKey,
} from '../pg-search-write'

/** The weights of today's `cross_fields` (`opensearch.ts`'s `packageMatch`), by field number */
const DATASET_BOOSTS: [field: number, boost: number][] = [
  [DATASET_FIELDS.title, 3],
  [DATASET_FIELDS.name, 2],
  [DATASET_FIELDS.notes, 1],
]
/** `resourceMatch`'s */
const RESOURCE_BOOSTS: [field: number, boost: number][] = [
  [RESOURCE_FIELDS.name, 3],
  [RESOURCE_FIELDS.description, 2],
  [RESOURCE_FIELDS.section, 1],
  [RESOURCE_FIELDS.summary, 1],
  [RESOURCE_FIELDS.columns, 2],
]

/** One term in one field of a fielded array: what a match there is worth before its tf */
export interface FieldWeight {
  /** `term ID × 8 + field`, as the array holds it */
  key: number
  /** The field's place in the lengths array */
  field: number
  /** Which term of the query: a term scores its best field only */
  slot: number
  /** boost × idf */
  weight: number
  avgdl: number
}

export interface PgQuery {
  /** The metadata terms a dataset must hold; null where none can: one is not in the dictionary, or the analysis left none */
  metaIds: number[] | null
  /** q's words (`queryTerms`) with their metadata terms: null for one with a term no dataset holds */
  words: { word: string; ids: number[] | null }[]
  /** Each word's slots in the fielded weights, for the words all of whose terms have one: what scores once relaxed */
  wordSlots: number[][]
  /** q whole as a tag, a match by itself; its score is idf / (1 + k1), a keyword field having no norms */
  tag: { lexeme: string; score: number }
  dataset: FieldWeight[]
  resource: FieldWeight[]
  /** The text's terms, their idf and df; unknown terms score nothing and are left out */
  content: { ids: number[]; weights: number[]; dfs: number[]; avgdl: number; units: number }
  /** Whether a unit could hold every text term: none unknown */
  contentComplete: boolean
  /** Datasets in layer 1 with a title, as last counted: what the sections per dataset are estimated over */
  datasets: number
}

/** Lucene's BM25 idf, over the rows that have the field */
function idf(n: number, df: number): number {
  const d = Math.min(df, n)
  return Math.log(1 + (n - d + 0.5) / (d + 0.5))
}

/**
 * Analyse q, look its terms up, and weigh them. Nothing is added to the
 * dictionary: a term it lacks matches nothing (spec §4.1).
 */
export async function prepareQuery(db: Database, analyze: Analyze, q: string): Promise<PgQuery> {
  const text = q.trim()
  const metaTerms = unique(analyze(text, 'metadata-query').terms)
  // Sections are scored by the terms they hold, any of them (ADR-061 §決定 2):
  // a stop word, in nearly every section, would match them all. Today's content
  // query keeps stop words because its chunks need every term, which they pass.
  const contentTerms = metaTerms
  const wordTerms = queryTerms(text).map((word) => ({
    word,
    terms: unique(analyze(word, 'metadata-query').terms),
  }))
  const ids = await knownTermIds(db, [...metaTerms, ...wordTerms.flatMap((w) => w.terms), text])
  const idsOf = (terms: string[]) => terms.flatMap((t) => (ids.has(t) ? [ids.get(t)!] : []))
  const known = (terms: string[]) => {
    const found = idsOf(terms)
    return found.length === terms.length ? found : null
  }

  const allIds = [...new Set(ids.values())]
  const [fieldRows, dfRows] = await Promise.all([
    db.select().from(searchFieldStats),
    allIds.length
      ? db.select().from(searchTermDf).where(inArray(searchTermDf.termId, allIds))
      : Promise.resolve([]),
  ])
  const stats = new Map(fieldRows.map((r) => [r.field, r]))
  const dfOf = new Map(dfRows.map((r) => [`${r.termId}:${r.field}`, r.df]))
  const df = (term: number, field: number) => dfOf.get(`${term}:${field}`) ?? 0

  /** `cross_fields`: a term's df is its largest over the group's fields, and it scores its best field */
  const fielded = (terms: number[], boosts: [number, number][], statsBase: number): FieldWeight[] =>
    terms.flatMap((term, slot) => {
      const counted = boosts.filter(([f]) => stats.get(statsBase + f)?.avgdl)
      const blended = Math.max(0, ...counted.map(([f]) => df(term, statsBase + f)))
      return counted.map(([field, boost]) => {
        const s = stats.get(statsBase + field)!
        return {
          key: termKey(term, field),
          field,
          slot,
          weight: boost * idf(s.n, blended),
          avgdl: s.avgdl,
        }
      })
    })

  const metaKnown = idsOf(metaTerms)
  const tagId = ids.get(text)
  const tagStats = stats.get(DATASET_FIELDS.tags)
  const units = stats.get(CONTENT_UNIT_STATS_FIELD)
  const contentIds = idsOf(contentTerms)
  const contentDfs = contentIds.map((t) => df(t, CONTENT_UNIT_STATS_FIELD))

  return {
    // As OpenSearch's match: a query the analysis empties matches nothing
    metaIds: metaTerms.length && metaKnown.length === metaTerms.length ? metaKnown : null,
    words: wordTerms.map(({ word, terms }) => ({ word, ids: known(terms) })),
    wordSlots: wordTerms.flatMap(({ terms }) => {
      const slots = known(terms)?.map((id) => metaKnown.indexOf(id)) ?? []
      return slots.length && !slots.includes(-1) ? [slots] : []
    }),
    // Matched whatever the statistics say: a tag newer than the last count scores nothing until the next
    tag: {
      lexeme: text,
      score:
        tagId !== undefined && tagStats
          ? idf(tagStats.n, df(tagId, DATASET_FIELDS.tags)) / (1 + BM25_K1)
          : 0,
    },
    dataset: fielded(metaKnown, DATASET_BOOSTS, 0),
    resource: fielded(metaKnown, RESOURCE_BOOSTS, RESOURCE_STATS_FIELD_BASE),
    content: units?.avgdl
      ? {
          ids: contentIds,
          weights: contentDfs.map((d) => idf(units.n, d)),
          dfs: contentDfs,
          avgdl: units.avgdl,
          units: units.n,
        }
      : { ids: [], weights: [], dfs: [], avgdl: 1, units: 0 },
    contentComplete: contentIds.length === contentTerms.length,
    datasets: stats.get(DATASET_FIELDS.title)?.n ?? 0,
  }
}

function unique(terms: string[]): string[] {
  return [...new Set(terms)]
}
