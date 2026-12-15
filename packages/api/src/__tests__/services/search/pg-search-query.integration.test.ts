/**
 * Dataset search on PostgreSQL's search tables (ADR-061 stage 1; spec §7, §8.1).
 */
import { Readable } from 'node:stream'
import { zstdCompressSync } from 'node:zlib'
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import {
  organization,
  packageTable,
  packageTag,
  resource,
  tag,
  unitTermTop,
  contentUnit,
} from '@kukan/db'
import { NoOpAIAdapter, meterAI, type MeteredAI } from '@kukan/ai-adapter'
import { PostgresSearchAdapter } from '@kukan/search-adapter'
import {
  createLogger,
  problemTypeUri,
  type ContentUnitSource,
  type DocumentTextBlock,
  type TableProfileLine,
} from '@kukan/shared'
import type { StorageAdapter } from '@kukan/storage-adapter'
import type { Analyze } from '@kukan/text-analysis'
import { replaceContentUnits, type AnalysedUnit } from '../../../services/search/pg-content-units'
import { refreshSearchStats } from '../../../services/search/pg-search-stats'
import { pgSearchWrites } from '../../../services/search/pg-search-write'
import { rebuildMetadataTerms } from '../../../services/search/search-index'
import { pgSearch, type PgSearchDeps } from '../../../services/search/pg/search'
import {
  chooseRoute,
  filterClauses,
  inSearchTx,
  rankedCtes,
  termClause,
  FULL_SCORE_MAX_UNITS,
} from '../../../services/search/pg/keyword'
import { prepareQuery } from '../../../services/search/pg/query-terms'
import type { HybridSearchQuery } from '../../../services/search/hybrid-search'
import { getTestDb, cleanDatabase, closeTestDb } from '../../test-helpers/test-db'
import { createTestApp } from '../../test-helpers/test-app'
import { artifactOf } from '../../test-helpers/document-text'

const db = getTestDb()
const log = createLogger({ name: 'test', level: 'silent' })
const dbSearch = new PostgresSearchAdapter(db)
let analyze: Analyze

async function* each(units: AnalysedUnit[]) {
  yield* units
}

/** A section holding `terms` once each */
const unit = (...terms: string[]): AnalysedUnit => ({
  lineFrom: 0,
  charFrom: 0,
  lineTo: 0,
  charTo: 10,
  dl: terms.length,
  terms,
  tfs: terms.map(() => 1),
})

async function dataset(
  name: string,
  values: { title?: string; notes?: string; private?: boolean; ownerOrg?: string } = {}
): Promise<string> {
  const [pkg] = await db
    .insert(packageTable)
    .values({ name, title: values.title ?? name, state: 'active', ...values })
    .returning({ id: packageTable.id })
  return pkg.id
}

async function withResource(
  packageId: string,
  values: { name?: string; format?: string } = {},
  sections: AnalysedUnit[] = [],
  source: ContentUnitSource = 'document'
): Promise<string> {
  const [res] = await db
    .insert(resource)
    .values({ packageId, name: values.name ?? 'file', format: values.format ?? 'pdf' })
    .returning({ id: resource.id })
  if (sections.length)
    await replaceContentUnits(db, { resourceId: res.id, packageId, version: 1, source }, () =>
      each(sections)
    )
  return res.id
}

async function tagged(packageId: string, name: string) {
  const [t] = await db.insert(tag).values({ name }).returning({ id: tag.id })
  await db.insert(packageTag).values({ packageId, tagId: t.id })
}

/** Write the metadata's terms and count the statistics, as a rebuild ends */
async function index() {
  await rebuildMetadataTerms(db, log)
  await refreshSearchStats(db)
}

const deps = (ai: MeteredAI = meterAI(new NoOpAIAdapter(), () => {})): PgSearchDeps => ({
  db,
  dbSearch,
  ai,
  logger: log,
  analyze,
})

