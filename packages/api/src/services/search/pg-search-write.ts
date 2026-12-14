/**
 * Writes of the metadata's terms to PostgreSQL's search tables, alongside the
 * OpenSearch documents the sync writes (ADR-061 stage 1;
 * docs/specs/jp/phase-search-postgresql.md §4.2, §4.3, §5.1, §5.3).
 *
 * Built from the very documents the sync sends to OpenSearch, in the same
 * transaction that clears their marks, so both indexes reflect a write at the
 * same moment.
 */

import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm'
import {
  packageSearch,
  packageTable,
  profileVocabularies,
  resource,
  resourcePipeline,
  termIds,
  type Database,
  type Transaction,
} from '@kukan/db'
import { extrasPairs, type DatasetDoc, type ResourceDoc } from '@kukan/search-adapter'
import {
  createLogger,
  pgSearchParallelSchema,
  vocabularySearchFields,
  type Logger,
} from '@kukan/shared'
import { ANALYZER_VERSION, createAnalyzer, type Analyze } from '@kukan/text-analysis'
import { lockedInIdOrder } from './doc-marks'
import { indexedResource } from './resource-docs'

/** What a sync writes the search tables with: the analyser, and the pool the dictionary is added through */
export interface PgSearchWrites {
  db: Database
  analyze: Analyze
  log: Logger
}

let analyzer: Promise<Analyze> | undefined

/** Whether this site writes PostgreSQL's search tables beside OpenSearch (spec §2) */
export function pgSearchEnabled(): boolean {
  return pgSearchParallelSchema.parse(process.env.PG_SEARCH_PARALLEL)
}

/**
 * The writes' tools on a site that asked for them, else null. A failed build
 * of the analyser leaves the sync to go on without these writes.
 */
export async function pgSearchWrites(db: Database, given?: Logger): Promise<PgSearchWrites | null> {
  if (!pgSearchEnabled()) return null
  const log = given ?? createLogger({ name: 'pg-search' })
  analyzer ??= createAnalyzer()
  try {
    return { db, analyze: await analyzer, log }
  } catch (err) {
    analyzer = undefined
    log.error({ err }, 'PostgreSQL search tables: the analyser failed to build; not written')
    return null
  }
}

// Field numbers within each array (spec §4.2). Weights live with the query (pg/query-terms.ts).
export const DATASET_FIELDS = { title: 0, name: 1, notes: 2, tags: 3 } as const
export const RESOURCE_FIELDS = {
  name: 0,
  description: 1,
  section: 2,
  summary: 3,
  columns: 4,
} as const
/** The fields each array holds, for the statistics counted per field */
export const DATASET_FIELD_COUNT = Object.keys(DATASET_FIELDS).length
export const RESOURCE_FIELD_COUNT = Object.keys(RESOURCE_FIELDS).length
/** The statistics number of a resource's field 0; datasets' fields keep their own (spec §4.2) */
export const RESOURCE_STATS_FIELD_BASE = 8

/** The ceiling of the int2 columns (tf, per-field length) */
export const INT2_MAX = 32_767

/** One field's terms, and the length BM25 normalises it by */
interface FieldTerms {
  field: number
  terms: string[]
  length: number
}

/** Terms as the columns hold them: `term ID × 8 + field` ascending, counts, each field's length */
interface EncodedTerms {
  terms: number[]
  tfs: number[]
  dl: number[]
}

const analysed = (analyze: Analyze, field: number, texts: (string | undefined)[]): FieldTerms => {
  let length = 0
  const terms: string[] = []
  for (const text of texts) {
    if (!text) continue
    const a = analyze(text, 'index')
    terms.push(...a.terms)
    length += a.length
  }
  return { field, terms, length }
}

function datasetFields(analyze: Analyze, doc: DatasetDoc): FieldTerms[] {
  const tags = doc.tags ?? []
  return [
    analysed(analyze, DATASET_FIELDS.title, [doc.title]),
    analysed(analyze, DATASET_FIELDS.name, [doc.name]),
    analysed(analyze, DATASET_FIELDS.notes, [doc.notes]),
    // Not analysed: a tag is one term, as OpenSearch's keyword field (spec §4.2)
    { field: DATASET_FIELDS.tags, terms: tags, length: tags.length },
  ]
}

