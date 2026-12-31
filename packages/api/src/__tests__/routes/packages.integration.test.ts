import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import * as schema from '@kukan/db/schema'
import { createTestApp, mockSearch, mockQueue, rankingSearch } from '../test-helpers/test-app'
import { PIPELINE_JOB_TYPE, problemTypeUri, type ResourceSchema } from '@kukan/shared'
import {
  getTestDb,
  createQueryRecorder,
  getTestDatabaseUrl,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  OUTSIDER_USER_ID,
  ensureOutsiderUser,
} from '../test-helpers/test-db'
import { PostgresSearchAdapter } from '@kukan/search-adapter'
import { ServiceUnavailableError } from '@kukan/shared'
import { packageGroup, resourcePipeline, resourceVersion, systemSetting } from '@kukan/db'
import { holdDocSyncLock, packageDueAt } from '../test-helpers/doc-sync'
import { pagedField, rankedId } from '../test-helpers/paging'

const db = getTestDb()
const search = new PostgresSearchAdapter(db)
const app = createTestApp(db, { search })
const member = {
  id: OUTSIDER_USER_ID,
  email: 'outsider@example.com',
  name: 'outsider',
  sysadmin: false,
}
const outsiderApp = createTestApp(db, { search, user: member })

let testOrgId: string

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await ensureOutsiderUser()
  testOrgId = undefined as unknown as string
})

afterAll(async () => {
  await closeTestDb()
})

async function ensureTestOrg() {
  if (testOrgId) return testOrgId
  const res = await app.request('/api/v1/organizations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'test-org-pkg' }),
  })
  const org = await res.json()
  testOrgId = org.id
  return testOrgId
}

/** Gives the named packages one `updated`, as a bulk import does, and ranked ids (see test-helpers/paging) */
async function tieOnUpdated(names: string[]) {
  for (const [i, name] of names.entries()) {
    await db.execute(
      sql`UPDATE package SET updated = '2026-01-01T00:00:00Z', id = ${rankedId(i + 1)} WHERE name = ${name}`
    )
  }
}

const json = (data: Record<string, unknown>) => ({
  method: 'POST' as const,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
})

async function createPackage(data: Record<string, unknown>) {
  const orgId = await ensureTestOrg()
  return app.request('/api/v1/packages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerOrg: orgId, ...data }),
  })
}