const search = (query: Partial<HybridSearchQuery> & { q: string }, ai?: MeteredAI) =>
  pgSearch(deps(ai), { filters: { excludePrivate: true }, ...query })
const ids = (result: { items: { id: string }[] }) => result.items.map((i) => i.id)

beforeEach(async () => {
  await cleanDatabase()
  vi.stubEnv('PG_SEARCH_PARALLEL', 'true')
  analyze ??= (await pgSearchWrites(db, log))!.analyze
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await closeTestDb()
})

describe('pgSearch', () => {
  it('needs every word somewhere in the dataset: its metadata, a resource or a section', async () => {
    const both = await dataset('both', { title: '観光統計' })
    await withResource(both, {}, [unit('宿泊')])
    const one = await dataset('one', { title: '観光統計' })
    await withResource(one, { name: '交通' })
    await index()

    const result = await search({ q: '観光 宿泊' })

    expect(ids(result)).toEqual([both])
    expect(result.total).toBe(1)
    expect(result.route).toBe('full')
    expect(result.semantic).toBe('off')
  })

  it('ranks a match in the title above one in the notes', async () => {
    const notes = await dataset('in-notes', { title: '年報', notes: '観光の資料' })
    const title = await dataset('in-title', { title: '観光', notes: '資料' })
    await index()

    expect(ids(await search({ q: '観光' }))).toEqual([title, notes])
  })

  it('scores metadata only where its fields hold every word, as one leg of today', async () => {
    // Holds 観光 in its title, 宿泊 in a section: matched, but its title adds nothing
    const split = await dataset('split', { title: '観光' })
    const partial = await withResource(split, { name: '宿泊の資料' }, [unit('宿泊')])
    const whole = await dataset('whole', { title: '年報' })
    await withResource(whole, {}, [unit('観光', '宿泊')])
    await index()

    const result = await search({ q: '観光 宿泊' })

    expect(ids(result)).toEqual([whole, split])
    // Nor is a resource whose metadata holds one word a metadata match
    expect(result.items[1].matchedResources?.map((r) => [r.id, r.matchSource])).toEqual([
      [partial, 'content'],
    ])
  })

  it('scores no section by a stop word, which nearly every section holds', async () => {
    const pkg = await dataset('pkg', { title: '観光' })
    await withResource(pkg, { name: '本文' }, [unit('する', 'いる')])
    const read = await withResource(pkg, { name: '別' }, [unit('観光', 'する')])
    await index()

    const [item] = (await search({ q: '観光している' })).items

    expect(item.matchedResources?.map((r) => [r.id, r.matchSource])).toEqual([[read, 'content']])
  })

  it('names the resources that matched, by metadata or by a section', async () => {
    const pkg = await dataset('pkg', { title: '統計' })
    const named = await withResource(pkg, { name: '宿泊者数' })
    const read = await withResource(pkg, { name: '本文' }, [unit('宿泊')])
    await withResource(pkg, { name: '別' })
    await index()

    const [item] = (await search({ q: '宿泊' })).items

    expect(item.matchedResources?.map((r) => [r.id, r.matchSource])).toEqual([
      [named, 'metadata'],
      [read, 'content'],
    ])
    expect(item.matchedResourcesCount).toEqual({ total: 2, atLeast: false })
  })

  it('calls a resource matched both ways a content match, and names it in a sorted search too', async () => {
    const pkg = await dataset('pkg', { title: '統計' })
    const both = await withResource(pkg, { name: '宿泊者数' }, [unit('宿泊')])
    await index()

    for (const query of [{ q: '宿泊' }, { q: '宿泊', sortBy: 'name' as const }]) {
      const [item] = (await search(query)).items
      expect(item.matchedResources?.map((r) => [r.id, r.matchSource])).toEqual([[both, 'content']])
    }
  })

  it('matches q whole as a tag, though no word of it is in the text', async () => {
    const pkg = await dataset('pkg', { title: '年報' })
    await tagged(pkg, 'オープンデータ')
    await dataset('other', { title: '月報' })
    await index()

    expect(ids(await search({ q: 'オープンデータ' }))).toEqual([pkg])
  })

  it('matches a tag added since the statistics were last counted', async () => {
    await dataset('other', { title: '月報' })
    await index()
    const pkg = await dataset('pkg', { title: '年報' })
    await tagged(pkg, '新しいタグ')
    await rebuildMetadataTerms(db, log)

    expect(ids(await search({ q: '新しいタグ' }))).toEqual([pkg])
  })

  it('finds nothing for a word the dictionary lacks, and relaxes when asked', async () => {
    const pkg = await dataset('pkg', { title: '観光' })
    await index()

    expect((await search({ q: '観光 ぬばたま' })).total).toBe(0)
    const relaxed = await search({ q: '観光 ぬばたま', relax: true })
    expect(ids(relaxed)).toEqual([pkg])
    expect(relaxed.minWords).toBe(1)
    expect(relaxed.items[0].missingWords).toEqual(['ぬばたま'])
  })

  it('scores each word alone once the words are relaxed, as today does', async () => {
    const sights = await dataset('sights', { title: '観光' })
    const named = await withResource(sights, { name: '観光の資料' })
    // Newer, so it would come first were neither scored
    const stays = await dataset('stays', { title: '宿泊' })
    await index()

    const relaxed = await search({ q: '観光 宿泊', relax: true })

    expect(relaxed.minWords).toBe(1)
    expect(ids(relaxed)).toEqual([sights, stays])
    expect(relaxed.items[0].matchedResources?.map((r) => [r.id, r.matchSource])).toEqual([
      [named, 'metadata'],
    ])
  })

  it('scores a relaxed word only where all of its terms are held, as today does', async () => {
    const pkg = await dataset('stays', { title: '宿泊' })
    await withResource(pkg, { name: '統計' })
    await index()

    const relaxed = await search({ q: '観光統計 宿泊', relax: true })

    expect(relaxed.minWords).toBe(1)
    expect(relaxed.items[0].missingWords).toEqual(['観光統計'])
    // 統計 is a part of 観光統計, which the resource does not hold whole
    expect(relaxed.items[0].matchedResources ?? []).toEqual([])
  })

  it('applies the filters and visibility, and counts the facets of the matched set', async () => {
    const [org] = await db
      .insert(organization)
      .values({ name: 'city' })
      .returning({ id: organization.id })
    const a = await dataset('a', { title: '観光', ownerOrg: org.id })
    await withResource(a, { format: 'csv' })
    await tagged(a, '旅行')
    const b = await dataset('b', { title: '観光' })
    await withResource(b, { format: 'pdf' })
    await dataset('hidden', { title: '観光', private: true })
    await index()

    const all = await search({ q: '観光', facets: true })
    expect(ids(all).sort()).toEqual([a, b].sort())
    expect(all.facets).toMatchObject({
      organizations: [{ name: 'city', count: 1 }],
      tags: [{ name: '旅行', count: 1 }],
      formats: [
        { name: 'CSV', count: 1 },
        { name: 'PDF', count: 1 },
      ],
    })
    const filtered = await search({
      q: '観光',
      filters: { excludePrivate: true, organizations: ['city'], formats: ['csv'] },
    })
    expect(ids(filtered)).toEqual([a])
  })

  it('lists without q in the order asked, scoring nothing', async () => {
    const first = await dataset('b-first', { title: 'x' })
    const second = await dataset('a-second', { title: 'y' })
    await index()

    const byName = await search({ q: '', sortBy: 'name', sortOrder: 'asc' })
    expect(ids(byName)).toEqual([second, first])
    expect(byName.route).toBeNull()
  })

  it('fuses the vector leg, naming the resource it found', async () => {
    const keyword = await dataset('keyword', { title: '観光' })
    const meaning = await dataset('meaning', { title: '旅行者の動向' })
    const res = await withResource(meaning, { name: '旅行' })
    await db
      .update(resource)
      .set({ embedding: [1, 0, 0], embeddingModel: 'test@3' })
      .where(eq(resource.id, res))
    await index()
    const ai = {
      getEmbeddingInfo: () => ({ model: 'test', dimensions: 3 }),
      embed: async () => [1, 0, 0],
    } as unknown as MeteredAI

    const result = await search({ q: '観光' }, ai)

    expect(result.semantic).toBe('applied')
    expect(ids(result).sort()).toEqual([keyword, meaning].sort())
    const semantic = result.items.find((i) => i.id === meaning)!
    expect(semantic.matchSource).toBe('semantic')
    expect(semantic.matchedResources?.[0]).toMatchObject({ id: res, matchSource: 'semantic' })
  })
})