function resourceFields(analyze: Analyze, doc: ResourceDoc): FieldTerms[] {
  return [
    analysed(analyze, RESOURCE_FIELDS.name, [doc.name]),
    analysed(analyze, RESOURCE_FIELDS.description, [doc.description]),
    analysed(analyze, RESOURCE_FIELDS.section, [doc.section]),
    analysed(analyze, RESOURCE_FIELDS.summary, [doc.summary]),
    analysed(analyze, RESOURCE_FIELDS.columns, doc.columns ?? []),
  ]
}

/** Every document's fields as term IDs: one trip to the dictionary for the lot */
/** A term in a field, as the fielded arrays hold it: up to 8 fields */
export const termKey = (termId: number, field: number) => termId * 8 + field
/** The term of a key `termKey` made */
export const termOfKey = (key: number) => key >> 3

async function encodeAll(db: Database, docs: FieldTerms[][]): Promise<EncodedTerms[]> {
  const ids = await termIds(
    db,
    docs.flatMap((fields) => fields.flatMap((f) => f.terms))
  )
  return docs.map((fields) => {
    const tf = new Map<number, number>()
    for (const f of fields) {
      for (const t of f.terms) {
        const id = ids.get(t)
        if (id === undefined) continue
        const key = termKey(id, f.field)
        tf.set(key, (tf.get(key) ?? 0) + 1)
      }
    }
    const terms = [...tf.keys()].sort((a, b) => a - b)
    return {
      terms,
      tfs: terms.map((k) => Math.min(tf.get(k)!, INT2_MAX)),
      dl: fields.map((f) => Math.min(f.length, INT2_MAX)),
    }
  })
}

/**
 * Run `write` in a savepoint, and log rather than throw what it raises. Stage 1
 * compares the two indexes; a fault on this side must not hold back the marks
 * of the documents OpenSearch has taken. What it missed, the rebuild puts
 * right (spec §6.3).
 */
async function alongside(
  tx: Transaction,
  pg: PgSearchWrites,
  what: string,
  write: (sp: Transaction) => Promise<void>
): Promise<void> {
  try {
    await tx.transaction(write)
  } catch (err) {
    pg.log.error({ err }, `PostgreSQL search tables: ${what} failed; a rebuild puts it right`)
  }
}

/**
 * The resources' metadata terms on their rows, then the datasets' layer-1 rows
 * gathered again — for `gone` too, the resources whose documents the sync
 * removed. `regather: false` is for the metadata rebuild, whose dataset pass
 * right after gathers each dataset once.
 */
export async function writeResourceTerms(
  tx: Transaction,
  pg: PgSearchWrites,
  written: ResourceDoc[],
  gone: { packageId: string }[],
  { regather: gather = true }: { regather?: boolean } = {}
): Promise<void> {
  if (written.length === 0 && gone.length === 0) return
  await alongside(tx, pg, 'resource terms', async (sp) => {
    if (written.length > 0) {
      const encoded = await encodeAll(
        pg.db,
        written.map((d) => resourceFields(pg.analyze, d))
      )
      const rows = written.map((d, i) => ({ id: d.id, ...encoded[i] }))
      await lockedInIdOrder(
        sp,
        resource,
        inArray(
          resource.id,
          rows.map((r) => r.id)
        )
      )
      await sp.execute(sql`
        UPDATE resource r SET search_terms = v.terms, search_tfs = v.tfs, search_dl = v.dl,
          search_analyzer_version = ${ANALYZER_VERSION}
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS v(id uuid, terms int[], tfs int2[], dl int2[])
        WHERE r.id = v.id`)
    }
    if (gather)
      await regather(
        sp,
        [...written, ...gone].map((d) => d.packageId)
      )
  })
}