async function createResource(packageId: string, data: Record<string, unknown>) {
  return app.request(`/api/v1/packages/${packageId}/resources`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

describe('Packages API Routes', () => {
  describe('GET /api/v1/packages/:nameOrId/earlier-files', () => {
    const get = (a: typeof app) => a.request('/api/v1/packages/kept/earlier-files')

    it('lists the resources whose history holds a file other than the current one', async () => {
      const pkg = await (await createPackage({ name: 'kept' })).json()
      const add = async (
        name: string,
        versions: { hash: string; state?: 'active' | 'purged' }[],
        // Uploaded unless a URL's run is named
        run?: string
      ) => {
        const { id } = await (await createResource(pkg.id, { name })).json()
        await db.execute(
          sql`UPDATE resource SET hash = 'now', url_type = ${run ? null : 'upload'} WHERE id = ${id}`
        )
        if (run) {
          await db.execute(sql`
            INSERT INTO resource_pipeline (resource_id, status) VALUES (${id}, ${run})
            ON CONFLICT (resource_id) DO UPDATE SET status = EXCLUDED.status`)
        }
        await db.insert(resourceVersion).values(
          versions.map((v, i) => ({
            resourceId: id,
            version: i + 1,
            storageKey: `k-${id}-${i}`,
            origin: 'upload' as const,
            ...v,
          }))
        )
        return id as string
      }
      const replaced = await add('replaced', [{ hash: 'a' }, { hash: 'b' }, { hash: 'now' }])
      // The same file read under another key, one purged, and a deleted resource
      await add('same-file', [{ hash: 'now' }, { hash: 'now' }])
      await add('purged', [{ hash: 'a', state: 'purged' }, { hash: 'now' }])
      await add('fetched', [{ hash: 'now' }], 'complete')
      // A new URL that failed to fetch: the hash is still the old URL's file
      const unfetched = await add('unfetched', [{ hash: 'now' }], 'error')
      const gone = await add('gone', [{ hash: 'a' }, { hash: 'now' }])
      await app.request(`/api/v1/resources/${gone}`, { method: 'DELETE' })

      const res = await get(app)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        items: [
          { resourceId: replaced, name: 'replaced', versions: 2 },
          { resourceId: unfetched, name: 'unfetched', versions: 1 },
        ],
      })
      // The advice the screen gives: a deleted resource's versions are out of reach
      expect((await app.request(`/api/v1/resources/${gone}/versions/1/download`)).status).toBe(404)
    })

    it('answers only those who can edit the dataset', async () => {
      await createPackage({ name: 'kept' })
      expect((await get(outsiderApp)).status).toBe(403)
      expect((await get(createTestApp(db, { search, user: null }))).status).toBe(401)
    })
  })

  describe('GET /api/v1/{packages,resources}/:id/file-metadata', () => {
    it('answers only those who can edit the dataset, and is never cached', async () => {
      const pkg = await (await createPackage({ name: 'embedded' })).json()
      const res = await (await createResource(pkg.id, { name: 'a.pdf', format: 'PDF' })).json()
      for (const path of [
        '/api/v1/packages/embedded/file-metadata',
        `/api/v1/resources/${res.id}/file-metadata`,
      ]) {
        const answer = await app.request(path)
        expect(answer.status).toBe(200)
        expect(answer.headers.get('Cache-Control')).toBe('private, no-store')
        expect((await outsiderApp.request(path)).status).toBe(403)
        expect((await createTestApp(db, { search, user: null }).request(path)).status).toBe(401)
      }
    })
  })

  describe('GET /api/v1/packages', () => {
    it('does not serve a dataset the index still ranks after it was made private', async () => {
      const shown = await (await createPackage({ name: 'stale-shown' })).json()
      const hidden = await (await createPackage({ name: 'stale-hidden', private: true })).json()
      // The index has yet to hear the dataset went private
      const search = rankingSearch([hidden.id, shown.id])
      const names = async (user: null | typeof member) =>
        (
          await (
            await createTestApp(db, { user, search }).request('/api/v1/packages?q=stale')
          ).json()
        ).items.map((p: { name: string }) => p.name)

      expect(await names(null)).toEqual(['stale-shown'])
      // A member of the owning organization, in any role, still sees it
      await app.request(`/api/v1/organizations/${testOrgId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'member' }),
      })
      expect(await names(member)).toEqual(['stale-hidden', 'stale-shown'])
    })

    it('answers with the page it was asked for', async () => {
      for (const name of ['page-a', 'page-b', 'page-c']) await createPackage({ name })

      const res = await createTestApp(db, { search, user: null }).request(
        '/api/v1/packages?offset=2&limit=2'
      )
      const body = await res.json()
      expect(body).toMatchObject({ total: 3, offset: 2, limit: 2 })
      expect(body.items).toHaveLength(1)
    })

    it('pages datasets that share a timestamp without repeating or skipping one', async () => {
      for (const name of ['tie-a', 'tie-b', 'tie-c']) await createPackage({ name })
      await tieOnUpdated(['tie-a', 'tie-b', 'tie-c'])

      const anon = createTestApp(db, { search, user: null })
      // All share `updated`, so the larger id comes first
      expect(await pagedField(anon, '/api/v1/packages', 'name', 2)).toEqual([
        'tie-c',
        'tie-b',
        'tie-a',
      ])
    })

    it('filters and counts by what tables’ columns stand for, reading the area as the site’s packs do (ADR-073)', async () => {
      await db.insert(systemSetting).values({ key: 'vocabulary-packs', value: ['JP'] })
      const table = async (name: string, search: Record<string, string[]>) => {
        const pkg = await (await createPackage({ name })).json()
        const res = await (await createResource(pkg.id, { name: 't.csv', format: 'CSV' })).json()
        await db
          .insert(resourcePipeline)
          .values({ resourceId: res.id, profile: { columns: [], search } })
        return pkg
      }
      await table('vocab-tokyo-osaka', {
        vocab_meanings: ['admin-area:code'],
        area_roots: ['130001', '270008'],
        area_places: ['131016', '271004'],
      })
      await table('vocab-osaka', { vocab_meanings: ['admin-area:name'], area_roots: ['270008'] })

      // `13` is Tokyo however it is written
      const body = await (await app.request('/api/v1/packages?include_facets=true&area=13')).json()

      expect(body.items.map((i: { name: string }) => i.name)).toEqual(['vocab-tokyo-osaka'])
      expect(body.facets.areas).toEqual(
        expect.arrayContaining([{ name: '130001', count: 1, title: '東京都' }])
      )
      // Osaka's ward is not a place under Tokyo, though the dataset holds both
      expect(body.facets.areaPlaces).toEqual([
        { name: '131016', count: 1, title: '千代田区', parent: '130001' },
      ])
      expect(body.facets.meanings).toEqual([{ name: 'admin-area', count: 1 }])
      // The filter as it was read, for the screen to mark and undo it by
      expect(body.vocabularyFilters).toEqual({ area: ['130001'], area_place: [] })

      // A name a place has alone reads as its code
      const byName = await (
        await app.request(
          `/api/v1/packages?include_facets=true&area=${encodeURIComponent('大阪府')}`
        )
      ).json()
      expect(byName.items.map((i: { name: string }) => i.name).sort()).toEqual([
        'vocab-osaka',
        'vocab-tokyo-osaka',
      ])
      expect(byName.vocabularyFilters).toEqual({ area: ['270008'], area_place: [] })

      // A concept alone holds codes and names alike, and its count takes a dataset once
      const all = await (
        await app.request('/api/v1/packages?include_facets=true&meaning=admin-area')
      ).json()
      expect(all.items).toHaveLength(2)
      expect(all.facets.meanings).toEqual([{ name: 'admin-area', count: 2 }])
      // A concept only: the screen folds an older link's kind
      const older = await app.request('/api/v1/packages?meaning=admin-area:code')
      expect(older.status).toBe(400)

      // Named in the language the screen asks for
      const en = await (
        await app.request('/api/v1/packages?include_facets=true&area=13&lang=en')
      ).json()
      expect(en.facets.areas).toEqual(
        expect.arrayContaining([{ name: '130001', count: 1, title: 'Tokyo Metropolis' }])
      )
      expect(en.facets.areaPlaces).toEqual([
        { name: '131016', count: 1, title: 'Chiyoda City', parent: '130001' },
      ])
    })

    it('counts a location on a site with no pack enabled (ADR-073 §10)', async () => {
      const pkg = await (await createPackage({ name: 'vocab-location' })).json()
      const res = await (await createResource(pkg.id, { name: 't.csv', format: 'CSV' })).json()
      await db.insert(resourcePipeline).values({
        resourceId: res.id,
        profile: { columns: [], search: { vocab_meanings: ['location:point'] } },
      })

      // A new app: the shared one's settings cache may still hold a pack an earlier test enabled
      const fresh = createTestApp(db, { search })
      const body = await (await fresh.request('/api/v1/packages?include_facets=true')).json()
      expect(body.facets.meanings).toEqual([{ name: 'location', count: 1 }])
    })

    it('refuses the vocabulary filters on the draft listing', async () => {
      const res = await app.request('/api/v1/packages?state=draft&area=13')
      expect(res.status).toBe(400)
    })

    it('does not name facet values that only private datasets carry', async () => {
      await createPackage({ name: 'facet-open', tags: [{ name: 'open-tag' }] })
      await createPackage({
        name: 'facet-secret',
        private: true,
        licenseId: 'ODbL-1.0',
        tags: [{ name: 'secret-tag' }],
      })

      const anon = createTestApp(db, { search, user: null })
      const { facets } = await (await anon.request('/api/v1/packages?include_facets=true')).json()

      expect(facets.tags.map((t: { name: string }) => t.name)).toEqual(['open-tag'])
      expect(facets.licenses.map((l: { name: string }) => l.name)).not.toContain('ODbL-1.0')
    })

    it('should return 200 with empty list', async () => {
      const res = await app.request('/api/v1/packages')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.items).toEqual([])
      expect(body.total).toBe(0)
    })

    it('should return paginated list after creating packages', async () => {
      await createPackage({ name: 'pkg-one' })
      await createPackage({ name: 'pkg-two' })

      const res = await app.request('/api/v1/packages')
      const body = await res.json()
      expect(body.total).toBe(2)
      expect(body.items).toHaveLength(2)
    })

    it('should filter by q parameter', async () => {
      await createPackage({ name: 'population-data', title: 'Population Statistics' })
      await createPackage({ name: 'weather-data' })

      const res = await app.request('/api/v1/packages?q=population')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('population-data')
    })

    it('should find packages by the section a resource is drawn under', async () => {
      const pkgRes = await createPackage({ name: 'section-search-pkg', title: 'Council' })
      const pkg = await pkgRes.json()
      await createResource(pkg.id, { name: 'first.pdf', section: 'archived-minutes' })

      const res = await app.request('/api/v1/packages?q=archived-minutes')
      const body = await res.json()

      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('section-search-pkg')
      expect(body.items[0].matchedResources[0].name).toBe('first.pdf')
      // The fallback says what it matched on and how many, like the search engine does
      expect(body.items[0].matchedResources[0].matchedOn).toEqual(['section'])
      expect(body.items[0].matchedResourcesCount).toEqual({ total: 1, atLeast: false })
    })

    it('should find packages by resource name and include matchedResources', async () => {
      const pkgRes = await createPackage({ name: 'res-search-pkg', title: 'Some Dataset' })
      const pkg = await pkgRes.json()
      await createResource(pkg.id, {
        name: 'quarterly-report.csv',
        description: 'Q1 revenue data',
        format: 'CSV',
      })

      // Another package without matching resource
      await createPackage({ name: 'unrelated-pkg', title: 'Unrelated' })

      const res = await app.request('/api/v1/packages?q=quarterly-report')
      const body = await res.json()

      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('res-search-pkg')
      expect(body.items[0].matchedResources).toBeDefined()
      expect(body.items[0].matchedResources).toHaveLength(1)
      expect(body.items[0].matchedResources[0].name).toBe('quarterly-report.csv')
      expect(body.items[0].matchedResources[0].format).toBe('CSV')
    })

    it('should mark the matched resources whose latest version was read as a table', async () => {
      const pkgRes = await createPackage({ name: 'table-mark-pkg', title: 'Some Dataset' })
      const pkg = await pkgRes.json()
      const table = await (await createResource(pkg.id, { name: 'ledger-a.xlsx' })).json()
      const workbook = await (await createResource(pkg.id, { name: 'ledger-b.xlsx' })).json()
      const columns = [{ name: 'a', type: 'string' as const, nullable: false, nullCount: 0 }]
      const version = (resourceId: string, n: number, schema?: ResourceSchema) => ({
        resourceId,
        version: n,
        storageKey: `k/${resourceId}/${n}`,
        hash: `sha256:${resourceId}/${n}`,
        origin: 'upload' as const,
        schema,
      })
      await db.insert(resourceVersion).values([
        version(table.id, 1),
        version(table.id, 2, { rowCount: 1, columns }),
        // Read as a table once, but not at the version served now
        version(workbook.id, 1, { rowCount: 1, columns }),
        version(workbook.id, 2, { rowCount: 0, columns: [] }),
      ])

      const res = await app.request('/api/v1/packages?q=ledger')
      const body = await res.json()

      const byName = Object.fromEntries(
        body.items[0].matchedResources.map((r: { name: string; hasTable?: boolean }) => [
          r.name,
          r.hasTable,
        ])
      )
      expect(byName).toEqual({ 'ledger-a.xlsx': true, 'ledger-b.xlsx': undefined })
    })

    it('should not include matchedResources when q is absent', async () => {
      const pkgRes = await createPackage({ name: 'no-q-pkg' })
      const pkg = await pkgRes.json()
      await createResource(pkg.id, { name: 'some-file.csv', format: 'CSV' })

      const res = await app.request('/api/v1/packages')
      const body = await res.json()

      expect(body.items[0].matchedResources).toBeUndefined()
    })

    // my_org backs the dashboard's management listing, so it covers the orgs
    // the viewer may write in — a member-only org's datasets would otherwise
    // be listed for editing and rejected on save
    describe('my_org scope', () => {
      async function grantMembership(role: string) {
        const orgId = await ensureTestOrg()
        await db.execute(
          sql`INSERT INTO user_org_membership (user_id, organization_id, role)
              VALUES (${OUTSIDER_USER_ID}, ${orgId}, ${role})`
        )
      }

      it('should list the org datasets for an editor', async () => {
        await createPackage({ name: 'editable-pkg' })
        await grantMembership('editor')

        const res = await outsiderApp.request('/api/v1/packages?my_org=true')
        const body = await res.json()
        expect(body.items.map((p: { name: string }) => p.name)).toEqual(['editable-pkg'])
      })

      it('should list nothing for a member who cannot edit them', async () => {
        await createPackage({ name: 'read-only-pkg' })
        await grantMembership('member')

        const res = await outsiderApp.request('/api/v1/packages?my_org=true')
        const body = await res.json()
        expect(body.items).toEqual([])
        expect(body.total).toBe(0)
      })

      it('should keep private datasets visible to a member outside my_org', async () => {
        await createPackage({ name: 'members-private-pkg', private: true })
        await grantMembership('member')

        // Visibility still counts every membership — a member may read the
        // organization's private datasets, they just cannot change them
        const res = await outsiderApp.request('/api/v1/packages')
        const body = await res.json()
        expect(body.items.map((p: { name: string }) => p.name)).toContain('members-private-pkg')
      })
    })
  })

  describe('POST /api/v1/packages/highlights', () => {
    it('does not highlight a dataset the index still shows after it was made private', async () => {
      const addResource = async (pkgName: string, extra?: Record<string, unknown>) => {
        const pkg = await (await createPackage({ name: pkgName, ...extra })).json()
        const res = await app.request(`/api/v1/packages/${pkg.id}/resources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `${pkgName}.csv`, format: 'CSV' }),
        })
        return (await res.json()).id as string
      }
      const shown = await addResource('hl-shown')
      const hidden = await addResource('hl-hidden', { private: true })
      // The index has yet to hear: it would highlight whatever it is asked for
      const asked: string[][] = []
      const anon = createTestApp(db, {
        user: null,
        search: {
          ...mockSearch,
          fetchContentHighlights: async (chunks) => {
            asked.push(chunks)
            return Object.fromEntries(chunks.map((c) => [c, '<mark>x</mark>']))
          },
        },
      })

      const res = await anon.request('/api/v1/packages/highlights', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'x', chunks: [`${hidden}_chunk_0`, `${shown}_chunk_0`] }),
      })

      expect(Object.keys(await res.json())).toEqual([`${shown}_chunk_0`])
      expect(asked).toEqual([[`${shown}_chunk_0`]])
    })
  })

  describe('POST /api/v1/packages', () => {
    it('creates the resources sent with the package, in order', async () => {
      // The CKAN package_create shape.
      vi.mocked(mockQueue.enqueueMany).mockClear()
      const res = await createPackage({
        name: 'with-resources',
        resources: [
          { url: 'https://example.com/a.csv', name: 'a', format: 'CSV' },
          { name: 'to-upload', urlType: 'upload' },
        ],
      })
      expect(res.status).toBe(201)

      // The detail shape: the run just queued for the link resource shows.
      const body = await res.json()
      expect(
        body.resources.map(
          (r: { name: string; position: number; pipelineStatus: string | null }) => [
            r.name,
            r.position,
            r.pipelineStatus,
          ]
        )
      ).toEqual([
        ['a', 0, 'queued'],
        ['to-upload', 1, null],
      ])
      // The link resource gets its pipeline run; the upload waits for its file.
      expect(mockQueue.enqueueMany).toHaveBeenCalledTimes(1)
      expect(mockQueue.enqueueMany).toHaveBeenCalledWith(
        PIPELINE_JOB_TYPE,
        [expect.objectContaining({ resourceId: body.resources[0].id })],
        // Created with its dataset: as often a harvest's as a person's
        { tx: expect.anything(), priority: 'normal' }
      )
    })

    it('creates nothing when the service refuses one of the resources', async () => {
      // A refusal the schema cannot see — a section name heading two runs
      // (ADR-050) — reaches the transaction, and the package goes with it.
      const res = await createPackage({
        name: 'half-broken',
        resources: [
          { name: 'a', section: 'A' },
          { name: 'b', section: 'B' },
          { name: 'c', section: 'A' },
        ],
      })
      expect(res.status).toBe(400)
      expect((await res.json()).detail).toContain('Section "A"')

      expect((await app.request('/api/v1/packages/half-broken')).status).toBe(404)
    })

    it('creates the resources sent with a draft too', async () => {
      // Drafts are the dashboard's path, and had the same accept-and-drop.
      const res = await app.request('/api/v1/packages/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Draft with resources',
          resources: [{ name: 'to-upload', urlType: 'upload' }],
        }),
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      expect(body.resources.map((r: { name: string }) => r.name)).toEqual(['to-upload'])
    })

    it('still answers 201 when a run cannot be recorded', async () => {
      // The rows are committed by then; failing the request would report a
      // package that exists as not created, and the retry would refuse its name.
      vi.mocked(mockQueue.enqueueMany).mockRejectedValueOnce(new Error('connection lost'))
      const res = await createPackage({
        name: 'run-not-recorded',
        resources: [{ url: 'https://example.com/a.csv', name: 'a' }],
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      // Nothing half-written: the run's row and its job commit together
      // (ADR-058), so the resource reads as never having been queued.
      expect(
        body.resources.map((r: { pipelineStatus: string | null }) => r.pipelineStatus)
      ).toEqual([null])
      expect((await app.request('/api/v1/packages/run-not-recorded')).status).toBe(200)
    })

    it('still answers 201 when the search index refuses the resource docs', async () => {
      const indexDown = createTestApp(db, {
        search: {
          ...mockSearch,
          bulkIndexResources: async () => {
            throw new Error('index down')
          },
        },
      })
      const orgId = await ensureTestOrg()

      const res = await indexDown.request('/api/v1/packages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerOrg: orgId,
          name: 'index-down',
          resources: [{ name: 'a', urlType: 'upload' }],
        }),
      })
      expect(res.status).toBe(201)
      expect((await res.json()).resources).toHaveLength(1)
    })

    it('should create package and return 201', async () => {
      const res = await createPackage({
        name: 'new-dataset',
        title: 'New Dataset',
        notes: 'A test dataset',
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      expect(body.name).toBe('new-dataset')
      expect(body.title).toBe('New Dataset')
      expect(body.state).toBe('active')
      expect(body.id).toBeDefined()
    })

    describe('who may create', () => {
      const createAs = async (client: typeof app, name: string) =>
        client.request('/api/v1/packages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, ownerOrg: await ensureTestOrg() }),
        })
      const join = async (role: 'admin' | 'editor' | 'member') => {
        const res = await app.request(`/api/v1/organizations/${await ensureTestOrg()}/members`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role }),
        })
        expect(res.status).toBe(201)
      }
      const detailStatus = async (name: string) =>
        (await app.request(`/api/v1/packages/${name}`)).status

      it.each(['editor', 'admin'] as const)(
        'lets an %s of the organization create one',
        async (role) => {
          await join(role)
          expect((await createAs(outsiderApp, `by-${role}`)).status).toBe(201)
          expect(await detailStatus(`by-${role}`)).toBe(200)
        }
      )

      it('refuses a member of the organization with 403', async () => {
        await join('member')
        expect((await createAs(outsiderApp, 'by-member')).status).toBe(403)
        expect(await detailStatus('by-member')).toBe(404)
      })

      it('refuses a signed-in user outside the organization with 403', async () => {
        expect((await createAs(outsiderApp, 'by-outsider')).status).toBe(403)
        expect(await detailStatus('by-outsider')).toBe(404)
      })

      it('refuses an anonymous caller with 401', async () => {
        const anon = createTestApp(db, { search, user: null })
        expect((await createAs(anon, 'by-anon')).status).toBe(401)
        expect(await detailStatus('by-anon')).toBe(404)
      })
    })

    it('should reject invalid name with 400', async () => {
      const res = await app.request('/api/v1/packages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'A', ownerOrg: '550e8400-e29b-41d4-a716-446655440000' }),
      })
      expect(res.status).toBe(400)
    })

    it('should create package with groups and return them in detail', async () => {
      // Create groups first
      await app.request('/api/v1/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'grp-create-a', title: 'Group A' }),
      })
      await app.request('/api/v1/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'grp-create-b', title: 'Group B' }),
      })

      const res = await createPackage({
        name: 'pkg-with-groups',
        groups: [{ name: 'grp-create-a' }, { name: 'grp-create-b' }],
      })
      expect(res.status).toBe(201)

      // Verify groups are returned in detail endpoint
      const detailRes = await app.request('/api/v1/packages/pkg-with-groups')
      const detail = await detailRes.json()
      const groupNames = detail.groups.map((g: { name: string }) => g.name).sort()
      expect(groupNames).toEqual(['grp-create-a', 'grp-create-b'])
    })

    it('links tags and groups named twice once, finding the free tags there are', async () => {
      const [controlled] = await db
        .insert(schema.vocabulary)
        .values({ name: 'controlled' })
        .returning()
      await db.insert(schema.tag).values({ name: 'known', vocabularyId: controlled.id })
      await createPackage({ name: 'tags-before', tags: [{ name: 'known' }] })
      await app.request('/api/v1/groups', json({ name: 'grp-twice', title: 'Twice' }))

      const res = await createPackage({
        name: 'tags-twice',
        tags: ['known', 'new "one"', 'new "one"', 'known'].map((name) => ({ name })),
        groups: [{ name: 'grp-twice' }, { name: 'grp-twice' }],
      })
      expect(res.status).toBe(201)

      const detail = await (await app.request('/api/v1/packages/tags-twice')).json()
      expect(detail.tags.map((t: { name: string }) => t.name).sort()).toEqual([
        'known',
        'new "one"',
      ])
      expect(detail.groups).toHaveLength(1)
      // The free tag was reused, and the vocabulary's tag of its name left alone
      const { rows } = await db.execute(sql`
        SELECT t.vocabulary_id IS NULL AS free, count(pt.id)::int AS links
        FROM tag t LEFT JOIN package_tag pt ON pt.tag_id = t.id
        WHERE t.name = 'known' GROUP BY t.id ORDER BY free
      `)
      expect(rows).toEqual([
        { free: false, links: 0 },
        { free: true, links: 2 },
      ])
    })

    it('links any number of tags in the same few statements', async () => {
      const recorder = createQueryRecorder()
      const recorded = createTestApp(recorder.db, { search })
      const ownerOrg = await ensureTestOrg()
      const statements = async (name: string, count: number) => {
        recorder.queries.length = 0
        const tags = Array.from({ length: count }, (_, i) => ({ name: `${name}-${i}` }))
        const res = await recorded.request('/api/v1/packages', json({ name, ownerOrg, tags }))
        expect(res.status).toBe(201)
        return recorder.queries.length
      }
      expect(await statements('many', 500)).toBe(await statements('one', 1))
    })

    it('should reject non-existent group with 404', async () => {
      const res = await createPackage({
        name: 'pkg-bad-group',
        groups: [{ name: 'no-such-group' }],
      })
      expect(res.status).toBe(404)
    })

    it('should reject duplicate name with 400', async () => {
      await createPackage({ name: 'duplicate-pkg' })

      const res = await createPackage({ name: 'duplicate-pkg' })
      expect(res.status).toBe(400)

      const body = await res.json()
      expect(body.detail).toContain('already exists')
      expect(body.type).toBe(problemTypeUri('package-name-taken'))
    })
  })

  describe('GET /api/v1/packages/:nameOrId', () => {
    it('should return package by name', async () => {
      await createPackage({ name: 'by-name-test' })

      const res = await app.request('/api/v1/packages/by-name-test')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('by-name-test')
    })

    it('should return package by UUID', async () => {
      const createRes = await createPackage({ name: 'by-uuid-test' })
      const created = await createRes.json()

      const res = await app.request(`/api/v1/packages/${created.id}`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.id).toBe(created.id)
    })

    it('should return 404 for non-existent package', async () => {
      const res = await app.request('/api/v1/packages/does-not-exist')
      expect(res.status).toBe(404)
    })

    it('should return package by UUID-shaped name (CKAN uuid slugs)', async () => {
      const uuidShapedName = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      await createPackage({ name: uuidShapedName, title: 'UUID-named Package' })

      const res = await app.request(`/api/v1/packages/${uuidShapedName}`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe(uuidShapedName)
      expect(body.title).toBe('UUID-named Package')
    })

    it('should prefer id over name when same UUID exists in both (CKAN compat)', async () => {
      const sharedUuid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
      await createPackage({ name: sharedUuid, title: 'Name Match' })
      const idMatchRes = await createPackage({ name: 'id-match-pkg', title: 'ID Match' })
      const idMatchBody = await idMatchRes.json()

      // Overwrite the id to the shared UUID (simulate CKAN import)
      await db.execute(sql`UPDATE package SET id = ${sharedUuid} WHERE id = ${idMatchBody.id}`)

      const res = await app.request(`/api/v1/packages/${sharedUuid}`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.id).toBe(sharedUuid)
      expect(body.title).toBe('ID Match')
    })
  })

  it('refuses the ID of another dataset as a name on create, on a draft and on rename', async () => {
    const other = await (await createPackage({ name: 'other' })).json()
    const pkg = await (await createPackage({ name: 'plain-name' })).json()

    const send = (path: string, method: string, body: Record<string, unknown>) =>
      app.request(`/api/v1/packages/${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await createPackage({ name: other.id })).status).toBe(400)
    expect((await send('drafts', 'POST', { name: other.id })).status).toBe(400)
    const renamed = await send(pkg.id, 'PUT', { name: other.id, ownerOrg: testOrgId })
    expect(renamed.status).toBe(400)
    expect((await renamed.json()).type).toBe(problemTypeUri('package-name-taken'))
  })

  // A name saved before such names were refused
  it.each([
    ['deleted', 'POST', '/purge'],
    ['draft', 'DELETE', ''],
  ] as const)(
    'does not erase the %s dataset named after an ID that is gone',
    async (state, method, action) => {
      const goneId = randomUUID()
      const [named] = await db
        .insert(schema.packageTable)
        .values({ name: goneId, state, ownerOrg: testOrgId })
        .returning()

      const erase = (id: string) => app.request(`/api/v1/packages/${id}${action}`, { method })
      expect((await erase(goneId)).status).toBe(404)
      expect((await erase(named.id)).status).toBe(200)
    }
  )

  describe('PUT /api/v1/packages/:nameOrId', () => {
    it('writes the document before answering when an edit makes the dataset private', async () => {
      const pkg = await (await createPackage({ name: 'going-private' })).json()
      const dueAt = () => packageDueAt(pkg.id)
      const put = (body: Record<string, unknown>) =>
        app.request(`/api/v1/packages/${pkg.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'going-private', ownerOrg: testOrgId, ...body }),
        })

      // Another edit leaves its document to the job rather than wait
      let release = await holdDocSyncLock()
      expect((await put({ title: 'Renamed' })).status).toBe(200)
      expect(await dueAt()).not.toBeNull()
      await release()

      // Hiding it waits for the lock, so the index knows before the answer does
      release = await holdDocSyncLock()
      let answered = false
      const hiding = Promise.resolve(put({ title: 'Renamed', private: true })).finally(
        () => (answered = true)
      )
      await new Promise((r) => setTimeout(r, 200))
      expect(answered).toBe(false)
      await release()
      expect((await hiding).status).toBe(200)
      expect(await dueAt()).toBeNull()
    })

    it('should update package', async () => {
      await createPackage({ name: 'update-test', title: 'Original' })
      const orgId = await ensureTestOrg()

      const res = await app.request('/api/v1/packages/update-test', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'update-test', ownerOrg: orgId, title: 'Updated' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.title).toBe('Updated')
    })

    it('should update groups on package', async () => {
      // Create groups
      await app.request('/api/v1/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'grp-upd-a', title: 'A' }),
      })
      await app.request('/api/v1/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'grp-upd-b', title: 'B' }),
      })
      await app.request('/api/v1/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'grp-upd-c', title: 'C' }),
      })

      await createPackage({
        name: 'grp-update-test',
        groups: [{ name: 'grp-upd-a' }, { name: 'grp-upd-b' }],
      })
      const orgId = await ensureTestOrg()

      // Update: replace groups
      const res = await app.request('/api/v1/packages/grp-update-test', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'grp-update-test',
          ownerOrg: orgId,
          groups: [{ name: 'grp-upd-b' }, { name: 'grp-upd-c' }],
        }),
      })
      expect(res.status).toBe(200)

      const detailRes = await app.request('/api/v1/packages/grp-update-test')
      const detail = await detailRes.json()
      const groupNames = detail.groups.map((g: { name: string }) => g.name).sort()
      expect(groupNames).toEqual(['grp-upd-b', 'grp-upd-c'])
    })

    it('should clear omitted optional fields (PUT semantics)', async () => {
      await createPackage({ name: 'put-clear-test', title: 'Title', notes: 'Notes' })
      const orgId = await ensureTestOrg()

      const res = await app.request('/api/v1/packages/put-clear-test', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'put-clear-test', ownerOrg: orgId }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.title).toBeNull()
      expect(body.notes).toBeNull()
    })
  })

  describe('DELETE /api/v1/packages/:nameOrId', () => {
    it('writes the document before answering, as a delete hides the dataset', async () => {
      const pkg = await (await createPackage({ name: 'going-away' })).json()

      const release = await holdDocSyncLock()
      let answered = false
      const deleting = Promise.resolve(
        app.request(`/api/v1/packages/${pkg.id}`, { method: 'DELETE' })
      ).finally(() => (answered = true))
      await new Promise((r) => setTimeout(r, 200))
      expect(answered).toBe(false)
      await release()
      expect((await deleting).status).toBe(200)
      expect(await packageDueAt(pkg.id)).toBeNull()
    })

    it('should soft delete package', async () => {
      await createPackage({ name: 'delete-test' })

      const res = await app.request('/api/v1/packages/delete-test', { method: 'DELETE' })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.state).toBe('deleted')
    })

    it('marks its resources for the sync and clears them once their documents are gone', async () => {
      // A writer that read a resource while the dataset was live can write its
      // document back after the delete; the mark is what removes it again
      const pkg = await (await createPackage({ name: 'delete-doc-sync' })).json()
      const created = await app.request(`/api/v1/packages/${pkg.id}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'r.csv', format: 'CSV' }),
      })
      expect(created.status).toBe(201)

      const res = await app.request('/api/v1/packages/delete-doc-sync', { method: 'DELETE' })
      expect(res.status).toBe(200)

      const rows = await db.execute(
        sql`SELECT count(*)::int AS n FROM resource WHERE package_id = ${pkg.id} AND doc_sync_due_at IS NOT NULL`
      )
      expect((rows.rows[0] as { n: number }).n).toBe(0)
    })

    it('should not appear in list after deletion', async () => {
      await createPackage({ name: 'will-delete' })

      await app.request('/api/v1/packages/will-delete', { method: 'DELETE' })

      const listRes = await app.request('/api/v1/packages')
      const body = await listRes.json()
      expect(body.total).toBe(0)
    })

    it('should return 404 for non-existent package', async () => {
      const res = await app.request('/api/v1/packages/no-such-pkg', { method: 'DELETE' })
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/packages/:id/resources', () => {
    it('should list resources for a package', async () => {
      const createRes = await createPackage({ name: 'res-list-test' })
      const pkg = await createRes.json()

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body).toEqual([])
    })
  })

  describe('POST /api/v1/packages/:id/resources', () => {
    it('should create resource for package', async () => {
      const createRes = await createPackage({ name: 'res-create-test' })
      const pkg = await createRes.json()

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'test-resource', format: 'CSV' }),
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      expect(body.name).toBe('test-resource')
      expect(body.position).toBe(0)
    })
  })

  describe('Multi-value AND/OR filters', () => {
    async function createOrg(name: string) {
      const res = await app.request('/api/v1/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      return res.json()
    }

    async function createGroup(name: string) {
      const res = await app.request('/api/v1/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, title: name }),
      })
      return res.json()
    }

    it('should AND filter tags — only packages with ALL selected tags', async () => {
      await createPackage({ name: 'pkg-ab', tags: [{ name: 'env' }, { name: 'health' }] })
      await createPackage({ name: 'pkg-ac', tags: [{ name: 'env' }, { name: 'transport' }] })
      await createPackage({ name: 'pkg-bc', tags: [{ name: 'health' }, { name: 'education' }] })

      const res = await app.request('/api/v1/packages?tags=env&tags=health')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('pkg-ab')
    })

    it('should return all matching packages for single tag filter', async () => {
      await createPackage({ name: 'pkg-x', tags: [{ name: 'env' }] })
      await createPackage({ name: 'pkg-y', tags: [{ name: 'env' }, { name: 'health' }] })
      await createPackage({ name: 'pkg-z', tags: [{ name: 'health' }] })

      const res = await app.request('/api/v1/packages?tags=env')
      const body = await res.json()
      expect(body.total).toBe(2)
    })

    it('should AND filter formats — only packages with ALL selected formats', async () => {
      const resA = await createPackage({ name: 'pkg-csv-json' })
      const pkgA = await resA.json()
      await createResource(pkgA.id, { name: 'a.csv', format: 'CSV' })
      await createResource(pkgA.id, { name: 'a.json', format: 'JSON' })

      const resB = await createPackage({ name: 'pkg-csv-only' })
      const pkgB = await resB.json()
      await createResource(pkgB.id, { name: 'b.csv', format: 'CSV' })

      const resC = await createPackage({ name: 'pkg-json-only' })
      const pkgC = await resC.json()
      await createResource(pkgC.id, { name: 'c.json', format: 'JSON' })

      const res = await app.request('/api/v1/packages?res_format=CSV&res_format=JSON')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('pkg-csv-json')
    })

    describe('extras filters (ADR-062)', () => {
      const names = async (query: string) => {
        const res = await app.request(`/api/v1/packages?${query}`)
        expect(res.status).toBe(200)
        const body = await res.json()
        return body.items.map((i: { name: string }) => i.name).sort()
      }

      it('matches a dataset extras value whole, numbers and booleans as JSON spells them', async () => {
        await createPackage({ name: 'monthly', extras: { frequency: 'monthly', n: 5, open: true } })
        await createPackage({ name: 'monthly-text', extras: { frequency: 'Monthly ', n: '5' } })
        await createPackage({ name: 'nested', extras: { frequency: { every: 'monthly' } } })

        expect(await names('extras_frequency=monthly')).toEqual(['monthly'])
        expect(await names('extras_n=5')).toEqual(['monthly', 'monthly-text'])
        expect(await names('extras_open=true')).toEqual(['monthly'])
        expect(await names('extras_frequency=month')).toEqual([])
      })

      it('spells a number without an exponent, as the index does', async () => {
        await createPackage({ name: 'tiny', extras: { n: 1e-7 } })

        expect(await names('extras_n=0.0000001')).toEqual(['tiny'])
        expect(await names('extras_n=1e-7')).toEqual([])
      })

      it('matches each scalar of an array, and ANDs every condition', async () => {
        await createPackage({ name: 'both', extras: { area: ['north', 'south', 3], unit: 'city' } })
        await createPackage({ name: 'north', extras: { area: ['north'], unit: 'prefecture' } })

        expect(await names('extras_area=north')).toEqual(['both', 'north'])
        expect(await names('extras_area=3')).toEqual(['both'])
        expect(await names('extras_area=north&extras_area=south')).toEqual(['both'])
        expect(await names('extras_area=north&extras_unit=prefecture')).toEqual(['north'])
      })

      it('reads a key with any characters, URL-encoded into the parameter name', async () => {
        await createPackage({ name: 'odd-key', extras: { '整備単位.v2: x': '市町村' } })

        const key = encodeURIComponent('整備単位.v2: x')
        expect(await names(`extras_${key}=${encodeURIComponent('市町村')}`)).toEqual(['odd-key'])
      })

      it('matches each resource condition on some resource, not necessarily one', async () => {
        const split = await (await createPackage({ name: 'split' })).json()
        await createResource(split.id, { name: 'a', extras: { lang: 'ja' } })
        await createResource(split.id, { name: 'b', extras: { unit: 'city' } })
        const one = await (await createPackage({ name: 'one' })).json()
        await createResource(one.id, { name: 'c', extras: { lang: 'en', unit: 'city' } })

        expect(await names('res_extras_unit=city')).toEqual(['one', 'split'])
        expect(await names('res_extras_lang=ja&res_extras_unit=city')).toEqual(['split'])
        // A dataset's own extras are not its resources'
        expect(await names('extras_unit=city')).toEqual([])
        // A key the old health checker wrote is scrubbed from reads, and from filters
        await db.execute(
          sql`UPDATE resource SET extras = extras || '{"healthEtag": "v1"}' WHERE name = 'c'`
        )
        expect(await names('res_extras_healthEtag=v1')).toEqual([])
      })

      it('refuses an empty key, too many conditions, and state=draft', async () => {
        expect((await app.request('/api/v1/packages?extras_=x')).status).toBe(400)
        const many = Array.from({ length: 21 }, (_, i) => `extras_k${i}=v`).join('&')
        expect((await app.request(`/api/v1/packages?${many}`)).status).toBe(400)
        const draft = await app.request('/api/v1/packages?state=draft&res_extras_k=v')
        expect(draft.status).toBe(400)
        expect((await draft.json()).detail).toContain('res_extras_*')
      })
    })

    it('should OR filter licenses — packages with ANY selected license', async () => {
      await createPackage({ name: 'pkg-cc', licenseId: 'cc-by' })
      await createPackage({ name: 'pkg-mit', licenseId: 'mit' })
      await createPackage({ name: 'pkg-apache', licenseId: 'apache-2.0' })

      const res = await app.request('/api/v1/packages?license_id=cc-by&license_id=mit')
      const body = await res.json()
      expect(body.total).toBe(2)
      const names = body.items.map((i: { name: string }) => i.name).sort()
      expect(names).toEqual(['pkg-cc', 'pkg-mit'])
    })

    it('counts and finds a known license as one, however its ID is spelled', async () => {
      await createPackage({ name: 'pkg-lower', licenseId: 'pdl-1.0' })
      await createPackage({ name: 'pkg-listed', licenseId: 'PDL-1.0' })

      for (const id of ['pdl-1.0', 'PDL-1.0']) {
        const res = await app.request(`/api/v1/packages?license_id=${id}&include_facets=true`)
        const body = await res.json()
        expect(body.total).toBe(2)
        expect(body.facets.licenses).toEqual([{ name: 'PDL-1.0', count: 2 }])
      }
    })

    it('should OR filter organizations — packages from ANY selected org', async () => {
      const org1 = await createOrg('filter-org-alpha')
      const org2 = await createOrg('filter-org-beta')
      const org3 = await createOrg('filter-org-gamma')

      await app.request('/api/v1/packages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'pkg-alpha', ownerOrg: org1.id }),
      })
      await app.request('/api/v1/packages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'pkg-beta', ownerOrg: org2.id }),
      })
      await app.request('/api/v1/packages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'pkg-gamma', ownerOrg: org3.id }),
      })

      const res = await app.request(
        '/api/v1/packages?organization=filter-org-alpha&organization=filter-org-beta'
      )
      const body = await res.json()
      expect(body.total).toBe(2)
      const names = body.items.map((i: { name: string }) => i.name).sort()
      expect(names).toEqual(['pkg-alpha', 'pkg-beta'])
    })

    it('should AND filter groups — only packages in ALL selected groups', async () => {
      const grp1 = await createGroup('environment')
      const grp2 = await createGroup('transport')
      const grp3 = await createGroup('health')

      const resA = await createPackage({ name: 'pkg-env-trans' })
      const pkgA = await resA.json()
      const resB = await createPackage({ name: 'pkg-env-only' })
      const pkgB = await resB.json()
      const resC = await createPackage({ name: 'pkg-trans-health' })
      const pkgC = await resC.json()

      await db.insert(packageGroup).values([
        { packageId: pkgA.id, groupId: grp1.id },
        { packageId: pkgA.id, groupId: grp2.id },
        { packageId: pkgB.id, groupId: grp1.id },
        { packageId: pkgC.id, groupId: grp2.id },
        { packageId: pkgC.id, groupId: grp3.id },
      ])

      const res = await app.request('/api/v1/packages?groups=environment&groups=transport')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('pkg-env-trans')
    })

    it('should AND across categories — tags AND formats', async () => {
      const resA = await createPackage({ name: 'pkg-env-csv', tags: [{ name: 'env' }] })
      const pkgA = await resA.json()
      await createResource(pkgA.id, { name: 'a.csv', format: 'CSV' })

      const resB = await createPackage({ name: 'pkg-env-json', tags: [{ name: 'env' }] })
      const pkgB = await resB.json()
      await createResource(pkgB.id, { name: 'b.json', format: 'JSON' })

      const resC = await createPackage({ name: 'pkg-health-csv', tags: [{ name: 'health' }] })
      const pkgC = await resC.json()
      await createResource(pkgC.id, { name: 'c.csv', format: 'CSV' })

      const res = await app.request('/api/v1/packages?tags=env&res_format=CSV')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('pkg-env-csv')
    })

    it('should return empty when AND conditions cannot be satisfied', async () => {
      await createPackage({ name: 'pkg-a', tags: [{ name: 'env' }] })
      await createPackage({ name: 'pkg-b', tags: [{ name: 'health' }] })

      const res = await app.request('/api/v1/packages?tags=env&tags=health')
      const body = await res.json()
      expect(body.total).toBe(0)
    })
  })

  describe('Private package visibility', () => {
    it('should hide private packages from unauthenticated list', async () => {
      await createPackage({ name: 'public-pkg', private: false })
      await createPackage({ name: 'private-pkg', private: true })

      const noAuthApp = createTestApp(db, { user: null, search })
      const res = await noAuthApp.request('/api/v1/packages')
      const body = await res.json()

      expect(body.total).toBe(1)
      expect(body.items).toHaveLength(1)
      expect(body.items[0].name).toBe('public-pkg')
    })

    it('should show private packages to sysadmin in list', async () => {
      await createPackage({ name: 'public-pkg2', private: false })
      await createPackage({ name: 'private-pkg2', private: true })

      const res = await app.request('/api/v1/packages')
      const body = await res.json()

      expect(body.total).toBe(2)
    })

    it('should return 404 for private package detail to unauthenticated user', async () => {
      await createPackage({ name: 'secret-pkg', private: true })

      const noAuthApp = createTestApp(db, { user: null, search })
      const res = await noAuthApp.request('/api/v1/packages/secret-pkg')
      expect(res.status).toBe(404)
    })

    it('should return 404 for private package detail to non-member', async () => {
      await createPackage({ name: 'secret-pkg2', private: true })

      const regularApp = createTestApp(db, {
        user: {
          id: '00000000-0000-0000-0000-000000000099',
          email: 'regular@example.com',
          name: 'regular',
          sysadmin: false,
        },
      })
      const res = await regularApp.request('/api/v1/packages/secret-pkg2')
      expect(res.status).toBe(404)
    })

    it('should show private package detail to sysadmin', async () => {
      await createPackage({ name: 'secret-pkg3', private: true })

      const res = await app.request('/api/v1/packages/secret-pkg3')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('secret-pkg3')
    })

    it('should answer writes to a private package from a non-member as 404, like the read', async () => {
      const pkg = await (await createPackage({ name: 'secret-write-pkg', private: true })).json()
      const jsonBody = (body: unknown) => ({
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      const put = await outsiderApp.request('/api/v1/packages/secret-write-pkg', {
        method: 'PUT',
        ...jsonBody({ title: 'x' }),
      })
      expect(put.status).toBe(404)
      const del = await outsiderApp.request('/api/v1/packages/secret-write-pkg', {
        method: 'DELETE',
      })
      expect(del.status).toBe(404)
      const addResource = await outsiderApp.request(`/api/v1/packages/${pkg.id}/resources`, {
        method: 'POST',
        ...jsonBody({ url: 'https://example.com/a.csv' }),
      })
      expect(addResource.status).toBe(404)
      const reorder = await outsiderApp.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        ...jsonBody({ resourceIds: ['00000000-0000-4000-8000-000000000001'] }),
      })
      expect(reorder.status).toBe(404)

      // Deleted: purge and restore answer the same
      await app.request('/api/v1/packages/secret-write-pkg', { method: 'DELETE' })
      for (const action of ['purge', 'restore']) {
        const res = await outsiderApp.request(`/api/v1/packages/secret-write-pkg/${action}`, {
          method: 'POST',
          ...jsonBody({}),
        })
        expect(res.status).toBe(404)
      }
    })

    it('should keep 403 for a member who can see a private package but not edit it', async () => {
      await createPackage({ name: 'secret-member-pkg', private: true })
      await db.execute(
        sql`INSERT INTO user_org_membership (user_id, organization_id, role)
            VALUES (${OUTSIDER_USER_ID}, ${testOrgId}, 'member')
            ON CONFLICT DO NOTHING`
      )

      const res = await outsiderApp.request('/api/v1/packages/secret-member-pkg', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'x' }),
      })
      expect(res.status).toBe(403)
    })
  })

  describe('POST /api/v1/packages/:nameOrId/restore', () => {
    it('should reject unauthenticated requests', async () => {
      const unauthApp = createTestApp(db, { user: null, search })
      const res = await unauthApp.request('/api/v1/packages/any-pkg/restore', { method: 'POST' })
      expect(res.status).toBe(401)
    })

    it('should let an org editor restore, and not a member', async () => {
      await createPackage({ name: 'editor-restore-pkg' })
      await app.request('/api/v1/packages/editor-restore-pkg', { method: 'DELETE' })

      // Create an editor user
      const editorId = '00000000-0000-0000-0000-000000000097'
      await db.execute(
        sql`INSERT INTO "user" (id, name, email, "emailVerified", state, role, "createdAt", "updatedAt")
            VALUES (${editorId}, 'editor-user', 'editor@example.com', false, 'active', 'user', NOW(), NOW())
            ON CONFLICT (id) DO NOTHING`
      )
      await db.execute(
        sql`INSERT INTO user_org_membership (user_id, organization_id, role)
            VALUES (${editorId}, ${testOrgId}, 'member')
            ON CONFLICT DO NOTHING`
      )

      const editorApp = createTestApp(db, {
        user: {
          id: editorId,
          email: 'editor@example.com',
          name: 'editor-user',
          sysadmin: false,
        },
        search,
      })

      const restore = () =>
        editorApp.request('/api/v1/packages/editor-restore-pkg/restore', { method: 'POST' })
      expect((await restore()).status).toBe(403)

      await db.execute(
        sql`UPDATE user_org_membership SET role = 'editor' WHERE user_id = ${editorId}`
      )
      const listed = await editorApp.request('/api/v1/packages?my_org=true&state=deleted')
      expect((await listed.json()).items).toEqual([
        expect.objectContaining({ name: 'editor-restore-pkg', deletedAt: expect.any(String) }),
      ])
      expect((await restore()).status).toBe(200)
    })

    it('should restore a soft-deleted package', async () => {
      await createPackage({ name: 'restore-pkg' })

      // Soft-delete
      const deleteRes = await app.request('/api/v1/packages/restore-pkg', { method: 'DELETE' })
      expect(deleteRes.status).toBe(200)

      // Restore
      const restoreRes = await app.request('/api/v1/packages/restore-pkg/restore', {
        method: 'POST',
      })
      expect(restoreRes.status).toBe(200)
      const body = await restoreRes.json()
      expect(body.state).toBe('active')

      // Verify it's visible again
      const getRes = await app.request('/api/v1/packages/restore-pkg')
      expect(getRes.status).toBe(200)
    })

    it('should restore off the site when asked, so it can be fixed before publishing', async () => {
      await createPackage({ name: 'restore-private-pkg' })
      await app.request('/api/v1/packages/restore-private-pkg', { method: 'DELETE' })

      const res = await app.request('/api/v1/packages/restore-private-pkg/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ private: true }),
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.state).toBe('active')
      expect(body.private).toBe(true)
    })

    it('should keep the deleted visibility when the restore says nothing', async () => {
      await createPackage({ name: 'restore-keeps-visibility-pkg', private: true })
      await app.request('/api/v1/packages/restore-keeps-visibility-pkg', { method: 'DELETE' })

      const res = await app.request('/api/v1/packages/restore-keeps-visibility-pkg/restore', {
        method: 'POST',
      })
      expect(res.status).toBe(200)
      expect((await res.json()).private).toBe(true)
    })

    it('should re-run the sync for an already-active package instead of 404ing', async () => {
      // The transition commits before the search sync, so re-sending the
      // request is the only way to retry a sync that failed after it
      await createPackage({ name: 'active-restore-pkg', private: true })

      const res = await app.request('/api/v1/packages/active-restore-pkg/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ private: false }),
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.state).toBe('active')
      // A retry is not a way to change the visibility of a package already back
      expect(body.private).toBe(true)
    })

    it('should read an empty body as the restore that carries no options', async () => {
      // How a client that sets the JSON content-type on every POST sends one
      await createPackage({ name: 'restore-empty-body-pkg' })
      await app.request('/api/v1/packages/restore-empty-body-pkg', { method: 'DELETE' })

      const res = await app.request('/api/v1/packages/restore-empty-body-pkg/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      expect(res.status).toBe(200)
      expect((await res.json()).state).toBe('active')
    })

    it('should answer a body it cannot parse with 400, not 500', async () => {
      await createPackage({ name: 'restore-bad-body-pkg' })
      await app.request('/api/v1/packages/restore-bad-body-pkg', { method: 'DELETE' })

      const res = await app.request('/api/v1/packages/restore-bad-body-pkg/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      })
      expect(res.status).toBe(400)
      expect((await res.json()).title).toBe('VALIDATION_ERROR')
    })

    /**
     * A deleted package whose resource holds an object but never got a version:
     * Version is non-critical, and the content of such a resource is indexed all
     * the same — the rebuild has to cover it.
     */
    async function deletedPackageWithStoredResource(name: string) {
      const pkg = await (await createPackage({ name })).json()
      const res = await (
        await createResource(pkg.id, { url: 'https://example.com/data.csv', format: 'CSV' })
      ).json()
      await db.execute(sql`UPDATE resource SET storage_key = 'resources/x' WHERE id = ${res.id}`)
      await app.request(`/api/v1/packages/${pkg.id}`, { method: 'DELETE' })
      return { pkg, resourceId: res.id as string }
    }

    it('should retry the rebuild after the enqueue failed', async () => {
      const { pkg } = await deletedPackageWithStoredResource('restore-retry-pkg')

      const enqueueMock = vi.mocked(mockQueue.enqueueMany)
      enqueueMock.mockRejectedValueOnce(new Error('queue unavailable'))
      const failed = await app.request(`/api/v1/packages/${pkg.id}/restore`, { method: 'POST' })
      expect(failed.status).toBe(500)

      // The restore itself committed — the same request is the retry path
      enqueueMock.mockClear()
      const retried = await app.request(`/api/v1/packages/${pkg.id}/restore`, { method: 'POST' })
      expect(retried.status).toBe(200)
      expect(enqueueMock).toHaveBeenCalled()
    })

    it('should reject restore when the owner org is not active (purge claim race)', async () => {
      const orgId = await ensureTestOrg()
      await createPackage({ name: 'org-purging-restore-pkg' })
      await app.request('/api/v1/packages/org-purging-restore-pkg', { method: 'DELETE' })

      // Simulate the org being claimed by an in-flight purge (deleted -> purging).
      await db.execute(sql`UPDATE organization SET state = 'purging' WHERE id = ${orgId}`)

      const res = await app.request('/api/v1/packages/org-purging-restore-pkg/restore', {
        method: 'POST',
      })
      expect(res.status).toBe(409)
    })

    it('should return 404 for non-existent package', async () => {
      const res = await app.request('/api/v1/packages/non-existent/restore', { method: 'POST' })
      expect(res.status).toBe(404)
    })

    it('should re-index package in search after restore', async () => {
      await createPackage({ name: 'reindex-restore-pkg' })

      await app.request('/api/v1/packages/reindex-restore-pkg', { method: 'DELETE' })

      // Search should not find it
      const searchBefore = await app.request('/api/v1/packages?q=reindex-restore-pkg')
      const beforeBody = await searchBefore.json()
      expect(beforeBody.items).toHaveLength(0)

      // Restore
      await app.request('/api/v1/packages/reindex-restore-pkg/restore', { method: 'POST' })

      // Search should find it again
      const searchAfter = await app.request('/api/v1/packages?q=reindex-restore-pkg')
      const afterBody = await searchAfter.json()
      expect(afterBody.items.length).toBeGreaterThan(0)
    })

    it('should bring the resource docs back too, not just the package', async () => {
      const pkgRes = await createPackage({ name: 'reindex-resources-restore-pkg' })
      const pkg = await pkgRes.json()
      const resRes = await createResource(pkg.id, {
        url: 'https://example.com/data.csv',
        format: 'CSV',
        name: 'linked data',
      })
      const res = await resRes.json()

      // Delete takes the package's resource and content docs with it, so the
      // restore has to rebuild them — the metadata sync alone would leave the
      // dataset searchable with none of its resources
      await app.request(`/api/v1/packages/${pkg.id}`, { method: 'DELETE' })

      const indexSpy = vi.spyOn(search, 'bulkIndexResources')
      const enqueueMock = vi.mocked(mockQueue.enqueue)
      enqueueMock.mockClear()
      try {
        const restored = await app.request(`/api/v1/packages/${pkg.id}/restore`, { method: 'POST' })
        expect(restored.status).toBe(200)
        expect(indexSpy).toHaveBeenCalledWith([expect.objectContaining({ id: res.id })])
        // This one never produced content, so there is nothing to rebuild from
        expect(enqueueMock).not.toHaveBeenCalled()
      } finally {
        indexSpy.mockRestore()
      }
    })

    it('should stop the rows claiming an index the delete took away', async () => {
      // The pipeline run a restore enqueues reads that claim to decide it has
      // nothing to index again — left standing, the resources come back
      // unsearchable
      const pkg = await (await createPackage({ name: 'restore-claims-pkg' })).json()
      const res = await (
        await createResource(pkg.id, { url: 'https://example.com/data.csv', format: 'CSV' })
      ).json()
      await db.execute(
        sql`UPDATE resource_pipeline
            SET metadata = '{"sourceHash": "abc", "contentIndexed": true}'::jsonb
            WHERE resource_id = ${res.id}`
      )

      // Deleting takes the content documents with it
      await app.request(`/api/v1/packages/${pkg.id}`, { method: 'DELETE' })

      const [row] = (
        await db.execute(
          sql`SELECT metadata ->> 'contentIndexed' AS indexed, metadata ->> 'sourceHash' AS source
              FROM resource_pipeline WHERE resource_id = ${res.id}`
        )
      ).rows
      expect(row).toEqual({ indexed: 'false', source: 'abc' })
    })

    it('should rebuild from the stored content rather than fetching the url again', async () => {
      const { pkg, resourceId } = await deletedPackageWithStoredResource('restore-no-refetch-pkg')

      const enqueueMock = vi.mocked(mockQueue.enqueueMany)
      enqueueMock.mockClear()
      const restored = await app.request(`/api/v1/packages/${pkg.id}/restore`, { method: 'POST' })
      expect(restored.status).toBe(200)

      // Restoring must not republish whatever the source serves now (ADR-044 §4)
      const runs = enqueueMock.mock.calls
        .flatMap((call) => call[1] as { resourceId?: string }[])
        .filter((run) => run.resourceId === resourceId)
      expect(runs).toEqual([expect.objectContaining({ rebuildOnly: true })])
    })
  })

  describe('Deleted package access control', () => {
    it('should deny non-member access to deleted public package', async () => {
      await createPackage({ name: 'deleted-access-pkg' })

      // Soft-delete
      await app.request('/api/v1/packages/deleted-access-pkg', { method: 'DELETE' })

      // Non-member user tries to access deleted package
      const otherUserApp = createTestApp(db, {
        user: {
          id: '00000000-0000-0000-0000-000000000099',
          email: 'other@example.com',
          name: 'other-user',
          sysadmin: false,
        },
        search,
      })

      const res = await otherUserApp.request('/api/v1/packages/deleted-access-pkg?state=deleted')
      expect(res.status).toBe(404)
    })

    it('should allow org member access to deleted package', async () => {
      await createPackage({ name: 'deleted-member-pkg' })

      await app.request('/api/v1/packages/deleted-member-pkg', { method: 'DELETE' })

      // Create a member user and add to the org as 'member' role
      const memberId = '00000000-0000-0000-0000-000000000098'
      await db.execute(
        sql`INSERT INTO "user" (id, name, email, "emailVerified", state, role, "createdAt", "updatedAt")
            VALUES (${memberId}, 'member-user', 'member@example.com', false, 'active', 'user', NOW(), NOW())
            ON CONFLICT (id) DO NOTHING`
      )
      await db.execute(
        sql`INSERT INTO user_org_membership (user_id, organization_id, role)
            VALUES (${memberId}, ${testOrgId}, 'member')
            ON CONFLICT DO NOTHING`
      )

      const memberApp = createTestApp(db, {
        user: {
          id: memberId,
          email: 'member@example.com',
          name: 'member-user',
          sysadmin: false,
        },
        search,
      })

      const res = await memberApp.request('/api/v1/packages/deleted-member-pkg?state=deleted')
      expect(res.status).toBe(200)
    })

    it('should allow sysadmin access to deleted package', async () => {
      await createPackage({ name: 'deleted-admin-pkg' })

      await app.request('/api/v1/packages/deleted-admin-pkg', { method: 'DELETE' })

      // sysadmin (default test user) should be able to access
      const res = await app.request('/api/v1/packages/deleted-admin-pkg?state=deleted')
      expect(res.status).toBe(200)
    })
  })

  describe('ownerOrg transfer (SEC-003)', () => {
    it('should reject transfer to org where user is not editor', async () => {
      await createPackage({ name: 'transfer-pkg' })
      const orgId = await ensureTestOrg()

      // Create a second org (outsider has no membership)
      const org2Res = await app.request('/api/v1/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'target-org' }),
      })
      const org2 = await org2Res.json()

      // Add outsider as editor in source org so they can initiate the update
      await app.request(`/api/v1/organizations/${orgId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'editor' }),
      })

      // Outsider tries to transfer package to org2 (no membership)
      const res = await outsiderApp.request('/api/v1/packages/transfer-pkg', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'transfer-pkg', ownerOrg: org2.id }),
      })
      expect(res.status).toBe(403)
    })

    it('should allow transfer when user is editor in both orgs', async () => {
      await createPackage({ name: 'transfer-pkg2' })
      const orgId = await ensureTestOrg()

      const org2Res = await app.request('/api/v1/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'target-org2' }),
      })
      const org2 = await org2Res.json()

      // Add outsider as editor in both orgs
      await app.request(`/api/v1/organizations/${orgId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'editor' }),
      })
      await app.request(`/api/v1/organizations/${org2.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'editor' }),
      })

      const res = await outsiderApp.request('/api/v1/packages/transfer-pkg2', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'transfer-pkg2', ownerOrg: org2.id }),
      })
      expect(res.status).toBe(200)
    })
  })

  describe('ownerOrg null guard (SEC-005)', () => {
    it('should reject non-sysadmin updating a package without ownerOrg', async () => {
      // Create package via sysadmin, then remove ownerOrg directly in DB
      const createRes = await createPackage({ name: 'no-org-pkg' })
      const pkg = await createRes.json()
      await db.execute(sql`UPDATE package SET owner_org = NULL WHERE id = ${pkg.id}`)

      // Outsider is not a sysadmin — should be rejected regardless of org membership
      const res = await outsiderApp.request('/api/v1/packages/no-org-pkg', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'no-org-pkg', ownerOrg: testOrgId }),
      })
      expect(res.status).toBe(403)
    })

    it('should allow sysadmin to update a package without ownerOrg', async () => {
      const createRes = await createPackage({ name: 'no-org-pkg2' })
      const pkg = await createRes.json()
      await db.execute(sql`UPDATE package SET owner_org = NULL WHERE id = ${pkg.id}`)

      const res = await app.request('/api/v1/packages/no-org-pkg2', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'no-org-pkg2', ownerOrg: testOrgId }),
      })
      expect(res.status).toBe(200)
    })

    it('should reject non-sysadmin deleting a package without ownerOrg', async () => {
      const createRes = await createPackage({ name: 'no-org-del-pkg' })
      const pkg = await createRes.json()
      await db.execute(sql`UPDATE package SET owner_org = NULL WHERE id = ${pkg.id}`)

      const res = await outsiderApp.request('/api/v1/packages/no-org-del-pkg', {
        method: 'DELETE',
      })
      expect(res.status).toBe(403)
    })
  })

  // The search adapter classifies a backend outage (timeout / circuit breaker / node
  // down) as ServiceUnavailableError; the route propagates it as a 503 Problem Details
  // rather than a 500 the client would render as "no results". Unexpected errors stay 500.
  describe('GET /api/v1/packages — search backend failure', () => {
    const unavailableApp = createTestApp(db, {
      search: {
        ...mockSearch,
        search: async () => {
          throw new ServiceUnavailableError('Search is temporarily unavailable')
        },
      },
    })
    const buggyApp = createTestApp(db, {
      search: {
        ...mockSearch,
        search: async () => {
          throw new Error('unexpected parsing bug')
        },
      },
    })

    it('should return 503 Problem Details when the backend is unavailable', async () => {
      const res = await unavailableApp.request('/api/v1/packages?q=anything')
      expect(res.status).toBe(503)

      const body = await res.json()
      expect(body.title).toBe('SERVICE_UNAVAILABLE')
      expect(body.status).toBe(503)
    })

    it('should not mask an unexpected search error as 503 (stays 500)', async () => {
      const res = await buggyApp.request('/api/v1/packages?q=anything')
      expect(res.status).toBe(500)
    })
  })

  describe('Draft packages (ADR-039)', () => {
    async function createDraft(data: Record<string, unknown> = {}, requestApp: typeof app = app) {
      const res = await requestApp.request('/api/v1/packages/drafts', json(data))
      expect(res.status).toBe(201)
      return res.json()
    }

    it('writes through one connection, the permission check included', async () => {
      const ownerOrg = await ensureTestOrg()
      const draft = await createDraft({ name: 'one-connection', ownerOrg, licenseId: 'cc-by' })
      const joined = await app.request(
        `/api/v1/organizations/${ownerOrg}/members`,
        json({ user_id: OUTSIDER_USER_ID, role: 'admin' })
      )
      expect(joined.status).toBe(201)
      // With a second connection never to be had, a write that needs one fails
      const pool = new Pool({
        connectionString: getTestDatabaseUrl(),
        max: 1,
        connectionTimeoutMillis: 3_000,
      })
      const single = drizzle(pool, { schema })
      const editorApp = createTestApp(single, {
        search: new PostgresSearchAdapter(single),
        user: member,
      })
      const send = async (method: string, path = '', body: Record<string, unknown> = {}) =>
        (await editorApp.request(`/api/v1/packages/${draft.id}${path}`, { ...json(body), method }))
          .status

      try {
        expect(await send('POST', '/publish')).toBe(200)
        // The role in the target organization is checked as well
        expect(await send('PUT', '', { ownerOrg: crypto.randomUUID() })).toBe(403)
        expect(await send('PUT', '', { name: 'one-connection', ownerOrg })).toBe(200)
        expect(await send('DELETE')).toBe(200)
        expect(await send('POST', '/restore')).toBe(200)
      } finally {
        await pool.end()
      }
    })

    it('should create a draft with a placeholder name from an empty body', async () => {
      const draft = await createDraft()
      expect(draft.state).toBe('draft')
      expect(draft.name).toMatch(/^untitled-[0-9a-f]{8}$/)
      expect(draft.ownerOrg).toBeNull()
    })

    it('should keep drafts out of the public list and default GET', async () => {
      const draft = await createDraft({ name: 'hidden-draft' })

      const list = await app.request('/api/v1/packages')
      expect((await list.json()).total).toBe(0)

      const show = await app.request(`/api/v1/packages/${draft.id}`)
      expect(show.status).toBe(404)

      // CKAN compat show goes through the same active-only path
      const ckan = await app.request(`/api/3/action/package_show?id=${draft.id}`)
      expect(ckan.status).toBe(404)
    })

    it('should show a draft to its creator via state=draft', async () => {
      const draft = await createDraft({}, outsiderApp)

      const show = await outsiderApp.request(`/api/v1/packages/${draft.id}?state=draft`)
      expect(show.status).toBe(200)
      expect((await show.json()).state).toBe('draft')
    })

    it('should hide a draft from non-creators without org access', async () => {
      // Created by the sysadmin test user; the outsider has no membership
      const draft = await createDraft()

      const show = await outsiderApp.request(`/api/v1/packages/${draft.id}?state=draft`)
      expect(show.status).toBe(404)

      // Writes answer as the read does, so they do not confirm the draft exists
      const publish = await outsiderApp.request(`/api/v1/packages/${draft.id}/publish`, {
        method: 'POST',
      })
      expect(publish.status).toBe(404)

      const del = await outsiderApp.request(`/api/v1/packages/${draft.id}`, {
        method: 'DELETE',
      })
      expect(del.status).toBe(404)
    })

    it('should list only accessible drafts with state=draft', async () => {
      await createDraft({ name: 'admin-draft' })
      const outsiderDraft = await createDraft({}, outsiderApp)

      const res = await outsiderApp.request('/api/v1/packages?state=draft')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].id).toBe(outsiderDraft.id)

      // Sysadmin sees every draft
      const adminRes = await app.request('/api/v1/packages?state=draft')
      expect((await adminRes.json()).total).toBe(2)
    })

    it('should reject publishing without a real name, ownerOrg or license', async () => {
      const draft = await createDraft()

      let res = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(res.status).toBe(400)
      expect((await res.json()).detail).toContain('name')

      // Real name, still no ownerOrg
      await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ name: 'named-draft' }),
        method: 'PUT',
      })
      res = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(res.status).toBe(400)
      expect((await res.json()).detail).toContain('organization')

      // Name and ownerOrg set, still no license
      const orgId = await ensureTestOrg()
      await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ ownerOrg: orgId }),
        method: 'PUT',
      })
      res = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(res.status).toBe(400)
      expect((await res.json()).detail).toContain('license')
    })

    it('should publish a complete draft and make it publicly visible', async () => {
      const orgId = await ensureTestOrg()
      const draft = await createDraft({ name: 'ready-draft', ownerOrg: orgId, licenseId: 'cc-by' })

      const res = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(res.status).toBe(200)
      expect((await res.json()).state).toBe('active')

      const show = await app.request(`/api/v1/packages/ready-draft`)
      expect(show.status).toBe(200)
    })

    it("leaves none of its resources' search documents marked once published", async () => {
      // Publish writes them all under the sync lock; a mark left behind would
      // have the sweep write them again for nothing
      const orgId = await ensureTestOrg()
      const draft = await createDraft({ name: 'marked-draft', ownerOrg: orgId, licenseId: 'cc-by' })
      const created = await app.request(
        `/api/v1/packages/${draft.id}/resources`,
        json({ name: 'r.csv', format: 'CSV' })
      )
      expect(created.status).toBe(201)

      const res = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(res.status).toBe(200)

      const rows = await db.execute(
        sql`SELECT count(*)::int AS n FROM resource WHERE package_id = ${draft.id} AND doc_sync_due_at IS NOT NULL`
      )
      expect((rows.rows[0] as { n: number }).n).toBe(0)
    })

    it('should reject publish by a creator who lost editor rights in ownerOrg', async () => {
      const orgId = await ensureTestOrg()
      await app.request(
        `/api/v1/organizations/${orgId}/members`,
        json({ user_id: OUTSIDER_USER_ID, role: 'editor' })
      )
      const draft = await createDraft(
        { name: 'orphaned-creator-draft', ownerOrg: orgId },
        outsiderApp
      )

      // The creator is removed from the org after ownerOrg was set
      await db.execute(
        sql`DELETE FROM user_org_membership
            WHERE user_id = ${OUTSIDER_USER_ID} AND organization_id = ${orgId}`
      )

      const res = await outsiderApp.request(`/api/v1/packages/${draft.id}/publish`, {
        method: 'POST',
      })
      expect(res.status).toBe(403)
    })

    it('should allow publish by an editor of ownerOrg', async () => {
      const orgId = await ensureTestOrg()
      await app.request(
        `/api/v1/organizations/${orgId}/members`,
        json({ user_id: OUTSIDER_USER_ID, role: 'editor' })
      )
      const draft = await createDraft(
        { name: 'editor-publish-draft', ownerOrg: orgId, licenseId: 'cc-by' },
        outsiderApp
      )

      const res = await outsiderApp.request(`/api/v1/packages/${draft.id}/publish`, {
        method: 'POST',
      })
      expect(res.status).toBe(200)
      expect((await res.json()).state).toBe('active')
    })

    it('should allow re-publishing an active package and re-run the sync (idempotent)', async () => {
      const orgId = await ensureTestOrg()
      const draft = await createDraft({
        name: 'republish-draft',
        ownerOrg: orgId,
        licenseId: 'cc-by',
      })

      const first = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(first.status).toBe(200)

      // A second publish is the retry entry point for a failed publish-time sync
      const indexSpy = vi.spyOn(search, 'bulkIndexPackages')
      try {
        const again = await app.request(`/api/v1/packages/${draft.id}/publish`, {
          method: 'POST',
        })
        expect(again.status).toBe(200)
        expect((await again.json()).state).toBe('active')
        expect(indexSpy).toHaveBeenCalledWith([expect.objectContaining({ id: draft.id })])
      } finally {
        indexSpy.mockRestore()
      }
    })

    it('should fail publish when the pipeline enqueue fails, and allow a retry', async () => {
      const orgId = await ensureTestOrg()
      const draft = await createDraft({
        name: 'enqueue-fail-draft',
        ownerOrg: orgId,
        licenseId: 'cc-by',
      })
      const resourceRes = await createResource(draft.id, {
        url: 'https://example.com/data.csv',
        format: 'CSV',
        name: 'linked data',
      })
      expect(resourceRes.status).toBe(201)

      // Queue outage: publish must not report success while the content
      // indexing job was never enqueued
      const enqueueMock = vi.mocked(mockQueue.enqueueMany)
      enqueueMock.mockRejectedValueOnce(new Error('queue unavailable'))
      const failed = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(failed.status).toBe(500)

      // The transition itself committed — the same request is the retry path
      const callsAfterFailure = enqueueMock.mock.calls.length
      const retried = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(retried.status).toBe(200)
      expect((await retried.json()).state).toBe('active')
      expect(enqueueMock.mock.calls.length).toBeGreaterThan(callsAfterFailure)
    })

    it('should return 404 when publishing a deleted or purging package', async () => {
      const pkgRes = await createPackage({ name: 'publish-deleted-pkg' })
      const pkg = await pkgRes.json()
      await app.request(`/api/v1/packages/${pkg.id}`, { method: 'DELETE' })

      const deleted = await app.request(`/api/v1/packages/${pkg.id}/publish`, { method: 'POST' })
      expect(deleted.status).toBe(404)

      await db.execute(sql`UPDATE package SET state = 'purging' WHERE id = ${pkg.id}`)
      const purging = await app.request(`/api/v1/packages/${pkg.id}/publish`, { method: 'POST' })
      expect(purging.status).toBe(404)
    })

    it('should update a draft without name/ownerOrg but require them for active packages', async () => {
      const draft = await createDraft()
      const res = await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ title: 'WIP title' }),
        method: 'PUT',
      })
      expect(res.status).toBe(200)
      expect((await res.json()).title).toBe('WIP title')

      const pkgRes = await createPackage({ name: 'strict-pkg' })
      const pkg = await pkgRes.json()
      const bad = await app.request(`/api/v1/packages/${pkg.id}`, {
        ...json({ title: 'no name' }),
        method: 'PUT',
      })
      expect(bad.status).toBe(400)
    })

    it('should apply a partial PUT to a draft without wiping unspecified fields', async () => {
      const orgId = await ensureTestOrg()
      const draft = await createDraft({
        name: 'partial-put-draft',
        ownerOrg: orgId,
        notes: 'keep these notes',
        private: true,
        extras: { source: 'survey' },
        tags: [{ name: 'draft-tag' }],
      })

      const res = await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ title: 'WIP title only' }),
        method: 'PUT',
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.title).toBe('WIP title only')
      expect(body.notes).toBe('keep these notes')
      expect(body.private).toBe(true)
      expect(body.extras).toEqual({ source: 'survey' })
      expect(body.name).toBe('partial-put-draft')
      expect(body.ownerOrg).toBe(orgId)

      const detail = await app.request(`/api/v1/packages/${draft.id}?state=draft`)
      const detailBody = await detail.json()
      expect(detailBody.tags.map((t: { name: string }) => t.name)).toEqual(['draft-tag'])

      // Explicit null still clears a field on a draft
      const clear = await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ notes: null }),
        method: 'PUT',
      })
      expect(clear.status).toBe(200)
      expect((await clear.json()).notes).toBeNull()
    })

    it('should reset a draft name to a fresh placeholder via name: null and re-block publish', async () => {
      const orgId = await ensureTestOrg()
      const draft = await createDraft({
        name: 'reset-name-draft',
        ownerOrg: orgId,
        licenseId: 'cc-by',
      })

      const res = await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ name: null }),
        method: 'PUT',
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.name).toMatch(/^untitled-[0-9a-f]{8}$/)
      expect(body.name).not.toBe('reset-name-draft')

      // Back to "unnamed": the publish gate blocks the draft again
      const publish = await app.request(`/api/v1/packages/${draft.id}/publish`, { method: 'POST' })
      expect(publish.status).toBe(400)

      // Active packages reject an explicit null name
      const pkgRes = await createPackage({ name: 'null-name-active-pkg' })
      const pkg = await pkgRes.json()
      const bad = await app.request(`/api/v1/packages/${pkg.id}`, {
        ...json({ name: null, ownerOrg: pkg.ownerOrg }),
        method: 'PUT',
      })
      expect(bad.status).toBe(400)
    })

    it('should page drafts that share a timestamp without repeating or skipping one', async () => {
      for (const name of ['tie-draft-a', 'tie-draft-b', 'tie-draft-c']) await createDraft({ name })
      await tieOnUpdated(['tie-draft-a', 'tie-draft-b', 'tie-draft-c'])

      expect(await pagedField(app, '/api/v1/packages?state=draft', 'name', 2)).toEqual([
        'tie-draft-c',
        'tie-draft-b',
        'tie-draft-a',
      ])
    })

    it('should apply q, organization, and sort filters to the draft listing', async () => {
      const orgId = await ensureTestOrg()
      await createDraft({ name: 'draft-population', title: 'Population Draft' })
      await createDraft({ name: 'draft-weather', ownerOrg: orgId })

      const byQ = await app.request('/api/v1/packages?state=draft&q=population')
      const qBody = await byQ.json()
      expect(qBody.total).toBe(1)
      expect(qBody.items[0].name).toBe('draft-population')

      const byOrg = await app.request('/api/v1/packages?state=draft&organization=test-org-pkg')
      const orgBody = await byOrg.json()
      expect(orgBody.total).toBe(1)
      expect(orgBody.items[0].name).toBe('draft-weather')

      const ascRes = await app.request('/api/v1/packages?state=draft&sort_by=name&sort_order=asc')
      expect((await ascRes.json()).items.map((i: { name: string }) => i.name)).toEqual([
        'draft-population',
        'draft-weather',
      ])
      const descRes = await app.request('/api/v1/packages?state=draft&sort_by=name&sort_order=desc')
      expect((await descRes.json()).items.map((i: { name: string }) => i.name)).toEqual([
        'draft-weather',
        'draft-population',
      ])
    })

    it('narrows the draft listing to the drafts in every category asked for', async () => {
      for (const name of ['grp-draft-a', 'grp-draft-b'])
        await app.request('/api/v1/groups', json({ name, title: name }))
      const [a, b] = [{ name: 'grp-draft-a' }, { name: 'grp-draft-b' }]
      await createDraft({ name: 'draft-none' })
      await createDraft({ name: 'draft-a', groups: [a] })
      await createDraft({ name: 'draft-ab', groups: [a, b] })
      await createDraft({ name: 'draft-outsider', groups: [a] }, outsiderApp)

      const names = async (query: string, requestApp = app) => {
        const res = await requestApp.request(`/api/v1/packages?state=draft&sort_by=name&${query}`)
        const { items, total } = await res.json()
        expect(total).toBe(items.length)
        return items.map((i: { name: string }) => i.name).sort()
      }
      expect(await names('groups=grp-draft-a')).toEqual(['draft-a', 'draft-ab', 'draft-outsider'])
      expect(await names('groups=grp-draft-a&groups=grp-draft-b')).toEqual(['draft-ab'])
      expect(await names('groups=grp-draft-b&groups=grp-draft-b')).toEqual(['draft-ab'])
      expect(await names('groups=grp-draft-a', outsiderApp)).toEqual(['draft-outsider'])

      expect((await app.request('/api/v1/groups/grp-draft-b', { method: 'DELETE' })).ok).toBe(true)
      expect(await names('groups=grp-draft-b')).toEqual([])
    })

    it('should reject unsupported filters on the draft listing', async () => {
      const res = await app.request('/api/v1/packages?state=draft&tags=env&my_org=true')
      expect(res.status).toBe(400)
      const detail = (await res.json()).detail
      expect(detail).toContain('tags')
      expect(detail).toContain('my_org')
    })

    it('should clear ownerOrg on a draft with explicit null but reject it for active packages', async () => {
      const orgId = await ensureTestOrg()
      const draft = await createDraft({ name: 'clear-org-draft', ownerOrg: orgId })

      const res = await app.request(`/api/v1/packages/${draft.id}`, {
        ...json({ ownerOrg: null }),
        method: 'PUT',
      })
      expect(res.status).toBe(200)
      expect((await res.json()).ownerOrg).toBeNull()

      const pkgRes = await createPackage({ name: 'active-null-org-pkg' })
      const pkg = await pkgRes.json()
      const bad = await app.request(`/api/v1/packages/${pkg.id}`, {
        ...json({ name: 'active-null-org-pkg', ownerOrg: null }),
        method: 'PUT',
      })
      expect(bad.status).toBe(400)
    })

    it('should keep full-replacement PUT semantics for active packages', async () => {
      await createPackage({
        name: 'active-replace-pkg',
        title: 'Original',
        private: true,
        extras: { a: 1 },
        tags: [{ name: 'old-tag' }],
      })
      const orgId = await ensureTestOrg()

      const res = await app.request('/api/v1/packages/active-replace-pkg', {
        ...json({ name: 'active-replace-pkg', ownerOrg: orgId }),
        method: 'PUT',
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.title).toBeNull()
      expect(body.private).toBe(false)
      expect(body.extras).toEqual({})

      const detail = await app.request('/api/v1/packages/active-replace-pkg')
      expect((await detail.json()).tags).toEqual([])
    })

    it('should not leak draft-only tags and formats into public aggregates', async () => {
      const pkgRes = await createPackage({
        name: 'facet-active-pkg',
        tags: [{ name: 'public-tag' }],
      })
      const pkg = await pkgRes.json()
      await createResource(pkg.id, { name: 'a.csv', format: 'CSV' })

      const orgId = await ensureTestOrg()
      const draft = await createDraft({
        name: 'facet-draft-pkg',
        ownerOrg: orgId,
        tags: [{ name: 'draft-only-tag' }],
      })
      await createResource(draft.id, { name: 'd.pdf', format: 'PDF' })

      const formatsRes = await app.request('/api/v1/resources/formats')
      const formats = await formatsRes.json()
      expect(formats).toContain('CSV')
      expect(formats).not.toContain('PDF')

      const listRes = await app.request('/api/v1/packages?include_facets=true')
      const facets = (await listRes.json()).facets
      const tagNames = facets.tags.map((t: { name: string }) => t.name)
      expect(tagNames).toContain('public-tag')
      expect(tagNames).not.toContain('draft-only-tag')
      const formatNames = facets.formats.map((f: { name: string }) => f.name)
      expect(formatNames).toContain('CSV')
      expect(formatNames).not.toContain('PDF')
    })

    it('should order facets by count, not by name', async () => {
      // Enriching with every active organization used to drop the counts'
      // order, leaving an empty organization above a used one
      const usedOrg = await ensureTestOrg()
      await app.request('/api/v1/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Sorts before the used org by name and by title, so only the count
        // ordering can put it second
        body: JSON.stringify({ name: 'aaa-empty-org', title: 'AAA Empty Org' }),
      })
      await createPackage({ name: 'facet-order-pkg', ownerOrg: usedOrg })

      const res = await app.request('/api/v1/packages?include_facets=true')
      const { organizations } = (await res.json()).facets

      expect(organizations[0].count).toBeGreaterThan(0)
      expect(organizations.at(-1)).toMatchObject({ name: 'aaa-empty-org', count: 0 })
    })

    it('should accept resources on a draft and restrict their visibility', async () => {
      const draft = await createDraft({}, outsiderApp)
      const resRes = await outsiderApp.request(
        `/api/v1/packages/${draft.id}/resources`,
        json({ name: 'draft-file.csv', format: 'CSV' })
      )
      expect(resRes.status).toBe(201)
      const resource = await resRes.json()

      // Creator can list and read
      const list = await outsiderApp.request(`/api/v1/packages/${draft.id}/resources`)
      expect(list.status).toBe(200)
      expect(await list.json()).toHaveLength(1)

      const mine = await outsiderApp.request(`/api/v1/resources/${resource.id}`)
      expect(mine.status).toBe(200)

      // Anonymous viewers get 404
      const anonApp = createTestApp(db, { search, user: null })
      const anon = await anonApp.request(`/api/v1/resources/${resource.id}`)
      expect(anon.status).toBe(404)
    })

    it('should not count draft packages in group dataset counts', async () => {
      await app.request('/api/v1/groups', json({ name: 'draft-grp', title: 'Draft Group' }))
      await createDraft({ groups: [{ name: 'draft-grp' }] })

      const res = await app.request('/api/v1/groups')
      const body = await res.json()
      const grp = body.items.find((g: { name: string }) => g.name === 'draft-grp')
      expect(grp.datasetCount).toBe(0)
    })

    it('should hard-delete a draft on DELETE (no trash)', async () => {
      const draft = await createDraft({ name: 'delete-me' })

      const del = await app.request(`/api/v1/packages/${draft.id}`, { method: 'DELETE' })
      expect(del.status).toBe(200)

      // Gone entirely — not in the trash either
      const showDeleted = await app.request(`/api/v1/packages/${draft.id}?state=deleted`)
      expect(showDeleted.status).toBe(404)
      const showDraft = await app.request(`/api/v1/packages/${draft.id}?state=draft`)
      expect(showDraft.status).toBe(404)
    })

    it('should surface purging rows in the draft listing for delete retry', async () => {
      // Crashed purge of the outsider's draft (row left 'purging')
      const stuck = await createDraft({ name: 'stuck-purge' }, outsiderApp)
      await db.execute(sql`UPDATE package SET state = 'purging' WHERE id = ${stuck.id}`)
      // A purging row of another creator must stay invisible
      const adminStuck = await createDraft({ name: 'admin-stuck-purge' })
      await db.execute(sql`UPDATE package SET state = 'purging' WHERE id = ${adminStuck.id}`)

      const res = await outsiderApp.request('/api/v1/packages?state=draft')
      const body = await res.json()
      expect(body.total).toBe(1)
      expect(body.items[0].id).toBe(stuck.id)
      expect(body.items[0].state).toBe('purging')

      // The edit path stays closed — the ?state=draft detail is draft-only
      const detail = await outsiderApp.request(`/api/v1/packages/${stuck.id}?state=draft`)
      expect(detail.status).toBe(404)
    })

    it('should finish purging a crashed draft purge on DELETE re-run', async () => {
      const draft = await createDraft({ name: 'crashed-purge' })

      // Simulate a purge that crashed after the claim (row left 'purging')
      await db.execute(sql`UPDATE package SET state = 'purging' WHERE id = ${draft.id}`)

      const del = await app.request(`/api/v1/packages/${draft.id}`, { method: 'DELETE' })
      expect(del.status).toBe(200)

      const rows = await db.execute(sql`SELECT state FROM package WHERE id = ${draft.id}`)
      expect(rows.rows).toHaveLength(0)
    })
  })
})