describe('the candidates route', () => {
  it('scores layer 3 for a term with rows there, and every holder of a term without', async () => {
    // Every word in its title: first by metadata
    const top = await dataset('top', { title: '観光と宿泊の統計' })
    await withResource(top, {}, [unit('宿泊')])
    // Its section is not in layer 3 and lacks 観光: scored by its metadata alone
    const missed = await dataset('missed', { title: '観光統計' })
    await withResource(missed, {}, [unit('宿泊')])
    await index()
    const [topUnit] = await db
      .select({ id: contentUnit.id, resourceId: contentUnit.resourceId })
      .from(contentUnit)
      .where(eq(contentUnit.packageId, top))
    const { rows } = await db.execute<{ id: number }>(
      sql`SELECT id FROM search_term WHERE lexeme = '宿泊'`
    )
    // Layer 3 holds the term, with the first dataset's section only
    await db
      .insert(unitTermTop)
      .values({ termId: rows[0].id, unitId: topUnit.id, resourceId: topUnit.resourceId, impact: 1 })

    const q = await prepareQuery(db, analyze, '宿泊 観光')
    const where = sql.join([...filterClauses(undefined), termClause(q)], sql` AND `)
    const ranked = (route: 'full' | 'candidates', fullyScored?: number) =>
      inSearchTx(db, (tx) =>
        tx.execute<{ package_id: string; score: number }>(
          sql`WITH ${rankedCtes({ q: '宿泊 観光' }, where, q, route, undefined, fullyScored)} SELECT package_id, score FROM bm ORDER BY rk`
        )
      )

    const full = (await ranked('full')).rows
    const candidates = (await ranked('candidates', 0)).rows
    expect(full.map((r) => r.package_id).sort()).toEqual([top, missed].sort())
    expect(full.every((r) => r.score > 0)).toBe(true)
    // Both still match; only the section in layer 3 was scored
    expect(candidates.map((r) => r.package_id)).toEqual([top, missed])
    expect(candidates[0].score).toBe(full.find((r) => r.package_id === top)!.score)
    expect(candidates[1].score).toBeLessThan(candidates[0].score)

    // Among the top datasets by metadata, every section is scored: as the full route does
    const fullyScored = (await ranked('candidates')).rows
    expect(fullyScored).toEqual(full)
    // Past the top one, only the candidates count
    const firstOnly = (await ranked('candidates', 1)).rows
    expect(firstOnly.find((r) => r.package_id === missed)!.score).toBe(candidates[1].score)
  })

  it('is taken when the matched datasets hold too many sections to score each', () => {
    expect(chooseRoute(100, FULL_SCORE_MAX_UNITS / 100)).toBe('full')
    expect(chooseRoute(101, FULL_SCORE_MAX_UNITS / 100)).toBe('candidates')
  })
})