/** The datasets' rows in layer 1, written whole and then gathered */
export async function writePackageSearch(
  tx: Transaction,
  pg: PgSearchWrites,
  docs: DatasetDoc[]
): Promise<void> {
  if (docs.length === 0) return
  await alongside(tx, pg, 'dataset terms', async (sp) => {
    const encoded = await encodeAll(
      pg.db,
      docs.map((d) => datasetFields(pg.analyze, d))
    )
    const rows = docs
      .map((d, i) => ({
        packageId: d.id,
        metaTerms: encoded[i].terms,
        metaTfs: encoded[i].tfs,
        metaDl: encoded[i].dl,
        tags: d.tags ?? [],
        name: d.name,
        organization: d.organization ?? null,
        ownerOrgId: d.owner_org_id ?? null,
        creatorUserId: d.creator_user_id ?? null,
        licenseId: d.license_id ?? null,
        groups: d.groups ?? [],
        extrasPairs: extrasPairs(d.extras),
        private: d.private ?? false,
        state: 'active',
        created: d.created ? new Date(d.created) : null,
        updated: d.updated ? new Date(d.updated) : null,
        analyzerVersion: ANALYZER_VERSION,
      }))
      // In key order, so two writers of overlapping datasets lock alike
      .sort((a, b) => (a.packageId < b.packageId ? -1 : 1))
    const columns = getTableColumns(packageSearch)
    const written = Object.fromEntries(
      Object.keys(rows[0])
        .filter((k) => k !== 'packageId')
        .map((k) => [k, sql.raw(`excluded.${columns[k as keyof typeof columns].name}`)])
    )
    await sp
      .insert(packageSearch)
      .values(rows.map((r) => ({ ...r, ...EMPTY_GATHERED })))
      .onConflictDoUpdate({ target: packageSearch.packageId, set: written })
    await regather(
      sp,
      rows.map((r) => r.packageId)
    )
  })
}

/** What a new row holds until {@link regather} fills it */
const EMPTY_GATHERED = {
  termSet: [],
  formats: [],
  resourceExtrasPairs: [],
  vocabMeanings: [],
  areaRoots: [],
  areaPlaces: [],
}

/**
 * Gather again what layer 1 holds of each dataset's resources and sections:
 * `term_set` and the union columns (spec §4.3). The rows are locked first and
 * gathered in later statements, which read a snapshot taken after the lock: in
 * one `UPDATE … SET term_set = (SELECT …)`, a writer that waited for the row
 * would gather from the snapshot it started with and drop the other's terms.
 * A dataset with no row yet is skipped; the write that creates it gathers.
 */