describe('GET /api/v1/packages?engine=', () => {
  it('answers from PostgreSQL, saying how and how long', async () => {
    const pkg = await dataset('pkg', { title: '観光' })
    await index()
    const app = createTestApp(db)

    const res = await app.request('/api/v1/packages?q=観光&engine=postgres')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((i: { id: string }) => i.id)).toEqual([pkg])
    expect(body).toMatchObject({ engine: 'postgres', route: 'full' })
    expect(typeof body.tookMs).toBe('number')
  })

  it('times OpenSearch the same way, with no route', async () => {
    const app = createTestApp(db)

    const body = await (await app.request('/api/v1/packages?q=x&engine=opensearch')).json()

    expect(body).toMatchObject({ engine: 'opensearch', route: null })
    expect(typeof body.tookMs).toBe('number')
  })

  it('is for a sysadmin, on a site that writes the tables, and not with my_org', async () => {
    const member = createTestApp(db, {
      user: { id: 'u', name: 'member', email: 'm@example.com', sysadmin: false },
    })
    const refused = await member.request('/api/v1/packages?q=x&engine=postgres')
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ type: problemTypeUri('sysadmin-required') })

    const app = createTestApp(db)
    expect((await app.request('/api/v1/packages?q=x&engine=postgres&my_org=true')).status).toBe(400)
    vi.stubEnv('PG_SEARCH_PARALLEL', 'false')
    expect((await app.request('/api/v1/packages?q=x&engine=postgres')).status).toBe(400)
  })

  it('leaves the answer without engine as it was', async () => {
    await dataset('pkg', { title: '観光' })
    const app = createTestApp(db, { search: dbSearch })

    const body = await (await app.request('/api/v1/packages?q=観光')).json()

    expect(body.items).toHaveLength(1)
    for (const key of ['engine', 'tookMs', 'route']) expect(body).not.toHaveProperty(key)
  })
})