export async function regather(tx: Transaction, packageIds: string[]): Promise<void> {
  if (packageIds.length === 0) return
  const locked = await tx
    .select({ id: packageSearch.packageId })
    .from(packageSearch)
    .where(inArray(packageSearch.packageId, [...new Set(packageIds)]))
    .orderBy(packageSearch.packageId)
    .for('update')
  if (locked.length === 0) return
  const ids = locked.map((r) => r.id)
  const present = sql.param(ids)

  await tx.execute(sql`
    UPDATE package_search ps SET term_set = COALESCE(g.term_set, '{}')
    FROM unnest(${present}::uuid[]) AS d(package_id)
    LEFT JOIN (
      SELECT package_id, array_agg(DISTINCT t ORDER BY t) AS term_set FROM (
        SELECT ps2.package_id, m.t >> 3 AS t FROM package_search ps2, unnest(ps2.meta_terms) m(t)
          WHERE ps2.package_id = ANY(${present}::uuid[]) AND m.t & 7 <> ${DATASET_FIELDS.tags}
        UNION ALL
        SELECT r.package_id, s.t >> 3 FROM resource r, unnest(r.search_terms) s(t)
          WHERE r.package_id = ANY(${present}::uuid[]) AND r.state = 'active'
        UNION ALL
        SELECT cu.package_id, u.t FROM content_unit cu
          JOIN resource r ON r.id = cu.resource_id AND r.state = 'active', unnest(cu.terms) u(t)
          WHERE cu.package_id = ANY(${present}::uuid[])
      ) all_terms GROUP BY package_id
    ) g ON g.package_id = d.package_id
    WHERE ps.package_id = d.package_id`)

  // The union columns as the resources' OpenSearch documents carry them
  const resources = await tx
    .select({
      packageId: resource.packageId,
      format: resource.format,
      extras: resource.extras,
      vocabularies: profileVocabularies(resourcePipeline.profile),
    })
    .from(resource)
    .innerJoin(packageTable, eq(packageTable.id, resource.packageId))
    .leftJoin(resourcePipeline, eq(resourcePipeline.resourceId, resource.id))
    .where(and(indexedResource(), inArray(resource.packageId, ids)))
  const unions = new Map(ids.map((id) => [id, emptyUnion()]))
  for (const r of resources) {
    const u = unions.get(r.packageId)!
    const vocab = vocabularySearchFields(r.vocabularies)
    // Upper-cased, as OpenSearch's `format_upper` normaliser holds it
    if (r.format) u.formats.add(r.format.toUpperCase())
    for (const p of extrasPairs(r.extras)) u.resourceExtrasPairs.add(p)
    for (const m of vocab.vocab_meanings ?? []) u.vocabMeanings.add(m)
    for (const a of vocab.area_roots ?? []) u.areaRoots.add(a)
    for (const p of vocab.area_places ?? []) u.areaPlaces.add(p)
  }
  const rows = [...unions].map(([packageId, u]) => ({
    package_id: packageId,
    formats: [...u.formats].sort(),
    resource_extras_pairs: [...u.resourceExtrasPairs].sort(),
    vocab_meanings: [...u.vocabMeanings].sort(),
    area_roots: [...u.areaRoots].sort(),
    area_places: [...u.areaPlaces].sort(),
  }))
  await tx.execute(sql`
    UPDATE package_search ps SET formats = v.formats,
      resource_extras_pairs = v.resource_extras_pairs, vocab_meanings = v.vocab_meanings,
      area_roots = v.area_roots, area_places = v.area_places
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(package_id uuid,
      formats text[], resource_extras_pairs text[], vocab_meanings text[], area_roots text[],
      area_places text[])
    WHERE ps.package_id = v.package_id`)
}

const emptyUnion = () => ({
  formats: new Set<string>(),
  resourceExtrasPairs: new Set<string>(),
  vocabMeanings: new Set<string>(),
  areaRoots: new Set<string>(),
  areaPlaces: new Set<string>(),
})

/**
 * What the search tables hold of the datasets the sync removed from
 * OpenSearch (spec §5.3). Their resources' purge takes the rest with it.
 */
export async function removePackageSearch(
  tx: Transaction,
  pg: PgSearchWrites,
  packageIds: string[]
): Promise<void> {
  if (packageIds.length === 0) return
  await alongside(tx, pg, 'dataset removal', (sp) => dropPackages(sp, packageIds))
}

async function dropPackages(q: Database | Transaction, packageIds: string[]): Promise<void> {
  const ids = sql.param(packageIds)
  await q.execute(sql`DELETE FROM unit_term_top WHERE resource_id IN
    (SELECT id FROM resource WHERE package_id = ANY(${ids}::uuid[]))`)
  await q.execute(sql`DELETE FROM content_unit WHERE package_id = ANY(${ids}::uuid[])`)
  await q.execute(sql`DELETE FROM package_search WHERE package_id = ANY(${ids}::uuid[])`)
}

/**
 * The rows of every dataset no longer live, for the metadata rebuild's sweep:
 * one the sync missed (a write that failed here) has nothing else to remove it.
 */
export async function pruneInactivePackageSearch(pg: PgSearchWrites): Promise<void> {
  try {
    const { rows } = await pg.db.execute<{ package_id: string }>(sql`
      SELECT ps.package_id FROM package_search ps
      LEFT JOIN package p ON p.id = ps.package_id AND p.state = 'active'
      WHERE p.id IS NULL`)
    if (rows.length > 0) {
      await dropPackages(
        pg.db,
        rows.map((r) => r.package_id)
      )
    }
  } catch (err) {
    pg.log.error({ err }, 'PostgreSQL search tables: removing dead datasets failed')
  }
}