describe('GET /api/v1/passages?engine=', () => {
  const report: DocumentTextBlock[] = [
    { loc: { page: 1 }, headings: ['目次'], text: '第1章 概要\n第2章 宿泊' },
    { loc: { page: 2 }, headings: ['第2章 宿泊'], text: '宿泊者数は増えている。\n観光客も多い。' },
  ]
  const profile: TableProfileLine[] = [
    { kind: 'value', column: '施設名', text: '温泉旅館', count: 2, row: 1 },
    { kind: 'value', column: '施設名', text: '民宿', count: 1, row: 3 },
    { kind: 'sentence', column: null, text: '露天風呂のある宿泊施設です。', count: 1, row: 1 },
  ]
  const objects: Record<string, () => Buffer> = {
    'k/report': () => artifactOf(report),
    'k/profile': () => zstdCompressSync(profile.map((l) => JSON.stringify(l) + '\n').join('')),
    // A line longer than a chunk, of which the chunk kept the head
    'k/long': () => Buffer.from(`${'a'.repeat(70_000)}宿泊\n宿泊の予約はこちら`),
    'k/page': () =>
      Buffer.from(
        '<html>\n<body>\n<p>観光の案内</p>\n\n<p>宿泊の予約はこちら</p>\n</body>\n</html>'
      ),
  }
  const storage = {
    download: async (key: string) => {
      const object = objects[key]
      if (!object) throw Object.assign(new Error(`no ${key}`), { name: 'NoSuchKey' })
      return Readable.from([object()])
    },
  } as unknown as StorageAdapter

  /** A dataset whose report has two sections, its text in `storage` */
  async function withReport(): Promise<string> {
    const pkg = await dataset('pkg', { title: '観光統計' })
    const res = await withResource(pkg, { name: '報告書' }, [
      {
        lineFrom: 0,
        charFrom: 0,
        lineTo: 0,
        charTo: 13,
        dl: 2,
        terms: ['概要', '宿泊'],
        tfs: [1, 1],
      },
      {
        lineFrom: 1,
        charFrom: 0,
        lineTo: 1,
        charTo: 19,
        dl: 3,
        terms: ['宿泊', '観光'],
        tfs: [2, 1],
      },
    ])
    const metadata = JSON.stringify({ documentTextKey: 'k/report', documentTextBytes: 100 })
    await db.execute(sql`
      INSERT INTO resource_pipeline (resource_id, status, metadata)
      VALUES (${res}, 'complete', ${metadata}::jsonb)`)
    await index()
    return res
  }

  it('cuts the sections PostgreSQL scored out of the text, best first', async () => {
    await withReport()
    const app = createTestApp(db, { storage })

    const response = await app.request(
      `/api/v1/passages?q=${encodeURIComponent('宿泊')}&engine=postgres`
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ engine: 'postgres', route: 'full', via: 'units' })
    expect(typeof body.tookMs).toBe('number')
    expect(
      body.passages.map((p: { text: string; first: object; words: string[] }) => [
        p.text,
        p.first,
        p.words,
      ])
    ).toEqual([
      ['宿泊者数は増えている。\n観光客も多い。', { page: 2 }, ['宿泊']],
      ['第1章 概要\n第2章 宿泊', { page: 1 }, ['宿泊']],
    ])
  })

  it('highlights each resource at its best section, its terms marked where the analyser finds them', async () => {
    const res = await withReport()
    const app = createTestApp(db, { storage })

    const response = await app.request('/api/v1/packages/highlights', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: '宿泊する観光客', engine: 'postgres', resources: [res] }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      [res]: '<mark>宿泊</mark>者数は増えている。\n<mark>観光客</mark>も多い。',
    })
  })

  it("highlights a table at its profile's section and a page at its text's, the lines read as the index made them", async () => {
    const pkg = await dataset('pkg', { title: '観光統計' })
    const unit = (lineFrom: number, charTo: number): AnalysedUnit => ({
      lineFrom,
      charFrom: 0,
      lineTo: lineFrom,
      charTo,
      dl: 1,
      terms: ['宿泊'],
      tfs: [1],
    })
    const table = await withResource(pkg, { format: 'csv' }, [unit(1, 14)], 'profile')
    const page = await withResource(pkg, { format: 'html' }, [unit(1, 9)], 'text')
    const long = await withResource(pkg, { format: 'txt' }, [unit(1, 9)], 'text')
    const profileRow = JSON.stringify({ columns: [], key: 'k/profile' })
    await db.execute(sql`
      INSERT INTO resource_pipeline (resource_id, status, metadata, profile) VALUES
        (${table}, 'complete', '{}'::jsonb, ${profileRow}::jsonb),
        (${page}, 'complete', '{"encoding":"UTF8"}'::jsonb, NULL),
        (${long}, 'complete', '{"encoding":"UTF8"}'::jsonb, NULL)`)
    await db.execute(sql`
      INSERT INTO resource_version (resource_id, version, storage_key, origin)
      VALUES (${page}, 1, 'k/page', 'upload'), (${long}, 1, 'k/long', 'upload')`)
    await index()
    const app = createTestApp(db, { storage })

    const response = await app.request('/api/v1/packages/highlights', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: '宿泊', engine: 'postgres', resources: [table, page, long] }),
    })

    // The page's tags and the lines they leave empty are gone, as the index left them
    expect(await response.json()).toEqual({
      [table]: '露天風呂のある<mark>宿泊</mark>施設です。',
      [page]: '<mark>宿泊</mark>の予約はこちら',
      [long]: '<mark>宿泊</mark>の予約はこちら',
    })
  })

  it('is for a sysadmin, and leaves the answer without engine as it was', async () => {
    const member = createTestApp(db, {
      storage,
      user: { id: 'u', name: 'member', email: 'm@example.com', sysadmin: false },
    })
    expect((await member.request('/api/v1/passages?q=x&engine=postgres')).status).toBe(403)
    const highlights = await member.request('/api/v1/packages/highlights', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: 'x', engine: 'postgres', resources: [crypto.randomUUID()] }),
    })
    expect(highlights.status).toBe(403)

    const body = await (await createTestApp(db, { storage }).request('/api/v1/passages?q=x')).json()
    for (const key of ['engine', 'tookMs', 'route']) expect(body).not.toHaveProperty(key)
  })
})
