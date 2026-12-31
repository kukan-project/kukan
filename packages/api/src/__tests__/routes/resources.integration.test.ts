import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { eq, inArray, sql } from 'drizzle-orm'
import { Readable } from 'stream'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import {
  job,
  orphanedObject,
  packageTable,
  resource as resourceTable,
  resourcePipeline,
  resourcePipelineStep,
  resourceVersion,
  userOrgMembership,
} from '@kukan/db'
import {
  detectContentType,
  getStorageKey,
  MAX_UPLOAD_SIZE,
  JSON_PREVIEW_LIMIT,
  MAX_ACTIVE_RESOURCES,
  PIPELINE_JOB_TYPE,
  problemTypeUri,
  TEXT_PREVIEW_LIMIT,
} from '@kukan/shared'
import type { ResourceColumnType } from '@kukan/shared'
import { PostgresJobQueue } from '@kukan/queue'
import { createTestApp, mockQueue, mockSearch, mockStorage } from '../test-helpers/test-app'
import { mapStorage, TEST_ACTOR } from '../test-helpers/fixtures'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { CLAIM_STALE_AFTER_MS } from '../../services/pipeline/pipeline-claim'
import { ResourceService } from '../../services/resource-service'
import { ARTIFACT_LINE_MAX_CHARS } from '@kukan/shared/lines-node'
import { encodeSectionCursor } from '../../services/document-text'
import {
  DOCUMENT_READ_CALLER_MAX,
  DOCUMENT_READ_MAX_CONCURRENT,
  SECTION_HEADING_MAX_CHARS,
} from '../../config'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  OUTSIDER_USER_ID,
  ensureOutsiderUser,
} from '../test-helpers/test-db'

const db = getTestDb()
const app = createTestApp(db)
const unauthApp = createTestApp(db, { user: null })
/** App with a mock storage that returns content (for preview tests) */
const storageWithContent = {
  ...mockStorage,
  download: async () => Readable.from(Buffer.from('fake-image-content')),
}
const appWithStorage = createTestApp(db, { storage: storageWithContent })

/** Non-sysadmin user with no org membership */
const outsiderApp = createTestApp(db, {
  user: {
    id: OUTSIDER_USER_ID,
    email: 'outsider@example.com',
    name: 'outsider',
    sysadmin: false,
  },
})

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
    body: JSON.stringify({ name: 'test-org-res' }),
  })
  const org = await res.json()
  testOrgId = org.id
  return testOrgId
}

async function createPackage(name: string, options?: { private?: boolean }) {
  const orgId = await ensureTestOrg()
  const res = await app.request('/api/v1/packages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ownerOrg: orgId, private: options?.private ?? false }),
  })
  return res.json()
}

/** What the health checker would have left behind, without running it. */
async function seedHealth(resourceId: string, fields: Partial<typeof resourceTable.$inferInsert>) {
  await db.update(resourceTable).set(fields).where(eq(resourceTable.id, resourceId))
}

async function readHealth(resourceId: string) {
  const [row] = await db
    .select({
      healthStatus: resourceTable.healthStatus,
      healthCheckedAt: resourceTable.healthCheckedAt,
      healthCheckState: resourceTable.healthCheckState,
    })
    .from(resourceTable)
    .where(eq(resourceTable.id, resourceId))
  return row
}

async function createResource(packageId: string, data: Record<string, unknown> = {}) {
  const res = await app.request(`/api/v1/packages/${packageId}/resources`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'test-resource', format: 'CSV', ...data }),
  })
  const created = await res.json()
  // A resource is created before it has content; the content-serving endpoints
  // resolve `storage_key` (ADR-043), which a pipeline run would have set.
  await db
    .update(resourceTable)
    .set({ storageKey: `resources/${packageId}/${created.id}.test` })
    .where(eq(resourceTable.id, created.id))
  return created
}

/** The mark the edit set, cleared by its own write under the sync's lock — no job asked for */
async function expectDocSettled(resourceId: string) {
  const [row] = await db
    .select({ due: resourceTable.docSyncDueAt })
    .from(resourceTable)
    .where(eq(resourceTable.id, resourceId))
  expect(row.due).toBeNull()
  expect(mockQueue.enqueue).not.toHaveBeenCalledWith(
    'sync-search-docs',
    {},
    { unlessWaiting: true }
  )
}

describe('Resources API Routes', () => {
  // A rejected request has to say what was wrong: the raw ZodError the
  // validator used to return carries no `detail`, so clients reading Problem
  // Details had nothing to show and fell back to "it failed"
  describe('validation errors', () => {
    async function postResource(url: string) {
      const pkg = await createPackage(`invalid-url-pkg-${url.replace(/\W/g, '')}`)
      const res = await app.request(`/api/v1/packages/${pkg.id}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'r', url }),
      })
      return { status: res.status, body: await res.json() }
    }

    it('should report which field failed and why', async () => {
      const { status, body } = await postResource('example.com')

      expect(status).toBe(400)
      expect(body.title).toBe('VALIDATION_ERROR')
      expect(body.detail).toContain('url')
      expect(body.detail).toContain('Invalid URL')
      expect(body.details.issues[0].path).toEqual(['url'])
    })

    it('should report the scheme restriction by name', async () => {
      const { body } = await postResource('ftp://example.com/data.csv')

      expect(body.detail).toContain('Only http and https URLs are allowed')
    })

    it('should report a blocked host by name', async () => {
      const { body } = await postResource('http://169.254.169.254/latest/meta-data/')

      expect(body.detail).toContain('private or reserved')
    })
  })

  describe('the number of resources a dataset holds', () => {
    const add = (packageId: string) =>
      app.request(`/api/v1/packages/${packageId}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'one more' }),
      })
    const fill = (packageId: string, count: number, state = 'active') =>
      db
        .insert(resourceTable)
        .values(Array.from({ length: count }, (_, i) => ({ packageId, position: i, state })))
        .returning({ id: resourceTable.id })

    it('is refused past the limit, counting active ones alone', async () => {
      const pkg = await createPackage('full-pkg')
      await fill(pkg.id, 5, 'deleted')
      await fill(pkg.id, MAX_ACTIVE_RESOURCES - 1)
      expect((await add(pkg.id)).status).toBe(201)

      const res = await add(pkg.id)
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        type: problemTypeUri('too-many-resources'),
        details: { max: MAX_ACTIVE_RESOURCES },
      })
    })

    it('leaves a dataset already over it editable', async () => {
      const pkg = await createPackage('over-full-pkg')
      const [first] = await fill(pkg.id, MAX_ACTIVE_RESOURCES + 1)
      const put = (path: string, body: object) =>
        app.request(path, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      expect((await put(`/api/v1/resources/${first!.id}`, { name: 'renamed' })).status).toBe(200)
      const edited = await put(`/api/v1/packages/${pkg.id}`, {
        name: 'over-full-pkg',
        ownerOrg: testOrgId,
        title: 'edited',
      })
      expect(edited.status).toBe(200)
    })
  })

  describe('GET /api/v1/resources/:id', () => {
    it('should return resource by ID', async () => {
      const pkg = await createPackage('res-test-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('test-resource')
    })

    it('should not expose the parent package ownership the access check loaded', async () => {
      const pkg = await createPackage('res-no-pkg-leak')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}`)
      const body = await res.json()
      expect(body).not.toHaveProperty('pkg')
    })

    it('should not expose how far the search index has caught up', async () => {
      const pkg = await createPackage('res-no-index-marks')
      const resource = await createResource(pkg.id)

      const body = await (await app.request(`/api/v1/resources/${resource.id}`)).json()
      for (const key of ['docSyncDueAt', 'contentIndexDueAt', 'contentIndexSweeps']) {
        expect(body).not.toHaveProperty(key)
      }
    })

    it('should not expose what the health checker recorded for itself', async () => {
      // It names the address a URL resolved to and the reason a certificate was
      // rejected. Sysadmins read it on the health screen; this response is
      // anonymous, and a sysadmin asking is still asking as a reader.
      const pkg = await createPackage('res-no-health-state')
      const resource = await createResource(pkg.id)
      await db
        .update(resourceTable)
        .set({ healthCheckState: { error: 'connect ECONNREFUSED 10.0.3.17:443' } })
        .where(eq(resourceTable.id, resource.id))

      const res = await app.request(`/api/v1/resources/${resource.id}`)
      const body = await res.json()
      expect(body).not.toHaveProperty('healthCheckState')
      expect(JSON.stringify(body)).not.toContain('10.0.3.17')
    })

    it('should scrub the keys the checker used to write onto extras', async () => {
      // Why the row can still have them after 0035, and why the read has to
      // scrub rather than wait for the checker: `LEGACY_HEALTH_EXTRAS_KEYS`.
      const pkg = await createPackage('res-legacy-health-extras')
      const resource = await createResource(pkg.id)
      await db
        .update(resourceTable)
        .set({
          extras: { healthEtag: '"v1"', healthError: 'HTTP 404', theirs: 'keep me' },
        })
        .where(eq(resourceTable.id, resource.id))

      // Reads the whole table, so this one is scrubbed in JS.
      const res = await app.request(`/api/v1/resources/${resource.id}`)
      expect((await res.json()).extras).toEqual({ theirs: 'keep me' })

      // Same, by way of the CKAN action the reviewer of #358 named, where
      // extras stand at the top level
      const ckan = (
        await (await app.request(`/api/3/action/resource_show?id=${resource.id}`)).json()
      ).result
      expect(ckan.theirs).toBe('keep me')
      expect(ckan).not.toHaveProperty('healthEtag')
      expect(ckan).not.toHaveProperty('healthError')

      // And the projected read, which scrubs in SQL.
      const listed = await app.request(`/api/v1/packages/${pkg.id}`)
      const pkgBody = await listed.json()
      const listedResource = pkgBody.resources.find((r: { id: string }) => r.id === resource.id)
      expect(listedResource.extras).toEqual({ theirs: 'keep me' })
    })

    it('should return 404 for non-existent', async () => {
      const res = await app.request('/api/v1/resources/550e8400-e29b-41d4-a716-446655440000')
      expect(res.status).toBe(404)
    })

    it('should return 404 for an id that is not a uuid, on reads and writes alike', async () => {
      expect((await app.request('/api/v1/resources/not-a-uuid')).status).toBe(404)
      expect((await app.request('/api/v1/resources/not-a-uuid/text')).status).toBe(404)
      const put = await app.request('/api/v1/resources/not-a-uuid', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      })
      expect(put.status).toBe(404)
    })

    it('should return 404 for private package resource when unauthenticated', async () => {
      const pkg = await createPackage('private-res-pkg', { private: true })
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}`)
      expect(res.status).toBe(404)
    })

    it('should return 404 for private package resource when user is not org member', async () => {
      const pkg = await createPackage('private-res-pkg2', { private: true })
      const resource = await createResource(pkg.id)

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}`)
      expect(res.status).toBe(404)
    })

    it('should return resource for private package when user is sysadmin', async () => {
      const pkg = await createPackage('private-res-pkg3', { private: true })
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}`)
      expect(res.status).toBe(200)
    })

    it('should return resource for private package when user is org member', async () => {
      const pkg = await createPackage('private-res-pkg4', { private: true })
      const resource = await createResource(pkg.id)

      // Add outsider as org member
      await app.request(`/api/v1/organizations/${testOrgId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'member' }),
      })

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}`)
      expect(res.status).toBe(200)
    })
  })

  describe('GET /api/v1/resources/:id/download — private visibility', () => {
    it('should return 404 for private package resource when unauthenticated', async () => {
      const pkg = await createPackage('private-dl-pkg', { private: true })
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/download`)
      expect(res.status).toBe(404)
    })

    it('should return 404 for private package resource when user is not org member', async () => {
      const pkg = await createPackage('private-dl-pkg2', { private: true })
      const resource = await createResource(pkg.id)

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/download`)
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/:id/text — private visibility', () => {
    it('should return 404 for private package resource when unauthenticated', async () => {
      const pkg = await createPackage('private-text-pkg', { private: true })
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/text`)
      expect(res.status).toBe(404)
    })

    it('should return 404 for private package resource when user is not org member', async () => {
      const pkg = await createPackage('private-text-pkg2', { private: true })
      const resource = await createResource(pkg.id)

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/text`)
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/:id/document-text', () => {
    const KEY = 'previews/pkg/res.tok.text.ndjson.zst'
    const artifact = (lines: object[]) =>
      zstdCompressSync(Buffer.from(lines.map((line) => JSON.stringify(line) + '\n').join('')))
    const appReading = (body: Buffer, read: string[] = []) =>
      createTestApp(db, {
        storage: {
          ...mockStorage,
          download: async (key: string) => {
            read.push(key)
            return Readable.from(body)
          },
        },
      })

    /** The artifact at KEY, read from the bytes the resource holds unless `live` is false. */
    async function withDocumentText(resourceId: string, { live = true } = {}) {
      await db
        .update(resourceTable)
        .set({ hash: 'sha256:live' })
        .where(eq(resourceTable.id, resourceId))
      await db.insert(resourcePipeline).values({
        resourceId,
        status: 'complete',
        metadata: { documentTextKey: KEY, sourceHash: live ? 'sha256:live' : 'sha256:older' },
      })
    }

    it('returns the blocks of the artifact the pipeline row names', async () => {
      const pkg = await createPackage('document-text-pkg')
      const resource = await createResource(pkg.id, { name: 'a.pdf' })
      await withDocumentText(resource.id)
      const blocks = [
        { loc: { page: 1 }, headings: ['第1章'], text: '本文' },
        { loc: { page: 1 }, text: '', figure: { ref: '9 0 R', width: 900, height: 800 } },
      ]
      const read: string[] = []

      const res = await appReading(artifact([{ schema: 1 }, ...blocks]), read).request(
        `/api/v1/resources/${resource.id}/document-text`
      )

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        blocks,
        truncated: false,
        latestVersion: null,
        describesLiveContent: true,
        sourceVersion: null,
      })
      expect(read).toEqual([KEY])
    })

    it('says the text is not of the file the resource holds now', async () => {
      const pkg = await createPackage('document-text-stale-pkg')
      const resource = await createResource(pkg.id, { name: 'a.pdf' })
      await withDocumentText(resource.id, { live: false })

      const res = await appReading(artifact([{ schema: 1 }])).request(
        `/api/v1/resources/${resource.id}/document-text`
      )

      expect(await res.json()).toMatchObject({ describesLiveContent: false })
    })

    it('says there is none for a resource without the artifact', async () => {
      const pkg = await createPackage('document-text-none-pkg')
      const resource = await createResource(pkg.id, { name: 'a.pdf' })

      const res = await app.request(`/api/v1/resources/${resource.id}/document-text`)
      expect(res.status).toBe(404)
    })

    it('returns 404 for a private package resource to an outsider', async () => {
      const pkg = await createPackage('document-text-private-pkg', { private: true })
      const resource = await createResource(pkg.id, { name: 'a.pdf' })
      await withDocumentText(resource.id)

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/document-text`)
      expect(res.status).toBe(404)
    })

    it('answers 413, on all three reads, where a line is too long to be read', async () => {
      const pkg = await createPackage('document-text-line-pkg')
      const resource = await createResource(pkg.id, { name: 'a.xlsx' })
      await withDocumentText(resource.id)
      const block = { loc: { sheet: 1, sheetName: 'x'.repeat(ARTIFACT_LINE_MAX_CHARS) }, text: 'a' }
      const reading = appReading(artifact([{ schema: 1 }, block]))

      for (const read of ['document-text', 'document-outline', 'document-section']) {
        const res = await reading.request(`/api/v1/resources/${resource.id}/${read}`)
        expect(res.status).toBe(413)
        const problem = await res.json()
        expect(problem.title).toBe('PAYLOAD_TOO_LARGE')
        expect(problem.detail).toContain('too long to read')
      }
    })

    it('stops at the preview limit, at the end of the block that crosses it', async () => {
      const pkg = await createPackage('document-text-long-pkg')
      const resource = await createResource(pkg.id, { name: 'a.pdf' })
      await withDocumentText(resource.id)
      const page = 'あ'.repeat(TEXT_PREVIEW_LIMIT / 3 / 2 + 1)
      const blocks = [1, 2, 3].map((n) => ({ loc: { page: n }, text: page }))

      const res = await appReading(artifact([{ schema: 1 }, ...blocks])).request(
        `/api/v1/resources/${resource.id}/document-text`
      )

      const body = await res.json()
      expect(body.blocks.map((b: { loc: { page: number } }) => b.loc.page)).toEqual([1, 2])
      expect(body.truncated).toBe(true)
    })
  })

  describe('GET /api/v1/resources/:id/document-outline and /document-section', () => {
    const KEY = 'previews/pkg/res.tok.text.ndjson.zst'
    const blocks = [
      { loc: { page: 1 }, headings: ['第1章'], text: '一ページ目' },
      { loc: { page: 2 }, headings: ['第1章', '概要'], text: 'あいうえお\nかきくけこ' },
      { loc: { page: 3 }, text: '', unreadable: 'no-text' },
      { loc: { page: 4 }, headings: ['第2章'], text: '四ページ目' },
    ]
    const app = (lines: object[] = blocks) =>
      createTestApp(db, {
        storage: {
          ...mockStorage,
          download: async () =>
            Readable.from(
              zstdCompressSync(
                Buffer.from([{ schema: 1 }, ...lines].map((l) => JSON.stringify(l) + '\n').join(''))
              )
            ),
        },
      })

    async function document(name: string, opts: { private?: boolean } = {}) {
      const pkg = await createPackage(name, opts)
      const resource = await createResource(pkg.id, { name: 'a.pdf' })
      await db.insert(resourcePipeline).values({
        resourceId: resource.id,
        status: 'complete',
        metadata: { documentTextKey: KEY },
      })
      return resource
    }

    it('lists the headings with the pages they span, and the pages that cannot be read', async () => {
      const resource = await document('outline-pkg')

      const res = await app().request(`/api/v1/resources/${resource.id}/document-outline`)

      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        units: { kind: 'page', min: 1, max: 4 },
        entries: [
          { depth: 0, title: '第1章', units: { min: 1, max: 2 } },
          { depth: 1, title: '概要', units: { min: 2, max: 2 } },
          { depth: 0, title: '第2章', units: { min: 4, max: 4 } },
        ],
        unreadable: [{ min: 3, max: 3 }],
        partlyUnreadable: [],
        truncated: false,
      })
    })

    it('reads a heading, cut at max_chars, and on with the cursor it gives', async () => {
      const resource = await document('section-pkg')
      const url = `/api/v1/resources/${resource.id}/document-section`

      const first = await (await app().request(`${url}?heading=概要&max_chars=6`)).json()
      expect(first.parts).toEqual([
        { loc: { page: 2 }, headings: ['第1章', '概要'], text: 'あいうえお\n', offset: 0 },
      ])
      expect(first.next).toEqual(expect.any(String))

      // The cursor carries the heading: from/to given beside it are not read
      const second = await (await app().request(`${url}?cursor=${first.next}&from=4`)).json()
      expect(second.parts).toEqual([
        { loc: { page: 2 }, headings: ['第1章', '概要'], text: 'かきくけこ', offset: 6 },
      ])
      expect(second.next).toBeNull()
    })

    it('gives the rows of a sheet that the part cut from it holds', async () => {
      const resource = await document('section-sheet-pkg')
      const sheet = {
        loc: { sheet: 1, sheetName: 'Data', rows: [1, 2, 3] },
        text: 'a\tb\nc\td\ne\tf',
      }

      const res = await app([sheet]).request(
        `/api/v1/resources/${resource.id}/document-section?max_chars=8`
      )

      const { parts } = await res.json()
      expect(parts[0]).toMatchObject({ loc: { sheet: 1, rows: [1, 2] }, text: 'a\tb\nc\td\n' })
    })

    it('says what pages the document has where nothing matches', async () => {
      const resource = await document('section-unmatched-pkg')

      const res = await app().request(
        `/api/v1/resources/${resource.id}/document-section?from=9&to=10`
      )

      expect(await res.json()).toMatchObject({
        parts: [],
        next: null,
        unmatched: { units: { min: 1, max: 4 } },
      })
    })

    it('refuses a cursor that is none, and one from another artifact', async () => {
      const resource = await document('section-cursor-pkg')
      const url = `/api/v1/resources/${resource.id}/document-section`
      const stale = encodeSectionCursor(
        'previews/other.text.ndjson.zst',
        {},
        { block: 1, offset: 0 }
      )

      expect((await app().request(`${url}?cursor=nonsense`)).status).toBe(400)
      expect((await app().request(`${url}?cursor=${stale}`)).status).toBe(409)
    })

    it('refuses a heading past the limit, in a cursor too', async () => {
      const resource = await document('section-long-heading-pkg')
      const url = `/api/v1/resources/${resource.id}/document-section`
      const heading = 'a'.repeat(SECTION_HEADING_MAX_CHARS + 1)
      const cursor = encodeSectionCursor('any', { heading }, { block: 0, offset: 0 })

      expect((await app().request(`${url}?heading=${heading}`)).status).toBe(400)
      expect((await app().request(`${url}?cursor=${cursor}`)).status).toBe(400)
    })

    it.each(['document-outline', 'document-section'])(
      'refuses %s past the share of its caller, and stops the reads it hangs up on',
      async (path) => {
        const resource = await document('section-slots-pkg')
        const streams: Readable[] = []
        const stalled = createTestApp(db, {
          user: null,
          storage: {
            ...mockStorage,
            download: async () => {
              streams.push(new Readable({ read: () => {} }))
              return streams.at(-1)!
            },
          },
        })
        const hangUp = new AbortController()
        const read = () =>
          stalled.request(`/api/v1/resources/${resource.id}/${path}`, {
            headers: { 'x-forwarded-for': '203.0.113.5' },
            signal: hangUp.signal,
          })

        const answered: Response[] = []
        const all = Array.from({ length: DOCUMENT_READ_CALLER_MAX + 1 }, async () => {
          answered.push(await read())
        })
        await vi.waitFor(() => expect(streams).toHaveLength(DOCUMENT_READ_MAX_CONCURRENT))
        await vi.waitFor(() => expect(answered.map((r) => r.status)).toEqual([429]))
        expect(answered[0]!.headers.get('Retry-After')).toBe('1')

        hangUp.abort()
        await Promise.all(all)
        expect(streams.every((stream) => stream.destroyed)).toBe(true)
        expect(streams).toHaveLength(DOCUMENT_READ_MAX_CONCURRENT)
      }
    )

    it('returns 404 for a private package resource to an outsider', async () => {
      const resource = await document('section-private-pkg', { private: true })

      for (const path of ['document-outline', 'document-section']) {
        const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/${path}`)
        expect(res.status).toBe(404)
      }
    })
  })

  describe('GET /api/v1/resources/:id/json', () => {
    const jsonContent = '{\n  "name": "test",\n  "value": 42\n}'
    const jsonContentBuf = Buffer.from(jsonContent)
    const jsonStorage = {
      ...storageWithContent,
      downloadRange: async () => ({
        stream: Readable.from([jsonContentBuf]),
        totalSize: jsonContentBuf.length,
        start: 0,
        end: jsonContentBuf.length - 1,
        partial: false,
      }),
    }
    const appWithJson = createTestApp(db, { storage: jsonStorage })

    it('should return 404 for private package resource when unauthenticated', async () => {
      const pkg = await createPackage('private-json-pkg', { private: true })
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(404)
    })

    it('should return 404 for private package resource when user is not org member', async () => {
      const pkg = await createPackage('private-json-pkg2', { private: true })
      const resource = await createResource(pkg.id)

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(404)
    })

    it('should return minified JSON with correct Content-Type', async () => {
      const pkg = await createPackage('json-serve-pkg')
      const resource = await createResource(pkg.id, { format: 'JSON' })

      const res = await appWithJson.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('application/json')

      const text = await res.text()
      expect(text).toBe('{"name":"test","value":42}')
    })

    it('should return application/geo+json for GeoJSON format', async () => {
      const pkg = await createPackage('geojson-ct-pkg')
      const resource = await createResource(pkg.id, { format: 'GeoJSON' })

      const res = await appWithJson.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('application/geo+json')
    })

    it('should return 413 when resource.size exceeds limit', async () => {
      const pkg = await createPackage('json-toolarge-pkg')
      const resource = await createResource(pkg.id, { format: 'JSON' })

      // Over the preview limit, set directly in DB
      await db
        .update(resourceTable)
        .set({ size: JSON_PREVIEW_LIMIT + 1 })
        .where(eq(resourceTable.id, resource.id))

      const res = await appWithJson.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(413)

      const body = await res.json()
      expect(body.title).toBe('PAYLOAD_TOO_LARGE')
    })

    it('should return 413 via storage totalSize when resource.size is null', async () => {
      const largeTotalSize = JSON_PREVIEW_LIMIT + 1
      const largeStorage = {
        ...storageWithContent,
        downloadRange: async () => ({
          stream: Readable.from([Buffer.from('{}')]),
          totalSize: largeTotalSize,
          start: 0,
          end: 0,
          partial: true,
        }),
      }
      const appWithLarge = createTestApp(db, { storage: largeStorage })

      const pkg = await createPackage('json-large-null-size-pkg')
      // resource.size is null (default from createResource)
      const resource = await createResource(pkg.id, { format: 'JSON' })

      const res = await appWithLarge.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(413)

      const body = await res.json()
      expect(body.title).toBe('PAYLOAD_TOO_LARGE')
    })

    it('should return 415 for non-JSON format', async () => {
      const pkg = await createPackage('json-nonjson-pkg')
      const resource = await createResource(pkg.id, { format: 'CSV' })

      const res = await appWithJson.request(`/api/v1/resources/${resource.id}/json`)
      expect(res.status).toBe(415)

      const body = await res.json()
      expect(body).toMatchObject({
        title: 'UNSUPPORTED_MEDIA_TYPE',
        status: 415,
        detail: 'Format "CSV" is not a JSON format',
      })
    })

    it('should return 415 for a resource with no format', async () => {
      const pkg = await createPackage('json-noformat-pkg')
      const resource = await createResource(pkg.id, { format: null })

      const res = await appWithJson.request(`/api/v1/resources/${resource.id}/json`)

      expect(res.status).toBe(415)
      expect((await res.json()).detail).toBe('Format "unknown" is not a JSON format')
    })
  })

  describe('GET /api/v1/resources/:id/preview — private visibility', () => {
    it('should return 404 for private package resource when unauthenticated', async () => {
      const pkg = await createPackage('private-prev-pkg', { private: true })
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(404)
    })

    it('should return 404 for private package resource when user is not org member', async () => {
      const pkg = await createPackage('private-prev-pkg2', { private: true })
      const resource = await createResource(pkg.id)

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/:id/preview — image formats', () => {
    it('should serve image preview directly without pipeline record', async () => {
      const pkg = await createPackage('img-preview-pkg')
      const resource = await createResource(pkg.id, { format: 'PNG' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('image/png')
    })

    it('should include X-Content-Type-Options: nosniff for all image previews', async () => {
      const pkg = await createPackage('img-nosniff-pkg')
      const resource = await createResource(pkg.id, { format: 'JPEG' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(200)
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    })

    it('should include CSP header for SVG to prevent stored XSS', async () => {
      const pkg = await createPackage('svg-csp-pkg')
      const resource = await createResource(pkg.id, { format: 'SVG' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('image/svg+xml')
      expect(res.headers.get('Content-Security-Policy')).toBe(
        "sandbox; default-src 'none'; style-src 'unsafe-inline'"
      )
    })

    it('should not include CSP header for non-SVG images', async () => {
      const pkg = await createPackage('png-no-csp-pkg')
      const resource = await createResource(pkg.id, { format: 'PNG' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Security-Policy')).toBeNull()
    })

    it('should return 404 for non-previewable format without pipeline record', async () => {
      const pkg = await createPackage('rdf-no-preview-pkg')
      const resource = await createResource(pkg.id, { format: 'RDF' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/:id/preview — audio formats', () => {
    it('should serve audio directly without pipeline record', async () => {
      const pkg = await createPackage('mp3-preview-pkg')
      const resource = await createResource(pkg.id, { format: 'MP3' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('audio/mpeg')
      expect(res.headers.get('Accept-Ranges')).toBe('bytes')
    })
  })

  describe('GET /api/v1/resources/:id/preview — video formats', () => {
    it('should serve video directly without pipeline record', async () => {
      const pkg = await createPackage('mp4-preview-pkg')
      const resource = await createResource(pkg.id, { format: 'MP4' })

      const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('video/mp4')
      expect(res.headers.get('Accept-Ranges')).toBe('bytes')
    })
  })

  describe('GET /api/v1/resources/:id/preview — Range semantics', () => {
    // Larger than the old 1 MB open-ended clamp, so these pins fail if it returns.
    const RANGE_OBJECT_SIZE = 3 * 1024 * 1024

    const downloadRange = vi.fn(async (_key: string, start: number, end?: number) => {
      if (start >= RANGE_OBJECT_SIZE) {
        const err = new Error('The requested range is not satisfiable')
        err.name = 'InvalidRange'
        throw err
      }
      const served = Math.min(end ?? RANGE_OBJECT_SIZE - 1, RANGE_OBJECT_SIZE - 1)
      return {
        stream: Readable.from([Buffer.alloc(served - start + 1)]),
        totalSize: RANGE_OBJECT_SIZE,
        start,
        end: served,
        partial: true,
      }
    })
    const download = vi.fn(async () => Readable.from([Buffer.from('full-body')]))
    const head = vi.fn(async () => ({ size: RANGE_OBJECT_SIZE }))
    const rangeStorage = { ...storageWithContent, downloadRange, download, head }
    const rangeApp = createTestApp(db, { storage: rangeStorage })

    let previewUrl: string

    beforeEach(async () => {
      downloadRange.mockClear()
      download.mockClear()
      head.mockClear()
      const pkg = await createPackage('range-preview-pkg')
      const resource = await createResource(pkg.id, { format: 'PNG' })
      previewUrl = `/api/v1/resources/${resource.id}/preview`
    })

    it('serves a bounded range as requested', async () => {
      const res = await rangeApp.request(previewUrl, { headers: { Range: 'bytes=10-19' } })
      expect(res.status).toBe(206)
      expect(res.headers.get('Content-Range')).toBe(`bytes 10-19/${RANGE_OBJECT_SIZE}`)
      expect(res.headers.get('Content-Length')).toBe('10')
    })

    it('serves an open-ended range to the end of the object', async () => {
      const res = await rangeApp.request(previewUrl, { headers: { Range: 'bytes=1000-' } })
      expect(res.status).toBe(206)
      expect(res.headers.get('Content-Range')).toBe(
        `bytes 1000-${RANGE_OBJECT_SIZE - 1}/${RANGE_OBJECT_SIZE}`
      )
      expect(res.headers.get('Content-Length')).toBe(String(RANGE_OBJECT_SIZE - 1000))
      expect(downloadRange).toHaveBeenCalledWith(expect.any(String), 1000, undefined)
    })

    it('serves a suffix range (bytes=-N) from the object tail', async () => {
      const res = await rangeApp.request(previewUrl, { headers: { Range: 'bytes=-8' } })
      expect(res.status).toBe(206)
      expect(res.headers.get('Content-Range')).toBe(
        `bytes ${RANGE_OBJECT_SIZE - 8}-${RANGE_OBJECT_SIZE - 1}/${RANGE_OBJECT_SIZE}`
      )
      expect(res.headers.get('Content-Length')).toBe('8')
    })

    it('clamps a bounded range whose end passes the object size', async () => {
      const res = await rangeApp.request(previewUrl, {
        headers: { Range: `bytes=${RANGE_OBJECT_SIZE - 8}-${RANGE_OBJECT_SIZE + 100}` },
      })
      expect(res.status).toBe(206)
      expect(res.headers.get('Content-Range')).toBe(
        `bytes ${RANGE_OBJECT_SIZE - 8}-${RANGE_OBJECT_SIZE - 1}/${RANGE_OBJECT_SIZE}`
      )
    })

    it('answers HEAD with Content-Length without opening a stream', async () => {
      const res = await rangeApp.request(previewUrl, { method: 'HEAD' })
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Length')).toBe(String(RANGE_OBJECT_SIZE))
      expect(res.headers.get('Accept-Ranges')).toBe('bytes')
      expect(download).not.toHaveBeenCalled()
      expect(downloadRange).not.toHaveBeenCalled()
    })

    it('ignores Range on HEAD and answers the full size (RFC 9110 §14.2)', async () => {
      // Range handling is defined for GET only. DuckDB-WASM's size probe reads
      // Content-Length off this response without checking the status, so the
      // full length satisfies it (verified against the real engine). A
      // malformed Range is ignored the same way — never parsed, never 416.
      for (const range of ['bytes=10-19', 'bytes=-', 'bytes=20-10']) {
        const res = await rangeApp.request(previewUrl, {
          method: 'HEAD',
          headers: { Range: range },
        })
        expect(res.status).toBe(200)
        expect(res.headers.get('Content-Range')).toBeNull()
        expect(res.headers.get('Content-Length')).toBe(String(RANGE_OBJECT_SIZE))
      }
      expect(downloadRange).not.toHaveBeenCalled()
    })

    it('rejects a range starting past the end with 416', async () => {
      const res = await rangeApp.request(previewUrl, {
        headers: { Range: `bytes=${RANGE_OBJECT_SIZE}-` },
      })
      expect(res.status).toBe(416)
      expect(res.headers.get('Content-Range')).toBe(`bytes */${RANGE_OBJECT_SIZE}`)
    })

    it('rejects malformed byte ranges with 416', async () => {
      // Includes numerals past 2^53: unguarded they reach the backend in
      // exponent notation, which S3 ignores — a full 200 mislabeled as 206.
      for (const range of [
        'bytes=-',
        'bytes=20-10',
        'bytes=100000000000000000000000-',
        'bytes=0-100000000000000000000000',
      ]) {
        const res = await rangeApp.request(previewUrl, { headers: { Range: range } })
        expect(res.status).toBe(416)
      }
      expect(downloadRange).not.toHaveBeenCalled()
    })

    it('ignores an unknown range unit and serves the full body (RFC 9110 MUST)', async () => {
      const res = await rangeApp.request(previewUrl, { headers: { Range: 'items=0-1' } })
      expect(res.status).toBe(200)
      expect(download).toHaveBeenCalled()
      expect(downloadRange).not.toHaveBeenCalled()
    })

    it('ignores a multi-range request and serves the full body', async () => {
      const res = await rangeApp.request(previewUrl, { headers: { Range: 'bytes=0-1,5-6' } })
      expect(res.status).toBe(200)
      expect(download).toHaveBeenCalled()
      expect(downloadRange).not.toHaveBeenCalled()
    })

    it('answers 200 when the backend ignored the Range and sent the whole object', async () => {
      // Range readers treat a 206 body as the requested slice without checking
      // Content-Range, so a full body must never be labeled 206.
      const ignoringStorage = {
        ...rangeStorage,
        downloadRange: vi.fn(async () => ({
          stream: Readable.from([Buffer.alloc(RANGE_OBJECT_SIZE)]),
          totalSize: RANGE_OBJECT_SIZE,
          start: 0,
          end: RANGE_OBJECT_SIZE - 1,
          partial: false,
        })),
      }
      const ignoringApp = createTestApp(db, { storage: ignoringStorage })

      const res = await ignoringApp.request(previewUrl, { headers: { Range: 'bytes=100-' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Range')).toBeNull()
      expect(res.headers.get('Content-Length')).toBe(String(RANGE_OBJECT_SIZE))
    })
  })

  describe('POST /api/v1/packages/:packageId/resources', () => {
    it('writes the new document under the sync lock and leaves no mark', async () => {
      const pkg = await createPackage('create-doc-sync-pkg')
      vi.mocked(mockQueue.enqueue).mockClear()
      vi.mocked(mockSearch.bulkIndexResources).mockClear()

      const resource = await createResource(pkg.id)

      expect(mockSearch.bulkIndexResources).toHaveBeenCalledWith([
        expect.objectContaining({ id: resource.id }),
      ])
      await expectDocSettled(resource.id)
    })
  })

  describe('PUT /api/v1/resources/:id', () => {
    it("refuses the creator of a draft named with a trashed dataset's id", async () => {
      // The parent is found by id only: a lookup by name or id passed over the
      // trashed row and answered with the draft whose name is that id
      const pkg = await createPackage('trashed-parent-pkg')
      const resource = await createResource(pkg.id)
      expect((await app.request(`/api/v1/packages/${pkg.id}`, { method: 'DELETE' })).status).toBe(
        200
      )
      const draft = await outsiderApp.request('/api/v1/packages/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed-below' }),
      })
      expect(draft.status).toBe(201)
      // Straight to the row: the API refuses the name, which older rows may hold
      await db
        .update(packageTable)
        .set({ name: pkg.id })
        .where(eq(packageTable.name, 'renamed-below'))

      const put = await outsiderApp.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'taken-over' }),
      })
      expect(put.status).toBe(404)
      const settings = await outsiderApp.request(`/api/v1/resources/${resource.id}/column-settings`)
      expect(settings.status).toBe(404)
      const del = await outsiderApp.request(`/api/v1/resources/${resource.id}`, {
        method: 'DELETE',
      })
      expect(del.status).toBe(404)

      const [row] = await db
        .select({ name: resourceTable.name, state: resourceTable.state })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row).toEqual({ name: resource.name, state: 'active' })
    })

    it('writes the document under the sync lock, clearing the mark the edit set', async () => {
      // Through the lock, no sync can land an older document after this one
      const pkg = await createPackage('put-doc-sync-pkg')
      const resource = await createResource(pkg.id)
      vi.mocked(mockQueue.enqueue).mockClear()
      vi.mocked(mockSearch.bulkIndexResources).mockClear()

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      })
      expect(res.status).toBe(200)

      expect(mockSearch.bulkIndexResources).toHaveBeenCalledWith([
        expect.objectContaining({ id: resource.id, name: 'renamed' }),
      ])
      await expectDocSettled(resource.id)
    })

    it('leaves the pipeline-owned columns untouched', async () => {
      // size/hash are measured by the worker. An edit must
      // not carry them at all — writing back what the request read would revert
      // whatever the pipeline recorded in between, and an upload is not
      // reprocessed on edit, so a stale hash would stick (ADR-043).
      const pkg = await createPackage('put-preserves-pkg')
      const resource = await createResource(pkg.id)
      await db
        .update(resourceTable)
        .set({ size: 1234, hash: 'sha256:worker-measured' })
        .where(eq(resourceTable.id, resource.id))

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed', size: 99, hash: 'sha256:caller-supplied' }),
      })
      expect(res.status).toBe(200)

      const [row] = await db
        .select({ size: resourceTable.size, hash: resourceTable.hash })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row).toEqual({ size: 1234, hash: 'sha256:worker-measured' })
    })

    it('drops the health verdict when the URL changes', async () => {
      // The checker revisits a row a day after it checked it, so a failure kept
      // from the old address would mark the new one as broken for that long.
      const pkg = await createPackage('put-health-reset-pkg')
      const resource = await createResource(pkg.id, { url: 'https://a.example.com/old.csv' })
      await seedHealth(resource.id, {
        healthStatus: 'error',
        healthCheckedAt: new Date(),
        healthCheckState: { error: 'HTTP 404 Not Found', etag: '"old"' },
      })

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://b.example.com/new.csv' }),
      })
      expect(res.status).toBe(200)

      expect(await readHealth(resource.id)).toEqual({
        healthStatus: 'unknown',
        healthCheckedAt: null,
        healthCheckState: {},
      })
    })

    it('keeps the health verdict when the URL is untouched', async () => {
      // Editing a description says nothing about the link, and clearing the
      // verdict there would hide a broken one until the checker returns.
      const pkg = await createPackage('put-health-keep-pkg')
      const resource = await createResource(pkg.id, { url: 'https://a.example.com/old.csv' })
      const checkedAt = new Date('2026-09-01T00:00:00Z')
      await seedHealth(resource.id, { healthStatus: 'error', healthCheckedAt: checkedAt })

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://a.example.com/old.csv', description: 'edited' }),
      })
      expect(res.status).toBe(200)

      const health = await readHealth(resource.id)
      expect(health.healthStatus).toBe('error')
      expect(health.healthCheckedAt).toEqual(checkedAt)
    })

    it('should update resource', async () => {
      const pkg = await createPackage('update-res-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'updated-resource', format: 'JSON' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('updated-resource')
      expect(body.format).toBe('JSON')
    })

    it('should clear omitted optional fields (PUT semantics)', async () => {
      const pkg = await createPackage('put-clear-res-pkg')
      const resource = await createResource(pkg.id, {
        name: 'original',
        description: 'to be cleared',
        format: 'CSV',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'kept' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('kept')
      expect(body.description).toBeNull()
      expect(body.format).toBeNull()
    })

    // Replaced whole, as CKAN's resource_update and a dataset's PUT replace theirs
    it('replaces extras on PUT, and clears them when they are left out', async () => {
      const pkg = await createPackage('extras-put-pkg')
      const resource = await createResource(pkg.id, {
        name: 'with-extras',
        extras: { unit: 'persons', year: '2024' },
      })
      expect(resource.extras).toEqual({ unit: 'persons', year: '2024' })

      const put = (body: Record<string, unknown>) =>
        app.request(`/api/v1/resources/${resource.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })

      const replaced = await put({ name: 'with-extras', extras: { unit: 'households' } })
      expect(replaced.status).toBe(200)
      expect((await replaced.json()).extras).toEqual({ unit: 'households' })

      const omitted = await put({ name: 'renamed' })
      expect((await omitted.json()).extras).toEqual({})
    })

    it('refuses a reserved extras key, naming it', async () => {
      const pkg = await createPackage('extras-reserved-pkg')
      const resource = await createResource(pkg.id, { extras: { unit: 'persons' } })

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extras: { format: 'CSV', healthEtag: 'x' } }),
      })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.details.issues.map((i: { path: string[] }) => i.path.join('.')).sort()).toEqual([
        'extras.format',
        'extras.healthEtag',
      ])

      const [row] = await db
        .select({ extras: resourceTable.extras })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row.extras).toEqual({ unit: 'persons' })
    })

    describe('runs the pipeline only when the source or format moved (ADR-072 decision 6)', () => {
      const url = 'https://example.com/data.csv'
      const pipelineRuns = () =>
        vi.mocked(mockQueue.enqueueMany).mock.calls.filter(([type]) => type === PIPELINE_JOB_TYPE)

      async function put(id: string, body: Record<string, unknown>) {
        const res = await app.request(`/api/v1/resources/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(200)
      }

      it('does not re-fetch a link for a save that leaves its source alone', async () => {
        // Renaming used to re-fetch, and publish a version when the remote file had moved on
        const pkg = await createPackage('update-no-run-pkg')
        const resource = await createResource(pkg.id, { url })
        vi.mocked(mockQueue.enqueueMany).mockClear()

        await put(resource.id, { url, format: 'CSV', name: 'renamed', description: 'new words' })

        expect(pipelineRuns()).toHaveLength(0)
      })

      it('re-fetches when the link points somewhere else', async () => {
        const pkg = await createPackage('update-url-run-pkg')
        const resource = await createResource(pkg.id, { url })
        vi.mocked(mockQueue.enqueueMany).mockClear()

        await put(resource.id, { url: 'https://example.com/v2.csv', format: 'CSV' })

        expect(pipelineRuns()).toHaveLength(1)
      })

      it('reads the content again when only the format changed', async () => {
        const pkg = await createPackage('update-format-run-pkg')
        const resource = await createResource(pkg.id, { url })
        vi.mocked(mockQueue.enqueueMany).mockClear()

        await put(resource.id, { url, format: 'TSV' })

        expect(pipelineRuns()).toHaveLength(1)
      })

      it('waits for the file when a link switches to an upload', async () => {
        // The file comes after the save; its promotion queues the run
        const pkg = await createPackage('update-to-upload-pkg')
        const resource = await createResource(pkg.id, { url })
        vi.mocked(mockQueue.enqueueMany).mockClear()

        await put(resource.id, { url: 'data.csv', urlType: 'upload', format: 'CSV' })

        expect(pipelineRuns()).toHaveLength(0)
      })

      it('compares with the source the write replaced, not the one read before it', async () => {
        // Another save lands between this request's permission read and its
        // write. Putting the original link back changes the stored source, and
        // compared with the earlier read it looked like no change at all
        const pkg = await createPackage('update-race-pkg')
        const resource = await createResource(pkg.id, { url })
        vi.mocked(mockQueue.enqueueMany).mockClear()
        const update = ResourceService.prototype.update
        const spy = vi
          .spyOn(ResourceService.prototype, 'update')
          .mockImplementationOnce(async function (this: ResourceService, id, input) {
            await db
              .update(resourceTable)
              .set({ url: 'https://example.com/v2.csv' })
              .where(eq(resourceTable.id, id))
            return update.call(this, id, input, TEST_ACTOR)
          })

        await put(resource.id, { url, format: 'CSV' })
        spy.mockRestore()

        expect(pipelineRuns()).toHaveLength(1)
      })
    })

    it('should not enqueue pipeline when resource has no URL', async () => {
      const pkg = await createPackage('update-no-url-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'no url resource' }),
      })
      expect(res.status).toBe(200)

      // Pipeline should NOT be queued
      const statusRes = await app.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      const statusBody = await statusRes.json()
      expect(statusBody.pipeline_status).toBeNull()
    })

    it('should succeed even if pipeline enqueue fails', async () => {
      const pkg = await createPackage('update-enqueue-fail-pkg')
      const resource = await createResource(pkg.id)

      // Update should succeed regardless of pipeline result
      const res = await app.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'still-updated' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('still-updated')
    })
  })

  describe('resource writes — visibility before role', () => {
    it('should answer 404 to an outsider writing to a private package resource', async () => {
      const pkg = await createPackage('private-write-res-pkg', { private: true })
      const resource = await createResource(pkg.id)

      const put = await outsiderApp.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      })
      expect(put.status).toBe(404)
      const del = await outsiderApp.request(`/api/v1/resources/${resource.id}`, {
        method: 'DELETE',
      })
      expect(del.status).toBe(404)
    })

    it('should answer 403 to an outsider writing to a public package resource', async () => {
      const pkg = await createPackage('public-write-res-pkg')
      const resource = await createResource(pkg.id)

      const put = await outsiderApp.request(`/api/v1/resources/${resource.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      })
      expect(put.status).toBe(403)
    })
  })

  describe('DELETE /api/v1/resources/:id', () => {
    it('should put the resource in the trash and clean up search indices', async () => {
      const pkg = await createPackage('delete-res-pkg')
      const resource = await createResource(pkg.id)

      vi.mocked(mockSearch.deleteResources).mockClear()
      vi.mocked(mockSearch.deleteContent).mockClear()

      const res = await app.request(`/api/v1/resources/${resource.id}`, { method: 'DELETE' })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.state).toBe('deleted')
      expect(mockSearch.deleteResources).toHaveBeenCalledWith([resource.id])
      expect(mockSearch.deleteContent).toHaveBeenCalledWith(resource.id)
    })

    it('removes the document under the sync lock, clearing the mark the delete set', async () => {
      const pkg = await createPackage('delete-doc-sync-pkg')
      const resource = await createResource(pkg.id)
      vi.mocked(mockQueue.enqueue).mockClear()

      const res = await app.request(`/api/v1/resources/${resource.id}`, { method: 'DELETE' })
      expect(res.status).toBe(200)

      await expectDocSettled(resource.id)
    })

    it('marks the content as owed, for the sweep to remove whatever the route could not', async () => {
      const pkg = await createPackage('delete-content-mark-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}`, { method: 'DELETE' })
      expect(res.status).toBe(200)

      const [row] = await db
        .select({ dueAt: resourceTable.contentIndexDueAt })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row.dueAt).not.toBeNull()
    })

    it('deletes the resource when the index refuses to remove its content', async () => {
      const pkg = await createPackage('delete-content-down-pkg')
      const resource = await createResource(pkg.id)
      vi.mocked(mockSearch.deleteContent).mockRejectedValueOnce(new Error('search unavailable'))

      const res = await app.request(`/api/v1/resources/${resource.id}`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect((await res.json()).state).toBe('deleted')

      // Left marked, so the sweep finishes the removal
      const [row] = await db
        .select({ state: resourceTable.state, dueAt: resourceTable.contentIndexDueAt })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row.state).toBe('deleted')
      expect(row.dueAt).not.toBeNull()
    })
  })

  describe('the trash of a dataset', () => {
    /** The outsider, given `role` in the test organization */
    async function appAs(role: 'admin' | 'editor' | 'member') {
      const orgId = await ensureTestOrg()
      await db
        .insert(userOrgMembership)
        .values({ userId: OUTSIDER_USER_ID, organizationId: orgId, role })
      return outsiderApp
    }
    const post = (as: typeof app, id: string, action: 'restore' | 'purge') =>
      as.request(`/api/v1/resources/${id}/${action}`, { method: 'POST' })
    const trash = (as: typeof app, packageId: string) =>
      as.request(`/api/v1/packages/${packageId}/deleted-resources`)

    async function trashed(name: string, options?: { private?: boolean }) {
      const pkg = await createPackage(name, options)
      const resource = await createResource(pkg.id)
      await app.request(`/api/v1/resources/${resource.id}`, { method: 'DELETE' })
      vi.mocked(mockQueue.enqueue).mockClear()
      vi.mocked(mockQueue.enqueueMany).mockClear()
      return { pkg, resource }
    }

    it('lets an editor list and restore, and rebuilds from the stored file', async () => {
      const editor = await appAs('editor')
      const { pkg, resource } = await trashed('trash-restore')

      const listed = await trash(editor, pkg.id)
      expect(await listed.json()).toEqual({
        items: [expect.objectContaining({ id: resource.id, deletedAt: expect.any(String) })],
        canPurge: false,
      })

      const res = await post(editor, resource.id, 'restore')
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ id: resource.id, state: 'active' })
      expect(mockQueue.enqueueMany).toHaveBeenCalledWith(
        PIPELINE_JOB_TYPE,
        [expect.objectContaining({ resourceId: resource.id, rebuildOnly: true })],
        expect.anything()
      )
      expect((await app.request(`/api/v1/resources/${resource.id}`)).status).toBe(200)
    })

    it('fetches nothing for a link resource that was emptied', async () => {
      const pkg = await createPackage('trash-emptied')
      const resource = await createResource(pkg.id, { url: 'https://example.com/gone.csv' })
      await db
        .update(resourceTable)
        .set({ storageKey: null })
        .where(eq(resourceTable.id, resource.id))
      await app.request(`/api/v1/resources/${resource.id}`, { method: 'DELETE' })
      vi.mocked(mockQueue.enqueueMany).mockClear()

      expect((await post(app, resource.id, 'restore')).status).toBe(200)
      expect(mockQueue.enqueueMany).not.toHaveBeenCalled()
    })

    it('keeps the purge to an admin', async () => {
      const { pkg, resource } = await trashed('trash-purge')
      const editor = await appAs('editor')
      expect((await post(editor, resource.id, 'purge')).status).toBe(403)

      await db.update(userOrgMembership).set({ role: 'admin' })
      expect((await (await trash(outsiderApp, pkg.id)).json()).canPurge).toBe(true)
      const res = await post(outsiderApp, resource.id, 'purge')
      expect(res.status).toBe(202)
      expect(await res.json()).toEqual({ id: resource.id, packageId: pkg.id, state: 'purging' })
      expect(mockQueue.enqueue).toHaveBeenCalledWith(
        'purge-resource',
        { resourceId: resource.id },
        expect.objectContaining({ priority: 'high' })
      )
      // Past restoring
      expect((await post(app, resource.id, 'restore')).status).toBe(404)
      expect((await (await trash(app, pkg.id)).json()).items).toEqual([])
    })

    it('says nothing of the trash to those who may not write', async () => {
      const { pkg, resource } = await trashed('trash-denied')
      const hidden = await trashed('trash-hidden', { private: true })
      for (const action of ['restore', 'purge'] as const) {
        expect((await post(unauthApp, resource.id, action)).status).toBe(401)
        expect((await post(outsiderApp, resource.id, action)).status).toBe(403)
        expect((await post(outsiderApp, hidden.resource.id, action)).status).toBe(404)
      }
      expect((await trash(unauthApp, pkg.id)).status).toBe(401)
      expect((await trash(outsiderApp, pkg.id)).status).toBe(403)
      const member = await appAs('member')
      expect((await trash(member, pkg.id)).status).toBe(403)
      expect((await post(member, resource.id, 'restore')).status).toBe(403)
    })

    it('does not purge a resource that is not in the trash', async () => {
      const pkg = await createPackage('trash-live')
      const resource = await createResource(pkg.id)
      expect((await post(app, resource.id, 'purge')).status).toBe(404)
      expect((await post(app, 'not-an-id', 'purge')).status).toBe(404)
    })
  })

  describe('Auto-position assignment', () => {
    it('should auto-assign sequential positions', async () => {
      const pkg = await createPackage('position-test')
      const res1 = await createResource(pkg.id, { name: 'first' })
      const res2 = await createResource(pkg.id, { name: 'second' })
      const res3 = await createResource(pkg.id, { name: 'third' })

      expect(res1.position).toBe(0)
      expect(res2.position).toBe(1)
      expect(res3.position).toBe(2)
    })
  })

  describe('Section', () => {
    it('should store a normalized section from create and clear it on update', async () => {
      const pkg = await createPackage('section-crud-pkg')
      const created = await createResource(pkg.id, { name: 'doc', section: ' docs / raw ' })
      expect(created.section).toBe('docs/raw')

      const res = await app.request(`/api/v1/resources/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'doc', section: null }),
      })
      expect(res.status).toBe(200)
      expect((await res.json()).section).toBeNull()
    })

    it('should keep the section when an update leaves it out', async () => {
      const pkg = await createPackage('section-put-omit-pkg')
      const created = await createResource(pkg.id, { name: 'doc', section: 'docs' })

      const res = await app.request(`/api/v1/resources/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      })
      expect(res.status).toBe(200)
      expect((await res.json()).section).toBe('docs')
    })

    it('should let a new resource continue the last section but not restart an earlier one', async () => {
      const pkg = await createPackage('section-create-split-pkg')
      await createResource(pkg.id, { name: 'a', section: 'docs' })
      await createResource(pkg.id, { name: 'b', section: 'data' })

      const continued = await app.request(`/api/v1/packages/${pkg.id}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'c', section: 'data' }),
      })
      expect(continued.status).toBe(201)

      const restarted = await app.request(`/api/v1/packages/${pkg.id}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'd', section: 'docs' }),
      })
      expect(restarted.status).toBe(400)
    })

    it('should reject an update that gives a resource a name already used elsewhere', async () => {
      const pkg = await createPackage('section-update-split-pkg')
      await createResource(pkg.id, { name: 'a', section: 'docs' })
      const b = await createResource(pkg.id, { name: 'b' })
      await createResource(pkg.id, { name: 'c', section: 'data' })
      const d = await createResource(pkg.id, { name: 'd' })

      // b sits right after docs, so joining it is continuing the run
      const adjacent = await app.request(`/api/v1/resources/${b.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'b', section: 'docs' }),
      })
      expect(adjacent.status).toBe(200)

      // d is past data; docs there would be a second docs run
      const apart = await app.request(`/api/v1/resources/${d.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'd', section: 'docs' }),
      })
      expect(apart.status).toBe(400)
    })

    it('should reject clearing the section of a resource in the middle of its run', async () => {
      const pkg = await createPackage('section-clear-split-pkg')
      await createResource(pkg.id, { name: 'a', section: 'docs' })
      const b = await createResource(pkg.id, { name: 'b', section: 'docs' })
      const c = await createResource(pkg.id, { name: 'c', section: 'docs' })

      const clear = (id: string) =>
        app.request(`/api/v1/resources/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'x', section: null }),
        })
      // b is the middle: docs would stand on either side of it
      expect((await clear(b.id)).status).toBe(400)
      // c is the end: the run just gets shorter
      expect((await clear(c.id)).status).toBe(200)
    })

    it('should carry the section through the CKAN-compatible read', async () => {
      const pkg = await createPackage('section-ckan-pkg')
      await createResource(pkg.id, { name: 'doc', section: 'docs' })

      const res = await app.request(`/api/3/action/package_show?id=${pkg.id}`)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.result.resources[0].section).toBe('docs')
    })
  })

  describe('PUT /api/v1/packages/:packageId/resources/reorder', () => {
    it('should reorder resources by resourceIds order', async () => {
      const pkg = await createPackage('reorder-pkg')
      const res1 = await createResource(pkg.id, { name: 'first' })
      const res2 = await createResource(pkg.id, { name: 'second' })
      const res3 = await createResource(pkg.id, { name: 'third' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: [res3.id, res1.id, res2.id] }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body).toHaveLength(3)
      expect(body[0].id).toBe(res3.id)
      expect(body[0].position).toBe(0)
      expect(body[1].id).toBe(res1.id)
      expect(body[1].position).toBe(1)
      expect(body[2].id).toBe(res2.id)
      expect(body[2].position).toBe(2)
    })

    it('rewrites the documents when the labels change, and not for the order alone', async () => {
      // The section is in the search document; the position is not
      const pkg = await createPackage('reorder-doc-sync-pkg')
      const res1 = await createResource(pkg.id, { name: 'first' })
      const res2 = await createResource(pkg.id, { name: 'second' })
      const reorder = (body: unknown) =>
        app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      vi.mocked(mockSearch.bulkIndexResources).mockClear()
      vi.mocked(mockQueue.enqueue).mockClear()

      expect((await reorder({ resourceIds: [res2.id, res1.id] })).status).toBe(200)
      expect(mockSearch.bulkIndexResources).not.toHaveBeenCalled()
      await expectDocSettled(res1.id)
      await expectDocSettled(res2.id)

      const relabel = await reorder({
        resourceIds: [res2.id, res1.id],
        sections: [
          { resourceId: res2.id, section: 'A' },
          { resourceId: res1.id, section: 'A' },
        ],
      })
      expect(relabel.status).toBe(200)
      // Marked by the relabel, then written and cleared under the lock
      expect(mockSearch.bulkIndexResources).toHaveBeenCalledOnce()
      await expectDocSettled(res1.id)
      await expectDocSettled(res2.id)

      // The same labels sent again change no document
      const same = await reorder({
        resourceIds: [res1.id, res2.id],
        sections: [
          { resourceId: res1.id, section: 'A' },
          { resourceId: res2.id, section: 'A' },
        ],
      })
      expect(same.status).toBe(200)
      expect(mockSearch.bulkIndexResources).toHaveBeenCalledOnce()
    })

    it('should reject partial resourceIds (missing IDs)', async () => {
      const pkg = await createPackage('reorder-partial-pkg')
      const res1 = await createResource(pkg.id, { name: 'first' })
      await createResource(pkg.id, { name: 'second' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: [res1.id] }),
      })
      expect(res.status).toBe(400)
    })

    it('should reject duplicate IDs in resourceIds', async () => {
      const pkg = await createPackage('reorder-dup-pkg')
      const res1 = await createResource(pkg.id, { name: 'first' })
      const res2 = await createResource(pkg.id, { name: 'second' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: [res1.id, res1.id, res2.id] }),
      })
      expect(res.status).toBe(400)
    })

    it('should reject IDs that do not belong to the package', async () => {
      const pkg1 = await createPackage('reorder-other-pkg-1')
      const pkg2 = await createPackage('reorder-other-pkg-2')
      const other = await createResource(pkg2.id, { name: 'other' })
      const own = await createResource(pkg1.id, { name: 'own' })

      const res = await app.request(`/api/v1/packages/${pkg1.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: [own.id, other.id] }),
      })
      expect(res.status).toBe(400)
    })

    it('should reject invalid UUIDs', async () => {
      const pkg = await createPackage('reorder-invalid-pkg')

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: ['not-a-uuid'] }),
      })
      expect(res.status).toBe(400)
    })

    it('should apply the labels it carries for every resource alongside the order', async () => {
      const pkg = await createPackage('reorder-sections-pkg')
      const res1 = await createResource(pkg.id, { name: 'first', section: 'old' })
      const res2 = await createResource(pkg.id, { name: 'second' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resourceIds: [res2.id, res1.id],
          sections: [
            { resourceId: res2.id, section: '  docs / raw ' },
            { resourceId: res1.id, section: null },
          ],
        }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body[0].section).toBe('docs/raw')
      expect(body[1].section).toBeNull()
    })

    it('should put the relabelled resources into the search index', async () => {
      const indexSpy = vi.spyOn(mockSearch, 'bulkIndexResources').mockResolvedValue()
      const pkg = await createPackage('reorder-index-pkg')
      const res1 = await createResource(pkg.id, { name: 'first' })
      const res2 = await createResource(pkg.id, { name: 'second' })
      indexSpy.mockClear()

      const reorder = (body: object) =>
        app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      // The docs carry the labels and not the order, so the order alone rewrites none
      expect((await reorder({ resourceIds: [res2.id, res1.id] })).status).toBe(200)
      expect(indexSpy).not.toHaveBeenCalled()

      const res = await reorder({
        resourceIds: [res2.id, res1.id],
        sections: [
          { resourceId: res2.id, section: 'docs' },
          { resourceId: res1.id, section: null },
        ],
      })
      expect(res.status).toBe(200)
      expect(indexSpy).toHaveBeenCalledTimes(1)
      // Only the resource whose label moved: `res1` had none and still has none
      expect(indexSpy.mock.calls[0][0]).toEqual([
        expect.objectContaining({ id: res2.id, section: 'docs' }),
      ])
      indexSpy.mockRestore()
    })

    it('should leave every label alone when the body carries only the order', async () => {
      const pkg = await createPackage('reorder-order-only-pkg')
      const res1 = await createResource(pkg.id, { name: 'first', section: 'docs' })
      const res2 = await createResource(pkg.id, { name: 'second' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: [res2.id, res1.id] }),
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body[1].id).toBe(res1.id)
      expect(body[1].section).toBe('docs')
    })

    it('should reject an order that would split a run it leaves labelled', async () => {
      const pkg = await createPackage('reorder-order-split-pkg')
      const a = await createResource(pkg.id, { name: 'a', section: 'docs' })
      const b = await createResource(pkg.id, { name: 'b', section: 'docs' })
      const c = await createResource(pkg.id, { name: 'c' })

      const reorder = (resourceIds: string[]) =>
        app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resourceIds }),
        })
      expect((await reorder([a.id, c.id, b.id])).status).toBe(400)
      expect((await reorder([c.id, a.id, b.id])).status).toBe(200)
    })

    it('should reject labels that do not cover every resource, or name one twice', async () => {
      const pkg = await createPackage('reorder-sections-partial-pkg')
      const res1 = await createResource(pkg.id, { name: 'first' })
      const res2 = await createResource(pkg.id, { name: 'second' })

      for (const sections of [
        [{ resourceId: res1.id, section: 'docs' }],
        [
          { resourceId: res1.id, section: 'docs' },
          { resourceId: res1.id, section: 'data' },
        ],
      ]) {
        const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resourceIds: [res1.id, res2.id], sections }),
        })
        expect(res.status).toBe(400)
      }
    })

    it('should reject labels that put one section name in two places', async () => {
      const pkg = await createPackage('reorder-sections-split-pkg')
      const a = await createResource(pkg.id, { name: 'a' })
      const b = await createResource(pkg.id, { name: 'b' })
      const c = await createResource(pkg.id, { name: 'c' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resourceIds: [a.id, b.id, c.id],
          sections: [
            { resourceId: a.id, section: 'docs' },
            { resourceId: b.id, section: null },
            { resourceId: c.id, section: 'docs' },
          ],
        }),
      })
      expect(res.status).toBe(400)
    })

    it('should reject a section for a resource outside the package', async () => {
      const pkg = await createPackage('reorder-sections-foreign-pkg')
      const other = await createPackage('reorder-sections-foreign-other')
      const own = await createResource(pkg.id, { name: 'own' })
      const foreign = await createResource(other.id, { name: 'foreign' })

      const res = await app.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resourceIds: [own.id],
          sections: [{ resourceId: foreign.id, section: 'docs' }],
        }),
      })
      expect(res.status).toBe(400)
    })

    it('should reject unauthenticated requests', async () => {
      const pkg = await createPackage('reorder-unauth-pkg')
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/packages/${pkg.id}/resources/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceIds: [resource.id] }),
      })
      expect(res.status).toBe(401)
    })
  })

  // --- Upload flow ---

  describe('POST /api/v1/resources/:id/upload-url', () => {
    it('should return presigned upload URL', async () => {
      const pkg = await createPackage('upload-url-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.upload_url).toBeDefined()
      expect(typeof body.upload_url).toBe('string')
    })

    it('leaves the resource describing what it still serves', async () => {
      // The upload has only been offered a URL — nothing has been written yet,
      // and abandoning it must not leave the resource claiming to be the file
      // that never arrived (ADR-043).
      const pkg = await createPackage('upload-url-type-pkg')
      const resource = await createResource(pkg.id)

      await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })

      const getRes = await app.request(`/api/v1/resources/${resource.id}`)
      const body = await getRes.json()
      expect(body.url).not.toBe('data.csv')
      expect(body.urlType).not.toBe('upload')
      // Held server-side until the upload lands; never part of the response.
      expect(body).not.toHaveProperty('pendingMetadata')
    })

    it('should reject unauthenticated requests', async () => {
      const pkg = await createPackage('upload-url-unauth-pkg')
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })
      expect(res.status).toBe(401)
    })

    it('should reject invalid input (missing filename)', async () => {
      const pkg = await createPackage('upload-url-invalid-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentType: 'text/csv' }),
      })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/v1/resources/:id/upload', () => {
    it('should accept multipart file upload', async () => {
      const pkg = await createPackage('upload-pkg')
      const resource = await createResource(pkg.id)

      const formData = new FormData()
      const file = new File(['col1,col2\na,b'], 'data.csv', { type: 'text/csv' })
      formData.append('file', file)

      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.pipeline_status).toBe('queued')
      expect(body.job_id).toBeDefined()
    })

    it('should update resource metadata after upload', async () => {
      const pkg = await createPackage('upload-meta-pkg')
      const resource = await createResource(pkg.id)

      const formData = new FormData()
      const content = 'col1,col2\na,b'
      const file = new File([content], 'data.csv', { type: 'text/csv' })
      formData.append('file', file)

      await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
      })

      const getRes = await app.request(`/api/v1/resources/${resource.id}`)
      const body = await getRes.json()
      expect(body.urlType).toBe('upload')
      expect(body.url).toBe('data.csv')
      expect(body.size).toBe(content.length)
      // Served as it was written, so never under the prefix of unconfirmed uploads
      const [row] = await db
        .select({ key: resourceTable.storageKey })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row.key).toMatch(/^resources\//)
    })

    it('records a filename that is not ASCII as it was sent', async () => {
      const pkg = await createPackage('upload-jp-pkg')
      const resource = await createResource(pkg.id)

      const formData = new FormData()
      formData.append('file', new File(['col1,col2\na,b'], '人口統計.csv', { type: 'text/csv' }))
      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
      })
      expect(res.status).toBe(200)

      const body = await (await app.request(`/api/v1/resources/${resource.id}`)).json()
      expect(body.url).toBe('人口統計.csv')
    })

    it('streams a large file through without holding it, and records its size', async () => {
      const pkg = await createPackage('upload-large-pkg')
      const resource = await createResource(pkg.id)
      const bytes = 8 * 1024 * 1024

      const formData = new FormData()
      formData.append('file', new File([Buffer.alloc(bytes, 'x')], 'big.csv', { type: 'text/csv' }))
      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
      })
      expect(res.status).toBe(200)

      const body = await (await app.request(`/api/v1/resources/${resource.id}`)).json()
      expect(body.size).toBe(bytes)
    })

    it('refuses a body declared over the upload cap with 413', async () => {
      const pkg = await createPackage('upload-toolarge-pkg')
      const resource = await createResource(pkg.id)

      const formData = new FormData()
      formData.append('file', new File(['tiny'], 'data.csv', { type: 'text/csv' }))
      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
        // Clear of the request's own cap, which is the file's plus room for
        // the boundaries and headers — a file at exactly the cap has to pass.
        headers: { 'content-length': String(MAX_UPLOAD_SIZE + 2 * 1024 * 1024) },
      })
      expect(res.status).toBe(413)
      expect(await res.json()).toMatchObject({ status: 413 })
      expect(res.headers.get('connection')).toBe('close')
    })

    it('should reject request without file', async () => {
      const pkg = await createPackage('upload-nofile-pkg')
      const resource = await createResource(pkg.id)

      const formData = new FormData()
      formData.append('other', 'value')

      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
      })
      expect(res.status).toBe(400)
    })

    // busboy hands over an `application/octet-stream` part with no filename
    // as a file, and reduces a name to its base, which is '' for these.
    it.each([
      ['no filename', ''],
      ['a directory', '; filename="dir/"'],
      ['a parent reference', '; filename=".."'],
      ['a name over 500 characters', `; filename="${'a'.repeat(501)}.csv"`],
    ])('should reject a file part with %s', async (_, disposition) => {
      const pkg = await createPackage(`upload-badname-${disposition.length}-pkg`)
      const resource = await createResource(pkg.id)
      const boundary = 'badname'

      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body:
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"${disposition}\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n' +
          'a,b\r\n' +
          `--${boundary}--\r\n`,
      })
      expect(res.status).toBe(400)

      // Refused before an upload was prepared for it.
      const [row] = await db
        .select({ pendingStorageKey: resourceTable.pendingStorageKey })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row.pendingStorageKey).toBeNull()
    })

    // Raw bodies, since FormData always sends a type
    it.each([
      ['a part with no type, by its name', null, 'data.csv', 'text/csv'],
      [
        'octet-stream, by its name',
        'application/octet-stream',
        'area.geojson',
        'application/geo+json',
      ],
      ['text/plain, by its name', 'text/plain; charset=utf-8', 'data.csv', 'text/csv'],
      [
        'a part with no type, as text/plain when the name says nothing',
        null,
        'blob.bin',
        'text/plain',
      ],
      [
        'octet-stream when the name says nothing',
        'application/octet-stream',
        'blob.bin',
        'application/octet-stream',
      ],
      [
        'a type the client chose, over its name',
        'application/json',
        'data.csv',
        'application/json',
      ],
    ])('records %s', async (label, partType, name, expected) => {
      const pkg = await createPackage(`upload-type-${label.replace(/[^a-z]+/g, '-')}`)
      const resource = await createResource(pkg.id)
      const boundary = 'parttype'

      const res = await app.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body:
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="${name}"\r\n` +
          (partType ? `Content-Type: ${partType}\r\n` : '') +
          '\r\n' +
          'a,b\r\n' +
          `--${boundary}--\r\n`,
      })
      expect(res.status).toBe(200)

      const [row] = await db
        .select({ mimetype: resourceTable.mimetype })
        .from(resourceTable)
        .where(eq(resourceTable.id, resource.id))
      expect(row.mimetype).toBe(expected)
    })

    it('should reject unauthenticated requests', async () => {
      const pkg = await createPackage('upload-unauth-pkg')
      const resource = await createResource(pkg.id)

      const formData = new FormData()
      formData.append('file', new File(['data'], 'test.csv', { type: 'text/csv' }))

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/upload`, {
        method: 'POST',
        body: formData,
      })
      expect(res.status).toBe(401)
      // Refused before a byte of it was read, which leaves the same connection
      // as one refused halfway through — see `retire-connection`.
      expect(res.headers.get('connection')).toBe('close')
    })
  })

  describe('POST /api/v1/resources/:id/upload-complete', () => {
    it('should enqueue pipeline and return queued status', async () => {
      const pkg = await createPackage('complete-pkg')
      const resource = await createResource(pkg.id)

      // First, prepare the resource via upload-url to set urlType='upload'
      await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 2048, hash: 'sha256:abc' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.pipeline_status).toBe('queued')
      expect(body.job_id).toBeDefined()
    })

    it("writes the replacement's document under the sync lock and leaves no mark", async () => {
      // The promotion lands the replacement's name and format, both in the
      // document; nothing in the pipeline rewrites it
      const pkg = await createPackage('complete-doc-sync-pkg')
      const resource = await createResource(pkg.id)
      await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })
      vi.mocked(mockQueue.enqueue).mockClear()
      vi.mocked(mockSearch.bulkIndexResources).mockClear()

      const res = await app.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 2048 }),
      })
      expect(res.status).toBe(200)

      expect(mockSearch.bulkIndexResources).toHaveBeenCalledWith([
        expect.objectContaining({ id: resource.id }),
      ])
      await expectDocSettled(resource.id)
    })

    it('drops the health verdict — the promoted row serves an upload, not that URL', async () => {
      const pkg = await createPackage('complete-health-pkg')
      const resource = await createResource(pkg.id, { url: 'https://a.example.com/old.csv' })
      await seedHealth(resource.id, { healthStatus: 'error', healthCheckedAt: new Date() })

      await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })
      await app.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 1024 }),
      })

      const health = await readHealth(resource.id)
      expect(health.healthStatus).toBe('unknown')
      expect(health.healthCheckedAt).toBeNull()
    })

    it('records the stored size and leaves the hash for the worker to compute', async () => {
      const pkg = await createPackage('complete-meta-pkg')
      const resource = await createResource(pkg.id)

      await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })

      await app.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Client claims 4096, but the server records the real object size (mock head → 1024).
        // A hash is not accepted at all: version create gates on it (ADR-043),
        // so the caller must not be able to decide what it says.
        body: JSON.stringify({ size: 4096, hash: 'sha256:def' }),
      })

      const getRes = await app.request(`/api/v1/resources/${resource.id}`)
      const body = await getRes.json()
      expect(body.size).toBe(1024)
      expect(body.hash).toBeNull()
    })

    it('should reject an upload whose stored size exceeds the limit', async () => {
      const oversizeStorage = {
        ...storageWithContent,
        head: async () => ({ size: MAX_UPLOAD_SIZE + 1 }),
      }
      const oversizeApp = createTestApp(db, { storage: oversizeStorage })
      const pkg = await createPackage('complete-oversize-pkg')
      const resource = await createResource(pkg.id)

      await oversizeApp.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'big.csv', contentType: 'text/csv' }),
      })

      const res = await oversizeApp.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 10 }),
      })
      // The same refusal as the streamed path: one cap, one status.
      expect(res.status).toBe(413)
    })

    /** Ask for a URL and read back the key it was issued for. */
    async function startUpload(uploadApp: typeof app, resourceId: string) {
      await uploadApp.request(`/api/v1/resources/${resourceId}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })
      const [row] = await db
        .select({ key: resourceTable.storageKey, pendingKey: resourceTable.pendingStorageKey })
        .from(resourceTable)
        .where(eq(resourceTable.id, resourceId))
      return { live: row.key, pendingKey: row.pendingKey! }
    }
    function completeUpload(uploadApp: typeof app, resourceId: string) {
      return uploadApp.request(`/api/v1/resources/${resourceId}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 10 }),
      })
    }
    const liveKey = async (resourceId: string) =>
      (
        await db
          .select({ key: resourceTable.storageKey })
          .from(resourceTable)
          .where(eq(resourceTable.id, resourceId))
      )[0].key

    it('publishes a copy of the pending object, never the object the URL wrote', async () => {
      // The presigned URL outlives this call and a version takes the live
      // object as its own, so the key the URL can still write must not become
      // the live one. The copy is what the row serves; the pending object is
      // parked for the sweep, and the copy's write-ahead record is released.
      const objects = new Map<string, Buffer>()
      const storage = mapStorage(objects, {
        head: async () => ({ size: 10 }),
      }) as unknown as StorageAdapter
      const copyingApp = createTestApp(db, { storage: { ...mockStorage, ...storage } })
      const pkg = await createPackage('complete-copy-pkg')
      const resource = await createResource(pkg.id)
      const { pendingKey } = await startUpload(copyingApp, resource.id)
      objects.set(pendingKey, Buffer.from('a,b\n'))

      expect((await completeUpload(copyingApp, resource.id)).status).toBe(200)

      const key = await liveKey(resource.id)
      expect(pendingKey).toMatch(/^uploads\//)
      expect(key).toMatch(/^resources\//)
      expect(objects.has(key!)).toBe(true)
      const parked = await db
        .select({ key: orphanedObject.key })
        .from(orphanedObject)
        .where(inArray(orphanedObject.key, [pendingKey, key!]))
      expect(parked.map((p) => p.key)).toEqual([pendingKey])
    })

    it('answers 400 when the pending object is gone by the time it is copied', async () => {
      // Nothing seeded: the copy finds no source
      const goneApp = createTestApp(db, {
        storage: {
          ...mockStorage,
          ...(mapStorage(new Map(), {
            head: async () => ({ size: 10 }),
          }) as unknown as StorageAdapter),
          copy: async () => {
            const err = new Error('The specified key does not exist.')
            err.name = 'NoSuchKey'
            throw err
          },
        },
      })
      const pkg = await createPackage('complete-gone-pkg')
      const resource = await createResource(pkg.id)
      await startUpload(goneApp, resource.id)

      expect((await completeUpload(goneApp, resource.id)).status).toBe(400)
    })

    it('rejects a copy that came out over the limit, and removes both objects', async () => {
      // A PUT that lands between the first head and the copy is what the copy
      // holds; the size is measured again from the copy before anything is
      // published.
      const sizes = [10, MAX_UPLOAD_SIZE + 1]
      const deleted: string[] = []
      const racedApp = createTestApp(db, {
        storage: {
          ...mockStorage,
          head: async () => ({ size: sizes.shift() ?? 10 }),
          deleteMany: async (keys: string[]) => {
            deleted.push(...keys)
            return keys
          },
        },
      })
      const pkg = await createPackage('complete-raced-pkg')
      const resource = await createResource(pkg.id)
      const { live, pendingKey } = await startUpload(racedApp, resource.id)

      expect((await completeUpload(racedApp, resource.id)).status).toBe(413)

      // The content being served is untouched: neither object removed was it
      expect(await liveKey(resource.id)).toBe(live)
      expect(deleted).toHaveLength(2)
      expect(deleted).toContain(pendingKey)
      expect(deleted).not.toContain(live)
    })

    it('should reject if resource is not an upload', async () => {
      const pkg = await createPackage('complete-notupload-pkg')
      const resource = await createResource(pkg.id, {
        url: 'https://example.com/data.csv',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(400)
    })

    it('should reject unauthenticated requests', async () => {
      const pkg = await createPackage('complete-unauth-pkg')
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(401)
    })
  })

  describe('GET /api/v1/resources/:id/original-page', () => {
    const URL_OF_PAGE = 'https://www.example.jp/a.html?q="><script>&copy;=1'
    const framable = { healthCheckState: { framable: true } }

    async function linkedPage(name: string, data: Record<string, unknown> = {}) {
      const pkg = await createPackage(name)
      const created = await createResource(pkg.id, { format: 'HTML', url: URL_OF_PAGE, ...data })
      await seedHealth(created.id, framable)
      return created.id as string
    }
    const FRAMED = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' }
    const ask = (id: string, headers: Record<string, string> = FRAMED) =>
      unauthApp.request(`/api/v1/resources/${id}/original-page`, { headers })
    const announced = async (id: string, headers: Record<string, string> = FRAMED) =>
      (
        await (
          await unauthApp.request(`/api/v1/resources/${id}/pipeline-status`, { headers })
        ).json()
      ).has_original_page

    it('frames the page the resource links to, and nothing the request names', async () => {
      const id = await linkedPage('original-page')

      expect(await announced(id)).toBe(true)
      const res = await ask(id)
      expect(res.status).toBe(200)
      const csp = res.headers.get('content-security-policy')
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain('frame-src https:')
      expect(csp).toContain("frame-ancestors 'self'")
      const body = await res.text()
      expect(body).toContain('src="https://www.example.jp/a.html?q=%22%3E%3Cscript%3E&amp;copy;=1"')
      expect(body).not.toContain('<script')
      expect(body).not.toContain('allow-top-navigation')
    })

    it.each([
      ['opened as a page', { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' }],
      // What a sandboxed document viewer is
      ['a frame of another origin', { ...FRAMED, 'sec-fetch-site': 'cross-site' }],
      ['a browser that does not say', {}],
    ])('sends to the site itself: %s', async (_, headers) => {
      const res = await ask(await linkedPage('original-page-elsewhere'), headers)
      expect(res.status).toBe(302)
      expect(new URL(res.headers.get('location')!).host).toBe('www.example.jp')
    })

    it('is not offered to a browser that does not say where a request is from', async () => {
      expect(await announced(await linkedPage('original-page-http'), {})).toBe(false)
    })

    it.each([
      ['another format', { format: 'CSV' }],
      ['http', { url: 'http://www.example.jp/a.html' }],
      ['an upload', { urlType: 'upload' }],
    ])('has none for %s', async (_, data) => {
      const id = await linkedPage('original-page-none', data)
      expect(await announced(id)).toBe(false)
      expect((await ask(id)).status).toBe(404)
    })

    it('has none until the site is known to allow it, nor once the URL changes', async () => {
      const id = await linkedPage('original-page-unknown')
      await seedHealth(id, { healthCheckState: {} })
      expect((await ask(id)).status).toBe(404)

      await seedHealth(id, framable)
      expect((await ask(id)).status).toBe(200)
      await app.request(`/api/v1/resources/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'a', format: 'HTML', url: 'https://other.example/' }),
      })
      expect((await ask(id)).status).toBe(404)
    })

    it('keeps a private dataset its own', async () => {
      const pkg = await createPackage('original-page-private', { private: true })
      const created = await createResource(pkg.id, { format: 'HTML', url: URL_OF_PAGE })
      await seedHealth(created.id, framable)
      expect((await ask(created.id)).status).toBe(404)
      expect(
        (await app.request(`/api/v1/resources/${created.id}/original-page`, { headers: FRAMED }))
          .status
      ).toBe(200)
    })
  })

  describe('GET /api/v1/resources/:id/pipeline-status', () => {
    it('should return null status when no pipeline exists', async () => {
      const pkg = await createPackage('pipeline-status-pkg')
      const resource = await createResource(pkg.id)

      const res = await app.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.id).toBe(resource.id)
      expect(body.pipeline_status).toBeNull()
      expect(body.steps).toEqual([])
    })

    it('should return pipeline status after upload', async () => {
      const pkg = await createPackage('pipeline-status-upload-pkg')
      const resource = await createResource(pkg.id)

      // Trigger pipeline via upload flow
      await app.request(`/api/v1/resources/${resource.id}/upload-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'data.csv', contentType: 'text/csv' }),
      })
      await app.request(`/api/v1/resources/${resource.id}/upload-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.pipeline_status).toBe('queued')
      expect(body.updated).toBeDefined()
    })

    it('should redact error details for non-sysadmin users', async () => {
      const pkg = await createPackage('pipeline-error-redact-pkg')
      const resource = await createResource(pkg.id)

      // Insert pipeline with an error containing internal details
      const [pipeline] = await db
        .insert(resourcePipeline)
        .values({
          resourceId: resource.id,
          status: 'error',
          error: 'S3 bucket kukan-prod: AccessDenied at /internal/path',
        })
        .returning()

      await db.insert(resourcePipelineStep).values({
        pipelineId: pipeline.id,
        stepName: 'fetch',
        status: 'error',
        error: 'Connection refused to 10.0.1.42:9000',
      })

      // Sysadmin sees raw error
      const adminRes = await app.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      const adminBody = await adminRes.json()
      expect(adminBody.error).toContain('S3 bucket kukan-prod')
      expect(adminBody.steps[0].error).toContain('10.0.1.42')

      // Non-sysadmin sees generic message
      const outsiderRes = await outsiderApp.request(
        `/api/v1/resources/${resource.id}/pipeline-status`
      )
      const outsiderBody = await outsiderRes.json()
      expect(outsiderBody.error).toBe('Processing failed')
      expect(outsiderBody.steps[0].error).toBe('Processing failed')
      expect(JSON.stringify(outsiderBody)).not.toContain('kukan-prod')
      expect(JSON.stringify(outsiderBody)).not.toContain('10.0.1.42')
    })

    it('should show the reason to someone who may edit the resource', async () => {
      // They entered the URL, so "Processing failed" leaves them with nothing
      // to act on — the redaction above is for everyone else
      const pkg = await createPackage('pipeline-error-editor-pkg')
      const resource = await createResource(pkg.id)
      await app.request(`/api/v1/organizations/${testOrgId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'editor' }),
      })

      await db.insert(resourcePipeline).values({
        resourceId: resource.id,
        status: 'error',
        error: 'fetch failed: 404 Not Found',
      })

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      const body = await res.json()
      expect(body.error).toBe('fetch failed: 404 Not Found')
    })

    it('should return 404 for a draft resource to anonymous users (ADR-039)', async () => {
      const draftRes = await app.request('/api/v1/packages/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const draft = await draftRes.json()
      const resource = await createResource(draft.id)

      const anon = await unauthApp.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      expect(anon.status).toBe(404)

      // The creator still sees the status
      const mine = await app.request(`/api/v1/resources/${resource.id}/pipeline-status`)
      expect(mine.status).toBe(200)
    })
  })

  describe('GET /api/v1/resources/:id/schema (ADR-032)', () => {
    const schema = {
      rowCount: 2,
      columns: [
        { name: 'id', type: 'integer', nullable: false, nullCount: 0 },
        { name: 'name', type: 'string', nullable: true, nullCount: 1 },
      ],
    }

    // A pipeline row already exists (created when the resource was enqueued),
    // so upsert the schema into its metadata. Queryable requires a live preview
    // Parquet describing the current content, so the default fixture stores a
    // preview key and a sourceHash matching the resource's hash.
    async function storeSchema(
      resourceId: string,
      {
        previewKey = 'previews/test.parquet',
        storedSchema = schema,
        sourceHash = 'sha256:live',
      }: { previewKey?: string | null; storedSchema?: typeof schema; sourceHash?: string } = {}
    ) {
      await db
        .update(resourceTable)
        .set({ hash: 'sha256:live' })
        .where(eq(resourceTable.id, resourceId))
      const metadata = { schema: storedSchema, sourceHash }
      await db
        .insert(resourcePipeline)
        .values({ resourceId, status: 'complete', previewKey, metadata })
        .onConflictDoUpdate({
          target: resourcePipeline.resourceId,
          set: { status: 'complete', previewKey, metadata },
        })
    }

    it('returns queryable=false when no schema is stored', async () => {
      const pkg = await createPackage('schema-none-pkg')
      const resource = await createResource(pkg.id, { name: 'no-schema.csv' })

      const res = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        id: resource.id,
        queryable: false,
        odataKey: null,
        odataRefusal: null,
        odataWideRows: false,
        odataRenamed: [],
        primaryKey: null,
        schema: null,
        columnRoles: null,
      })
    })

    it('says why a workbook is not a table to its editors only', async () => {
      const pkg = await createPackage('schema-workbook-pkg')
      const resource = await createResource(pkg.id, { name: 'book.xlsx', format: 'XLSX' })
      const storageKey = getStorageKey(pkg.id, resource.id, 'v1')
      await db.insert(resourceVersion).values({
        resourceId: resource.id,
        version: 1,
        storageKey,
        hash: 'sha256:v1',
        origin: 'upload',
        format: 'XLSX',
        schema: { rowCount: 0, columns: [] },
        noTableReason: 'header-blank',
        readingProposal: { reasons: ['header-blank', 'title-or-footer'] },
      })
      // Serving v1
      await db
        .update(resourceTable)
        .set({ storageKey, hash: 'sha256:v1' })
        .where(eq(resourceTable.id, resource.id))

      const editor = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect((await editor.json()).noTableReasons).toEqual(['header-blank', 'title-or-footer'])

      const reader = await unauthApp.request(`/api/v1/resources/${resource.id}/schema`)
      expect(await reader.json()).not.toHaveProperty('noTableReasons')

      // A new file the Version step has not reached: v1's reasons are not its
      await db
        .update(resourceTable)
        .set({ storageKey: getStorageKey(pkg.id, resource.id, 'v2'), hash: 'sha256:v2' })
        .where(eq(resourceTable.id, resource.id))
      const newer = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(await newer.json()).not.toHaveProperty('noTableReasons')
    })

    it('returns the stored schema with queryable=true', async () => {
      const pkg = await createPackage('schema-pkg')
      const resource = await createResource(pkg.id, { name: 'with-schema.csv' })
      await storeSchema(resource.id)

      const res = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        id: resource.id,
        queryable: true,
        // What the feed will key on, so the page can say it for this table
        // rather than describing the rule (ADR-055 残課題 2)
        odataKey: { names: ['RowId'], synthetic: true, fallback: 'not-designated' },
        odataRefusal: null,
        odataWideRows: false,
        odataRenamed: [],
        primaryKey: null,
        schema,
        columnRoles: null,
      })
    })

    it('returns queryable=false for an empty schema (interpretation produced no table)', async () => {
      const pkg = await createPackage('schema-empty-pkg')
      const resource = await createResource(pkg.id, { name: 'ragged.csv' })
      const empty = { rowCount: 0, columns: [] }
      await storeSchema(resource.id, { previewKey: null, storedSchema: empty })

      const res = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        id: resource.id,
        queryable: false,
        odataKey: null,
        odataRefusal: null,
        odataWideRows: false,
        odataRenamed: [],
        primaryKey: null,
        schema: empty,
        columnRoles: null,
      })
    })

    it('returns queryable=false when the preview describes replaced content (stale)', async () => {
      const pkg = await createPackage('schema-stale-pkg')
      const resource = await createResource(pkg.id, { name: 'replaced.csv' })
      // A failed re-interpretation keeps the previous preview/schema; their
      // sourceHash no longer matches the resource's current hash.
      await storeSchema(resource.id, { sourceHash: 'sha256:old' })

      const res = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        id: resource.id,
        queryable: false,
        odataKey: null,
        odataRefusal: null,
        odataWideRows: false,
        odataRenamed: [],
        primaryKey: null,
        schema,
        columnRoles: null,
      })
    })

    it('returns queryable=false when the preview is gone but the schema remains (purged version)', async () => {
      const pkg = await createPackage('schema-purged-pkg')
      const resource = await createResource(pkg.id, { name: 'purged.csv' })
      await storeSchema(resource.id, { previewKey: null })

      const res = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(200)
      // The schema stays readable for display; only the queryable claim drops.
      expect(await res.json()).toEqual({
        id: resource.id,
        queryable: false,
        odataKey: null,
        odataRefusal: null,
        odataWideRows: false,
        odataRenamed: [],
        primaryKey: null,
        schema,
        columnRoles: null,
      })
    })

    it('carries the resource primary-key setting beside the schema', async () => {
      const pkg = await createPackage('schema-pk-pkg')
      const resource = await createResource(pkg.id, { name: 'keyed.csv' })
      await db
        .update(resourceTable)
        .set({ columnSettings: { primaryKey: ['id'] } })
        .where(eq(resourceTable.id, resource.id))
      await storeSchema(resource.id)

      const res = await app.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        id: resource.id,
        queryable: true,
        // Designated, but the stored schema carries no bounds for the integer
        // column, and an unknown range is not one a JSON number holds exactly
        odataKey: { names: ['RowId'], synthetic: true, fallback: 'unsafe-integers' },
        odataRefusal: null,
        odataWideRows: false,
        odataRenamed: [],
        primaryKey: ['id'],
        schema,
        columnRoles: null,
      })
    })

    it('names no column of the settings the table served now does not have', async () => {
      const pkg = await createPackage('schema-gone-key-pkg')
      const resource = await createResource(pkg.id, { name: 'purged.csv' })
      await db
        .update(resourceTable)
        .set({ columnSettings: { primaryKey: ['id', '消えた列'], roles: { 消えた列: 'name' } } })
        .where(eq(resourceTable.id, resource.id))

      const read = async (path: string) => {
        const res = await unauthApp.request(path)
        expect(res.status).toBe(200)
        const text = await res.text()
        expect(text).not.toContain('消えた列')
        expect(text).not.toContain('columnSettings')
        return JSON.parse(text)
      }
      const schemaPath = `/api/v1/resources/${resource.id}/schema`
      // No table at all, as after the last version is purged, then another one
      expect((await read(schemaPath)).primaryKey).toBeNull()
      await storeSchema(resource.id)
      expect((await read(schemaPath)).primaryKey).toBeNull()
      await read(`/api/v1/resources/${resource.id}`)
      await read(`/api/v1/packages/${pkg.id}`)
      await read(`/api/v1/packages/${pkg.id}/resources`)
    })

    it('denies access to a private resource for unauthenticated users', async () => {
      const pkg = await createPackage('schema-private-pkg', { private: true })
      const resource = await createResource(pkg.id, { name: 'secret.csv' })
      await storeSchema(resource.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/schema`)
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/:id/download', () => {
    it('should redirect to external URL for non-upload resource', async () => {
      const pkg = await createPackage('dl-ext-pkg')
      const resource = await createResource(pkg.id, {
        url: 'https://example.com/data.csv',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/download`, {
        redirect: 'manual',
      })
      expect(res.status).toBe(302)
      expect(res.headers.get('Location')).toBe('https://example.com/data.csv')
    })

    it('should return 404 for non-existent resource', async () => {
      const res = await app.request(
        '/api/v1/resources/550e8400-e29b-41d4-a716-446655440000/download'
      )
      expect(res.status).toBe(404)
    })

    it('should return 404 when file is missing from storage (NoSuchKey)', async () => {
      const pkg = await createPackage('dl-missing-pkg')
      const resource = await createResource(pkg.id, {
        url: 'missing.csv',
        urlType: 'upload',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/download`)
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/formats', () => {
    it('should return distinct formats', async () => {
      const pkg = await createPackage('formats-pkg')
      await createResource(pkg.id, { format: 'CSV' })
      await createResource(pkg.id, { format: 'JSON' })
      await createResource(pkg.id, { format: 'CSV' }) // duplicate

      const res = await app.request('/api/v1/resources/formats')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body).toContain('CSV')
      expect(body).toContain('JSON')
      // Should not have duplicates
      expect(body.filter((f: string) => f === 'CSV')).toHaveLength(1)
    })

    it('should return empty array when no resources exist', async () => {
      const res = await app.request('/api/v1/resources/formats')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body).toEqual([])
    })

    // Formats are free text, so one used only by a private dataset is itself
    // a leak: it must stay out of the public filter candidates.
    it('should hide formats used only by invisible private datasets', async () => {
      const pub = await createPackage('formats-pub-pkg')
      await createResource(pub.id, { format: 'CSV' })
      const priv = await createPackage('formats-priv-pkg', { private: true })
      await createResource(priv.id, { format: 'GeoJSON' })

      for (const client of [unauthApp, outsiderApp]) {
        expect(await (await client.request('/api/v1/resources/formats')).json()).toEqual(['CSV'])
      }

      // A member of the owning org and a sysadmin see the private one too
      await app.request('/api/v1/organizations/test-org-res/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'member' }),
      })
      for (const client of [outsiderApp, app]) {
        expect(await (await client.request('/api/v1/resources/formats')).json()).toEqual([
          'CSV',
          'GeoJSON',
        ])
      }
    })
  })

  describe('POST /api/v1/resources/:id/run-pipeline', () => {
    it('should enqueue pipeline for authenticated user', async () => {
      const pkg = await createPackage('run-pipeline-pkg')
      const resource = await createResource(pkg.id, {
        url: 'https://example.com/data.csv',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/run-pipeline`, {
        method: 'POST',
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.pipeline_status).toBe('queued')
      expect(body.job_id).toBeDefined()
    })

    it('asks the queue to fold the run into one already waiting', async () => {
      // Pressed again before a worker gets to it, the waiting run stands for it
      const pkg = await createPackage('run-pipeline-repeat-pkg')
      const resource = await createResource(pkg.id, {
        url: 'https://example.com/data.csv',
      })
      vi.mocked(mockQueue.enqueue).mockClear()

      await app.request(`/api/v1/resources/${resource.id}/run-pipeline`, { method: 'POST' })

      expect(mockQueue.enqueue).toHaveBeenCalledWith(
        'resource-pipeline',
        { resourceId: resource.id },
        expect.objectContaining({ priority: 'high', unlessWaiting: true })
      )
    })

    it('repairs by rebuilding, without fetching', async () => {
      // The safe repair after a revert, reachable from the screen alone rather
      // than only by resending a request someone had to keep (ADR-044 §4).
      const pkg = await createPackage('run-pipeline-rebuild-pkg')
      const resource = await createResource(pkg.id, {
        url: 'https://example.com/data.csv',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/run-pipeline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rebuildOnly: true }),
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ queued: true, cleared: null })
    })

    it('should return 401 for unauthenticated users', async () => {
      const pkg = await createPackage('run-pipeline-unauth-pkg')
      const resource = await createResource(pkg.id)

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/run-pipeline`, {
        method: 'POST',
      })
      expect(res.status).toBe(401)
    })

    it('should return 404 for nonexistent resource', async () => {
      const res = await app.request(
        '/api/v1/resources/00000000-0000-0000-0000-000000000099/run-pipeline',
        { method: 'POST' }
      )
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/v1/resources/:id/versions', () => {
    it('should not hand a purge reason to a reader of the resource', async () => {
      // The list is gated on the resource's visibility alone, so on a public
      // dataset this is an anonymous read. A purge reason is free text about
      // content that was destroyed — for a takedown it can describe the very
      // thing that had to go — so it is not on the view at all. Asserted
      // on the response, because that is the surface the issue was about.
      const pkg = await createPackage('versions-reason-pkg')
      const resource = await createResource(pkg.id)
      await db.insert(resourceVersion).values({
        resourceId: resource.id,
        version: 1,
        storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
        hash: 'sha256:v1',
        origin: 'upload',
        state: 'purged',
        purgedAt: new Date(),
        purgeReason: 'names the complainant',
      })

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/versions`)

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.versions).toHaveLength(1)
      expect(body.versions[0]).not.toHaveProperty('purgeReason')
      // Not by serialising to nothing, either: the whole body must not carry it.
      expect(JSON.stringify(body)).not.toContain('complainant')
      // The date stays — it explains the gap in version numbers.
      expect(body.versions[0].purgedAt).not.toBeNull()
    })

    it('marks only the anonymous response publicly cacheable', async () => {
      // The public page's history section reads this route anonymously, so the
      // anonymous variant is shared-cacheable; a signed-in user must see their
      // own purge reflected immediately (ADR-026).
      const pkg = await createPackage('versions-cache-pkg')
      const resource = await createResource(pkg.id)
      await db.insert(resourceVersion).values({
        resourceId: resource.id,
        version: 1,
        storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
        hash: 'sha256:v1',
        origin: 'upload',
      })

      const anonymous = await unauthApp.request(`/api/v1/resources/${resource.id}/versions`)
      expect(anonymous.status).toBe(200)
      expect(anonymous.headers.get('Cache-Control')).toContain('public')

      const authed = await app.request(`/api/v1/resources/${resource.id}/versions`)
      expect(authed.status).toBe(200)
      expect(authed.headers.get('Cache-Control') ?? '').not.toContain('public')

      const single = await unauthApp.request(`/api/v1/resources/${resource.id}/versions/1`)
      expect(single.status).toBe(200)
      expect(single.headers.get('Cache-Control')).toContain('public')
    })

    it('never marks an error response cacheable', async () => {
      // The route comment leans on this: errors travel through onError, and
      // whether publicCache() sees them at all is a Hono composition detail —
      // so the guarantee is pinned here rather than argued from internals.
      const priv = await createPackage('versions-cache-priv-pkg', { private: true })
      const privResource = await createResource(priv.id)
      const hidden = await unauthApp.request(`/api/v1/resources/${privResource.id}/versions`)
      expect(hidden.status).toBe(404)
      expect(hidden.headers.get('Cache-Control') ?? '').not.toContain('public')

      // Number.isInteger(4294967296) is true — the int4 cap refuses it before
      // anything touches the database, so no resource needs to exist.
      const oversized = await unauthApp.request(
        '/api/v1/resources/00000000-0000-0000-0000-000000000099/versions/4294967296'
      )
      expect(oversized.status).toBe(400)
      expect(oversized.headers.get('Cache-Control') ?? '').not.toContain('public')
    })
  })

  // ADR-043 layer 2. Gated on visibility like the other version routes: the
  // public resource page shows the diff beside each version's download.
  describe('GET /api/v1/resources/:id/versions/:v/diff', () => {
    /** Two versions whose earlier one the ingest refused on its key. */
    async function createKeyRefusedPair(name: string, options?: { private?: boolean }) {
      const pkg = await createPackage(name, options)
      const resource = await createResource(pkg.id)
      await db.insert(resourceVersion).values([
        {
          resourceId: resource.id,
          version: 1,
          storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
          hash: 'sha256:v1',
          origin: 'upload',
          lakeIngestReason: 'key-null',
        },
        {
          resourceId: resource.id,
          version: 2,
          storageKey: getStorageKey(pkg.id, resource.id, 'v2'),
          hash: 'sha256:v2',
          origin: 'upload',
        },
      ])
      return resource
    }

    it('should answer an unauthenticated reader on a public dataset', async () => {
      const resource = await createKeyRefusedPair('diff-unauth-pkg')

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/versions/2/diff`)
      expect(res.status).toBe(200)
      // Why the load was refused is the editors' to act on; a reader is told
      // only that there is nothing to compare
      expect(await res.json()).toMatchObject({
        available: false,
        reason: 'not-ingested',
        reasonVersion: 1,
      })
    })

    it('should withhold the refusal from a signed-in user who cannot edit the dataset', async () => {
      const resource = await createKeyRefusedPair('diff-outsider-pkg')

      const res = await outsiderApp.request(`/api/v1/resources/${resource.id}/versions/2/diff`)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ available: false, reason: 'not-ingested' })
    })

    it('should name the refusal to an editor', async () => {
      const resource = await createKeyRefusedPair('diff-editor-reason-pkg')

      const res = await app.request(`/api/v1/resources/${resource.id}/versions/2/diff`)
      expect(await res.json()).toMatchObject({
        available: false,
        reason: 'key-null',
        reasonVersion: 1,
      })
    })

    it('should return 404 for a private dataset to an unauthenticated reader', async () => {
      const resource = await createKeyRefusedPair('diff-private-pkg', { private: true })

      const res = await unauthApp.request(`/api/v1/resources/${resource.id}/versions/2/diff`)
      expect(res.status).toBe(404)
    })

    it('should report no previous version for an editor when v1 is all there is', async () => {
      const pkg = await createPackage('diff-editor-pkg')
      const resource = await createResource(pkg.id)
      await db.insert(resourceVersion).values({
        resourceId: resource.id,
        version: 1,
        storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
        hash: 'sha256:v1',
        origin: 'upload',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/versions/1/diff`)
      expect(res.status).toBe(200)
      // Resolved without ever opening a lake session.
      expect(await res.json()).toMatchObject({ available: false, reason: 'no-previous-version' })
      // An answer that can change the moment the backfill runs is not cached.
      expect(res.headers.get('Cache-Control')).toBeNull()
    })

    it('should not cache the answer a purge leaves behind', async () => {
      // The end of the story this route got wrong: it promised a computed diff
      // was `immutable` for a day, and purging a version destroys the snapshot
      // it was read from — so a purged version's rows stayed on screen, past a
      // reload, for anyone who had opened that diff. What a purge leaves
      // is this, and it must not be held at all.
      const pkg = await createPackage('diff-purged-pkg')
      const resource = await createResource(pkg.id)
      await db.insert(resourceVersion).values({
        resourceId: resource.id,
        version: 1,
        storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
        hash: 'sha256:v1',
        origin: 'upload',
        state: 'purged',
      })
      await db.insert(resourceVersion).values({
        resourceId: resource.id,
        version: 2,
        storageKey: getStorageKey(pkg.id, resource.id, 'v2'),
        hash: 'sha256:v2',
        origin: 'upload',
      })

      const res = await app.request(`/api/v1/resources/${resource.id}/versions/2/diff`)

      expect(await res.json()).toMatchObject({ available: false, reason: 'purged' })
      expect(res.headers.get('Cache-Control')).toBeNull()
    })
  })
})

describe('PUT /api/v1/resources/:id/column-settings', () => {
  /**
   * A resource whose live version records these columns — the artifact the
   * check reads, and the one the ingest will read later (spec §6.4).
   */
  async function withColumns(
    name: string,
    columns: string[],
    stats: {
      rowCount?: number
      distinctCount?: number
      nullCount?: number
      /** Per-column inferred type, for the columns that are not strings. */
      types?: Record<string, ResourceColumnType>
      /** Columns that are a Point's coordinates, taken out of its shape. */
      fromShape?: string[]
    } = {}
  ) {
    const pkg = await createPackage(name)
    const resource = await createResource(pkg.id)
    const [live] = await db
      .select({ storageKey: resourceTable.storageKey })
      .from(resourceTable)
      .where(eq(resourceTable.id, resource.id))
    await db.insert(resourceVersion).values({
      resourceId: resource.id,
      version: 1,
      storageKey: live.storageKey!,
      size: 100,
      hash: 'sha256:v1',
      origin: 'upload',
      format: 'csv',
      schema: {
        rowCount: stats.rowCount ?? 2,
        columns: columns.map((column) => ({
          name: column,
          type: stats.types?.[column] ?? ('string' as const),
          nullable: false,
          nullCount: stats.nullCount ?? 0,
          ...(stats.distinctCount === undefined ? {} : { distinctCount: stats.distinctCount }),
          ...(stats.fromShape?.includes(column) && { fromShape: true as const }),
        })),
      },
    })
    return resource
  }

  /** A real queue, for the cases only the job table can answer (ADR-058). */
  const appWithJobs = createTestApp(db, { queue: new PostgresJobQueue({ db }) })
  const pipelineJobs = () => db.$count(job, eq(job.state, 'ready'))

  const setKey = (id: string, primaryKey: string[] | null, via = app) =>
    via.request(`/api/v1/resources/${id}/column-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey }),
    })

  const storedSettings = async (id: string) =>
    (
      await db
        .select({ settings: resourceTable.columnSettings })
        .from(resourceTable)
        .where(eq(resourceTable.id, id))
    )[0].settings

  it('settles the key and queues the run that carries it into a version', async () => {
    // The version is the gate's to create — this says a job is on its way and
    // nothing more (spec §6.4).
    const resource = await withColumns('key-set-pkg', ['order', 'line'])

    const res = await setKey(resource.id, ['order', 'line'])

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ primaryKey: ['order', 'line'], queued: true })
    expect(await storedSettings(resource.id)).toEqual({ primaryKey: ['order', 'line'] })
  })

  it('queues nothing once a version carries the key', async () => {
    // A picker sends back what it was shown. What settles it is the version, not
    // the setting: the run this queued would create no version, since the gate
    // would find nothing to tell apart.
    const resource = await withColumns('key-same-pkg', ['id'])
    await setKey(resource.id, ['id'])
    await db
      .update(resourceVersion)
      .set({ lakeKeyColumns: ['id'] })
      .where(eq(resourceVersion.resourceId, resource.id))

    const res = await setKey(resource.id, ['id'])

    expect(await res.json()).toMatchObject({ primaryKey: ['id'], queued: null })
  })

  it('queues once when the same settle is sent twice before the version exists', async () => {
    // The version cannot carry the key until the run reaches its Version step,
    // so "not carried yet" is true of a resend seconds later. The job already on
    // its way is what settles it — a second one would arrive to find the version
    // made and the gate with nothing to tell apart.
    const resource = await withColumns('key-double-send-pkg', ['id'])

    const first = await setKey(resource.id, ['id'], appWithJobs)
    expect(await first.json()).toMatchObject({ queued: true })
    const second = await setKey(resource.id, ['id'], appWithJobs)
    expect(await second.json()).toMatchObject({ queued: null })

    expect(await pipelineJobs()).toBe(1)
  })

  it('waits for a long run whose current step has just started', async () => {
    // `startStep` dates the run on the step row, not on `resource_pipeline`, and
    // the claim's own liveness is judged from the newer of the claim and the
    // last step start. Read by `updated` alone, a run past the window but still
    // working would look dead here — and the second rebuild would arrive behind
    // it, after `enqueue` had already put the row back to `queued`.
    const resource = await withColumns('key-long-run-pkg', ['id'])
    await setKey(resource.id, ['id'])
    const [pipeline] = await db
      .update(resourcePipeline)
      .set({
        status: 'processing',
        updated: new Date(Date.now() - CLAIM_STALE_AFTER_MS - 1000),
        claimOwner: randomUUID(),
        claimKind: 'run',
        claimOwnerAt: new Date(Date.now() - CLAIM_STALE_AFTER_MS - 1000),
      })
      .where(eq(resourcePipeline.resourceId, resource.id))
      .returning({ id: resourcePipeline.id })
    await db.insert(resourcePipelineStep).values({
      pipelineId: pipeline.id,
      stepName: 'interpret',
      status: 'running',
      startedAt: new Date(),
    })
    vi.mocked(mockQueue.enqueue).mockClear()

    expect(await (await setKey(resource.id, ['id'])).json()).toMatchObject({ queued: null })
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  it('re-queues when the row says `queued` but its job is gone', async () => {
    // A job that died before its run started leaves the row saying `queued`.
    // Trusted bare, that row would suppress every resend and the setting would
    // have no way of reaching a version — so the job table is asked instead.
    const resource = await withColumns('key-dead-job-pkg', ['id'])
    await setKey(resource.id, ['id'], appWithJobs)
    await db.update(job).set({ state: 'dead' })

    const resend = await setKey(resource.id, ['id'], appWithJobs)
    expect(await resend.json()).toMatchObject({ queued: true })
    expect(await pipelineJobs()).toBe(1)
  })

  it('re-queues on a resend when the first enqueue failed', async () => {
    // The setting is saved either way, so a resend finds nothing to write — and
    // nothing sweeps up a resource whose setting and newest version disagree.
    // Asking the version rather than the setting is what makes the resend the
    // repair.
    const resource = await withColumns('key-requeue-pkg', ['id'])
    // A refused enqueue writes neither the row nor the job, so the "a run is
    // already on its way" guard does not catch this resend.
    vi.mocked(mockQueue.enqueue).mockRejectedValueOnce(new Error('queue is down'))

    expect(await (await setKey(resource.id, ['id'])).json()).toMatchObject({ queued: false })

    expect(await (await setKey(resource.id, ['id'])).json()).toMatchObject({ queued: true })
  })

  it('queues nothing for a resource with no versions to carry the key', async () => {
    // The first version it gets freezes the setting at its own creation, so
    // there is no run owed — and repeated calls do not pile up jobs that can
    // only fail on a resource with nothing to rebuild from.
    const pkg = await createPackage('key-no-versions-pkg')
    const resource = await createResource(pkg.id)

    expect(await (await setKey(resource.id, null)).json()).toMatchObject({ queued: null })
  })

  it('moves the resource timestamp, because a person changed it', async () => {
    const resource = await withColumns('key-updated-pkg', ['id'])
    const [before] = await db
      .select({ updated: resourceTable.updated })
      .from(resourceTable)
      .where(eq(resourceTable.id, resource.id))

    await setKey(resource.id, ['id'])

    const [after] = await db
      .select({ updated: resourceTable.updated })
      .from(resourceTable)
      .where(eq(resourceTable.id, resource.id))
    expect(after.updated.getTime()).toBeGreaterThan(before.updated.getTime())
  })

  it('takes the key off, and treats an empty list as taking it off', async () => {
    const resource = await withColumns('key-unset-pkg', ['id'])
    await setKey(resource.id, ['id'])
    // The run landed: the newest version carries the key that is now being
    // taken off, so going keyless is a change a version still has to record.
    await db
      .update(resourceVersion)
      .set({ lakeKeyColumns: ['id'] })
      .where(eq(resourceVersion.resourceId, resource.id))

    expect(await (await setKey(resource.id, [])).json()).toMatchObject({
      primaryKey: null,
      queued: true,
    })
    expect(await storedSettings(resource.id)).toEqual({})
  })

  it('refuses a column the live version does not have', async () => {
    // Refused now rather than left to become a `lake_ingest_reason` hours later
    // (spec §6.6) — though the columns can still move under a key that was valid
    // when it was set, which is what that reason records.
    const resource = await withColumns('key-missing-col-pkg', ['id'])

    const res = await setKey(resource.id, ['nope'])

    expect(res.status).toBe(400)
    expect((await res.json()).detail).toContain('nope')
  })

  it('refuses a floating-point column, because it cannot identify a row', async () => {
    // Not because layer 2 breaks on one — DuckDB matches `NaN` to `NaN` — but
    // because the key leaves the system: `1.0` and `1` are the same double, so
    // two spellings the file keeps apart collapse into one key, and OData
    // leaves `Edm.Double` out of the key types it allows (ADR-055).
    const resource = await withColumns('key-float-pkg', ['id', 'ratio'], {
      distinctCount: 2,
      types: { ratio: 'float' },
    })

    const res = await setKey(resource.id, ['ratio'])

    expect(res.status).toBe(400)
    expect((await res.json()).detail).toContain('ratio')
    expect(await storedSettings(resource.id)).toEqual({})
    // In a composite key too: the combination rests on the same column.
    expect((await setKey(resource.id, ['id', 'ratio'])).status).toBe(400)
    expect((await setKey(resource.id, ['id'])).status).toBe(200)
  })

  it('leaves a key already resting on such a column alone, and still re-queues it', async () => {
    // The setting is loading rows in layer 2 today. Stripping it would turn
    // every later diff back into removals and additions and cost a version to
    // do it — the publisher's call, not a migration's. So only a *change* is
    // refused, which leaves the resend that repairs a failed enqueue working.
    const resource = await withColumns('key-float-standing-pkg', ['id', 'ratio'], {
      distinctCount: 2,
      types: { ratio: 'float' },
    })
    await db
      .update(resourceTable)
      .set({ columnSettings: { primaryKey: ['ratio'] } })
      .where(eq(resourceTable.id, resource.id))

    expect(await (await setKey(resource.id, ['ratio'])).json()).toMatchObject({
      primaryKey: ['ratio'],
      queued: true,
    })
    // And the way out of it is open.
    expect((await setKey(resource.id, ['id'])).status).toBe(200)
  })

  it('reads the live version, not the cached interpretation', async () => {
    // The cached one is the worker's to rewrite, and a run whose Interpret
    // failed leaves it describing the content before this one. A key picked off
    // that stale list would pass here and reach the ingest as `key-missing`.
    const resource = await withColumns('key-stale-cache-pkg', ['id'])
    await db.insert(resourcePipeline).values({
      resourceId: resource.id,
      metadata: {
        schema: {
          rowCount: 1,
          columns: [{ name: 'gone', type: 'string', nullable: false, nullCount: 0 }],
        },
      },
    })

    expect((await setKey(resource.id, ['gone'])).status).toBe(400)
    expect((await setKey(resource.id, ['id'])).status).toBe(200)
  })

  it('refuses a key on a resource with no interpreted columns', async () => {
    const pkg = await createPackage('key-no-schema-pkg')
    const resource = await createResource(pkg.id)

    expect((await setKey(resource.id, ['id'])).status).toBe(400)
  })

  const setSettings = (id: string, body: object, via = app) =>
    via.request(`/api/v1/resources/${id}/column-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('settles role overrides beside the key, and rebuilds for them without a version', async () => {
    // A role is not part of a version's identity (ADR-063 §決定 5): the run it
    // queues is a rebuild, which rewrites the profile and the index only
    const resource = await withColumns('roles-set-pkg', ['id', '区分'])
    await setKey(resource.id, ['id'])
    await db
      .update(resourceVersion)
      .set({ lakeKeyColumns: ['id'] })
      .where(eq(resourceVersion.resourceId, resource.id))
    vi.mocked(mockQueue.enqueue).mockClear()

    const res = await setSettings(resource.id, { primaryKey: ['id'], roles: { 区分: 'category' } })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ roles: { 区分: 'category' }, queued: true })
    expect(await storedSettings(resource.id)).toEqual({
      primaryKey: ['id'],
      roles: { 区分: 'category' },
    })
    expect(mockQueue.enqueue).toHaveBeenCalledWith(
      PIPELINE_JOB_TYPE,
      expect.objectContaining({ resourceId: resource.id, rebuildOnly: true }),
      expect.anything()
    )
    expect(await db.$count(resourceVersion, eq(resourceVersion.resourceId, resource.id))).toBe(1)
  })

  it('queues roles once when the same apply is sent twice before the run lands', async () => {
    // The job already on its way reads them: a second one would read the same
    const resource = await withColumns('roles-double-send-pkg', ['id', '区分'])
    const body = { primaryKey: null, roles: { 区分: 'category' } }

    expect(await (await setSettings(resource.id, body, appWithJobs)).json()).toMatchObject({
      queued: true,
    })
    expect(await (await setSettings(resource.id, body, appWithJobs)).json()).toMatchObject({
      queued: null,
    })
    expect(await pipelineJobs()).toBe(1)
  })

  it('settles types beside the key and queues the run that freezes them (ii-c §8.2)', async () => {
    const resource = await withColumns('types-set-pkg', ['id', 'rate'])

    const res = await setSettings(resource.id, {
      primaryKey: ['id'],
      types: { rate: 'decimal', id: 'string' },
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      types: { rate: 'decimal', id: 'string' },
      queued: true,
    })
    expect(await storedSettings(resource.id)).toEqual({
      primaryKey: ['id'],
      types: { rate: 'decimal', id: 'string' },
    })
    // Not in a version until the run lands
    const view = await (
      await app.request(`/api/v1/resources/${resource.id}/column-settings`)
    ).json()
    expect(view).toMatchObject({ types: { rate: 'decimal', id: 'string' }, carried: false })
  })

  it('refuses a type for a column the live version lacks, or one it cannot read', async () => {
    const resource = await withColumns('types-refuse-pkg', ['id'])

    expect(
      (await setSettings(resource.id, { primaryKey: null, types: { gone: 'string' } })).status
    ).toBe(400)
    expect(
      (await setSettings(resource.id, { primaryKey: null, types: { id: 'date:%Q' } })).status
    ).toBe(400)
    expect(await storedSettings(resource.id)).toEqual({})
  })

  it("settles no shape, nothing as a shape, and no shape's coordinate (ADR-066)", async () => {
    const resource = await withColumns('types-shape-pkg', ['id', 'geometry_lon', 'geometry'], {
      types: { id: 'string', geometry_lon: 'float', geometry: 'geometry' },
      fromShape: ['geometry_lon'],
    })

    expect(
      (await setSettings(resource.id, { primaryKey: null, types: { geometry: 'string' } })).status
    ).toBe(400)
    expect(
      (await setSettings(resource.id, { primaryKey: null, types: { id: 'geometry' } })).status
    ).toBe(400)
    expect(
      (await setSettings(resource.id, { primaryKey: null, types: { geometry_lon: 'decimal' } }))
        .status
    ).toBe(400)
    expect(await storedSettings(resource.id)).toEqual({})
  })

  it('keeps a settled type sent back as it stood, though its column has gone', async () => {
    // What the next version reports as missing (§8.3); dropping it would hide that
    const resource = await withColumns('types-kept-pkg', ['id'])
    await db
      .update(resourceTable)
      .set({ columnSettings: { types: { gone: 'integer' } } })
      .where(eq(resourceTable.id, resource.id))

    const res = await setSettings(resource.id, { primaryKey: ['id'], types: { gone: 'integer' } })

    expect(res.status).toBe(200)
    expect(await storedSettings(resource.id)).toEqual({
      primaryKey: ['id'],
      types: { gone: 'integer' },
    })
  })

  it('takes a float column as a key once it is settled as decimal, and not the other way', async () => {
    const resource = await withColumns('types-key-pkg', ['ratio', 'n'], {
      distinctCount: 2,
      types: { ratio: 'float', n: 'integer' },
    })

    expect(
      (await setSettings(resource.id, { primaryKey: ['ratio'], types: { ratio: 'decimal' } }))
        .status
    ).toBe(200)
    expect(
      (await setSettings(resource.id, { primaryKey: ['n'], types: { n: 'float' } })).status
    ).toBe(400)
  })

  it('gives a role to a column settled as text, and takes it from one settled as a number', async () => {
    const resource = await withColumns('types-roles-pkg', ['code', '区分'], {
      types: { code: 'integer' },
    })

    // In one apply: the role rests on the type it is settled with
    expect(
      (
        await setSettings(resource.id, {
          primaryKey: null,
          roles: { code: 'identifier', 区分: 'name' },
          types: { code: 'string' },
        })
      ).status
    ).toBe(200)
    expect((await storedSettings(resource.id)).roles).toEqual({ code: 'identifier', 区分: 'name' })

    // Settled as a number, a text column's role goes
    await setSettings(resource.id, {
      primaryKey: null,
      roles: { code: 'identifier', 区分: 'name' },
      types: { code: 'string', 区分: 'integer' },
    })
    expect((await storedSettings(resource.id)).roles).toEqual({ code: 'identifier' })
  })

  it('lets a standing float key stand while another column is settled', async () => {
    // A key is asked again only when it, or the type of one of its columns, changes (spec §6.4)
    const resource = await withColumns('types-standing-pkg', ['ratio', 'n'], {
      distinctCount: 2,
      types: { ratio: 'float' },
    })
    await db
      .update(resourceTable)
      .set({ columnSettings: { primaryKey: ['ratio'] } })
      .where(eq(resourceTable.id, resource.id))

    expect(
      (await setSettings(resource.id, { primaryKey: ['ratio'], types: { n: 'string' } })).status
    ).toBe(200)
  })

  it('refuses to lift a decimal type from a key column inference reads as float', async () => {
    // The next version reads the column as inference does: a float key
    const resource = await withColumns('types-lift-pkg', ['ratio'], { distinctCount: 2 })
    await db
      .update(resourceVersion)
      .set({
        schema: {
          rowCount: 2,
          columns: [
            {
              name: 'ratio',
              type: 'decimal',
              inferredType: 'float',
              settled: true,
              nullable: false,
              nullCount: 0,
              distinctCount: 2,
            },
          ],
        },
      })
      .where(eq(resourceVersion.resourceId, resource.id))
    await db
      .update(resourceTable)
      .set({ columnSettings: { primaryKey: ['ratio'], types: { ratio: 'decimal' } } })
      .where(eq(resourceTable.id, resource.id))

    expect((await setSettings(resource.id, { primaryKey: ['ratio'], types: null })).status).toBe(
      400
    )
    expect(
      (await setSettings(resource.id, { primaryKey: ['ratio'], types: { ratio: 'decimal' } }))
        .status
    ).toBe(200)
  })

  it('clears the overrides a PUT leaves out, keeping the key', async () => {
    const resource = await withColumns('roles-clear-pkg', ['id', '区分'])
    await setSettings(resource.id, { primaryKey: ['id'], roles: { 区分: 'name' } })

    expect((await setKey(resource.id, ['id'])).status).toBe(200)
    expect(await storedSettings(resource.id)).toEqual({ primaryKey: ['id'] })
    const view = await (
      await app.request(`/api/v1/resources/${resource.id}/column-settings`)
    ).json()
    expect(view.roles).toBeNull()
  })

  it('refuses a role for a column the version lacks or reads as other than text', async () => {
    const resource = await withColumns('roles-refuse-pkg', ['id', '面積'], {
      types: { 面積: 'float' },
    })

    const missing = await setSettings(resource.id, { primaryKey: null, roles: { 無い: 'name' } })
    expect(missing.status).toBe(400)
    const typed = await setSettings(resource.id, { primaryKey: null, roles: { 面積: 'category' } })
    expect(typed.status).toBe(400)
    expect(await storedSettings(resource.id)).toEqual({})
  })

  it('queues roles again on a resend while the profile has not read them', async () => {
    // A role makes no version, so a failed enqueue leaves the setting saved and
    // nothing in it to change: the profile is what says the rebuild is owed
    const resource = await withColumns('roles-requeue-pkg', ['id', '区分'])
    await db.insert(resourcePipeline).values({
      resourceId: resource.id,
      status: 'complete',
      metadata: {
        schema: {
          rowCount: 2,
          columns: [
            { name: 'id', type: 'string', nullable: false, nullCount: 0 },
            { name: '区分', type: 'string', nullable: false, nullCount: 0 },
          ],
        },
      },
      profile: {
        columns: [
          { role: 'identifier', roleBasis: { rule: 'distinct-code' } },
          { role: 'category', roleBasis: { rule: 'other' } },
        ],
      },
    })
    await db
      .update(resourceTable)
      .set({ columnSettings: { roles: { 区分: 'name' } } })
      .where(eq(resourceTable.id, resource.id))
    vi.mocked(mockQueue.enqueue).mockClear()

    const view = await (
      await app.request(`/api/v1/resources/${resource.id}/column-settings`)
    ).json()
    expect(view).toMatchObject({ roles: { 区分: 'name' }, rolesCarried: false })
    const res = await setSettings(resource.id, { primaryKey: null, roles: { 区分: 'name' } })
    expect(await res.json()).toMatchObject({ queued: true })
  })

  it('queues roles again on a resend where no profile has read anything yet', async () => {
    // A table interpreted before profiles: the rebuild is what makes one
    const resource = await withColumns('roles-no-profile-pkg', ['id', '区分'])
    await db
      .update(resourceTable)
      .set({ columnSettings: { roles: { 区分: 'name' } } })
      .where(eq(resourceTable.id, resource.id))

    const view = await (
      await app.request(`/api/v1/resources/${resource.id}/column-settings`)
    ).json()
    expect(view.rolesCarried).toBe(false)
    const res = await setSettings(resource.id, { primaryKey: null, roles: { 区分: 'name' } })
    expect(await res.json()).toMatchObject({ queued: true })
  })

  it('reads an override whose column the profile has not as owed, so an apply can drop it', async () => {
    const resource = await withColumns('roles-gone-owed-pkg', ['id', '区分'])
    await db.insert(resourcePipeline).values({
      resourceId: resource.id,
      status: 'complete',
      metadata: {
        schema: {
          rowCount: 2,
          columns: [
            { name: 'id', type: 'string', nullable: false, nullCount: 0 },
            { name: '区分', type: 'string', nullable: false, nullCount: 0 },
          ],
        },
      },
      profile: {
        columns: [
          { role: 'identifier', roleBasis: { rule: 'distinct-code' } },
          { role: 'category', roleBasis: { rule: 'other' } },
        ],
      },
    })
    await db
      .update(resourceTable)
      .set({ columnSettings: { roles: { 消えた列: 'name' } } })
      .where(eq(resourceTable.id, resource.id))

    const view = await (
      await app.request(`/api/v1/resources/${resource.id}/column-settings`)
    ).json()
    expect(view.rolesCarried).toBe(false)
  })

  it('drops an outgrown override even when the setting is sent back as it stood', async () => {
    // Left in place, a column of its name coming back as text would take it again
    const resource = await withColumns('roles-stale-same-pkg', ['id', '面積', '区分'], {
      types: { 面積: 'float' },
    })
    const roles = { 面積: 'name', 区分: 'category' } as const
    await db
      .update(resourceTable)
      .set({ columnSettings: { roles } })
      .where(eq(resourceTable.id, resource.id))

    expect((await setSettings(resource.id, { primaryKey: null, roles })).status).toBe(200)
    expect(await storedSettings(resource.id)).toEqual({ roles: { 区分: 'category' } })
  })

  it('drops an override the content has outgrown, rather than refusing every later apply', async () => {
    // The column was text when the override was set; the content now types it,
    // and the screen has no row to take the override off
    const resource = await withColumns('roles-stale-pkg', ['id', '面積', '区分'], {
      types: { 面積: 'float' },
    })
    await db
      .update(resourceTable)
      .set({ columnSettings: { roles: { 面積: 'name', 区分: 'category' } } })
      .where(eq(resourceTable.id, resource.id))

    const res = await setSettings(resource.id, {
      primaryKey: null,
      roles: { 面積: 'name', 区分: 'name' },
    })

    expect(res.status).toBe(200)
    expect(await storedSettings(resource.id)).toEqual({ roles: { 区分: 'name' } })
  })

  it('answers before the key is applied, without reading content for a missing column', async () => {
    // The half the picker gets wrong most easily, and the one that needs no
    // scan: a column the live version does not have. Answered here rather than
    // becoming a `lake_ingest_reason` hours later on a version created
    // regardless (spec §6.4) — and the unusable lake config proves no session
    // was opened to find it out.
    const resource = await withColumns('key-check-missing-pkg', ['id'])

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['nope'] }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ primaryKey: ['nope'], fault: 'key-missing' })
  })

  it('answers that taking the key off always applies', async () => {
    const resource = await withColumns('key-check-none-pkg', ['id'])

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: null }),
    })

    expect(await res.json()).toMatchObject({ primaryKey: null, fault: null })
  })

  it('says a single-column key is fine from what the version already recorded', async () => {
    // The interpretation counted nulls and whether the values identify a row,
    // and froze both (ADR-046) — the same numbers the picker offers candidates
    // from. No scan, and the unusable lake config proves none was opened.
    const resource = await withColumns('key-check-unique-pkg', ['id'], { distinctCount: 2 })

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['id'] }),
    })

    expect(await res.json()).toMatchObject({ checked: true, fault: null })
  })

  it('says which of the two a recorded non-unique column fails on', async () => {
    const resource = await withColumns('key-check-dupes-pkg', ['id'], {
      distinctCount: 1,
      nullCount: 0,
    })

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['id'] }),
    })

    expect(await res.json()).toMatchObject({ checked: true, fault: 'key-not-unique' })
  })

  it('answers that a floating-point column cannot identify a row, without reading content', async () => {
    // Settled from the type rather than from the values, so no number the
    // interpretation recorded can overturn it — and the unusable lake config
    // proves no session was opened to find it out.
    const resource = await withColumns('key-check-float-pkg', ['id', 'ratio'], {
      distinctCount: 2,
      types: { ratio: 'float' },
    })

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['id', 'ratio'] }),
    })

    expect(await res.json()).toMatchObject({ checked: true, fault: 'key-float' })
  })

  it('judges a key column by the type it is settled on, as the apply does', async () => {
    const resource = await withColumns('key-check-settled-pkg', ['id', 'ratio'], {
      distinctCount: 2,
      types: { ratio: 'float' },
    })
    const check = async (types: object | null) =>
      (
        await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ primaryKey: ['ratio'], types }),
        })
      ).json()

    expect(await check({ ratio: 'decimal' })).not.toMatchObject({ fault: 'key-float' })
    expect(await check(null)).toMatchObject({ fault: 'key-float' })
  })

  it('cannot tell from the live values a key whose column will read as another type', async () => {
    // `001` and `1` are two strings and one integer: the counts live recorded answer nothing
    const resource = await withColumns('key-check-retyped-pkg', ['code'], { distinctCount: 2 })
    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['code'], types: { code: 'integer' } }),
    })

    expect(await res.json()).toMatchObject({ checked: false, reason: 'retyped' })
  })

  it('cannot tell either a key whose date column will read in another format', async () => {
    // `13/02/2026` is a date day first and none month first
    const resource = await withColumns('key-check-reformat-pkg', ['day'], { distinctCount: 2 })
    await db
      .update(resourceVersion)
      .set({
        schema: {
          rowCount: 2,
          columns: [
            {
              name: 'day',
              type: 'date',
              inferredType: 'string',
              settled: true,
              dateFormat: '%d/%m/%Y',
              nullable: false,
              nullCount: 0,
              distinctCount: 2,
            },
          ],
        },
      })
      .where(eq(resourceVersion.resourceId, resource.id))
    await db
      .update(resourceVersion)
      .set({ settledTypes: { day: 'date:%d/%m/%Y' } })
      .where(eq(resourceVersion.resourceId, resource.id))
    const check = async (type: string) =>
      (
        await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ primaryKey: ['day'], types: { day: type } }),
        })
      ).json()

    expect(await check('date:%m/%d/%Y')).toMatchObject({ checked: false, reason: 'retyped' })
    // Left to the values, the format may come out another way too
    expect(await check('date')).toMatchObject({ checked: false, reason: 'retyped' })
    expect(await check('date:%d/%m/%Y')).not.toMatchObject({ reason: 'retyped' })
  })

  it('offers the columns the apply will validate against, and where the key stands', async () => {
    // From the live version's frozen interpretation, not the resource's cached
    // one: offered from the cache, a picker would list columns the apply then
    // refuses with 400, and "which schema is authoritative" would have a second
    // implementation on the browser's side of the network.
    const resource = await withColumns('key-read-pkg', ['id', 'name'], { distinctCount: 2 })
    await setKey(resource.id, ['id'])

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings`)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      id: resource.id,
      primaryKey: ['id'],
      // No version was read under it yet, so a rebuild is owed — a state the
      // screen names rather than treating as a fault.
      carried: false,
      schema: {
        rowCount: 2,
        columns: [
          { name: 'id', distinctCount: 2 },
          { name: 'name', distinctCount: 2 },
        ],
      },
    })
  })

  it('says the sample cannot be shown when the preview describes other bytes', async () => {
    // The same predicate the check reports as `preview-stale`: a run whose
    // Interpret failed leaves the previous content's preview in place, and a
    // picker showing rows off it would be choosing a key over content the
    // resource does not serve.
    const resource = await withColumns('key-read-stale-pkg', ['id'], { distinctCount: 2 })
    await db.insert(resourcePipeline).values({
      resourceId: resource.id,
      previewKey: 'previews/pkg/res.parquet',
      metadata: { sourceHash: 'sha256:something-else' },
    })

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings`)

    expect(await res.json()).toMatchObject({ preview: 'preview-stale' })
  })

  it('trusts a preview from before the source hash existed', async () => {
    // Nothing to compare a hash against, so the completed run is the proof —
    // the fallback `schemaDescribesLiveContent` carries and a bare
    // `sourceHash !== hash` misses. Without it every interpretation predating
    // ADR-046 reads as stale for good, and the rebuild offered beside the
    // message cannot settle it.
    const resource = await withColumns('key-read-prehash-pkg', ['id'], { distinctCount: 2 })
    const [pipeline] = await db
      .insert(resourcePipeline)
      .values({
        resourceId: resource.id,
        previewKey: 'previews/pkg/res.parquet',
        status: 'complete',
        metadata: {},
      })
      .returning()
    await db
      .insert(resourcePipelineStep)
      .values({ pipelineId: pipeline.id, stepName: 'extract', status: 'complete' })

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings`)

    expect(await res.json()).toMatchObject({ preview: 'ready' })
  })

  it('answers for a resource with nothing interpreted yet', async () => {
    // The picker has nothing to offer, which is not the same as an error: the
    // resource exists and its setting is readable.
    const pkg = await createPackage('key-read-empty-pkg')
    const resource = await createResource(pkg.id)

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings`)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      primaryKey: null,
      carried: true,
      schema: null,
      preview: 'no-preview',
    })
  })

  it('accepts a key on an empty table, because the ingest would', async () => {
    // A header-only CSV interprets to rowCount 0, and `unique` false with it —
    // there is nothing to be distinct. But `keyFault` counts, and 0 distinct
    // keys over 0 rows is no fault. The two have to agree, or the check refuses
    // what the load then accepts.
    const resource = await withColumns('key-check-empty-pkg', ['id'], {
      rowCount: 0,
      distinctCount: 0,
    })

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['id'] }),
    })

    expect(await res.json()).toMatchObject({ checked: true, fault: null })
  })

  it('says it could not check rather than refusing, when there is no preview', async () => {
    // A composite key has to be read out of the content, and a revert clears the
    // preview until the rebuild lands. The apply asks nothing of the content, so
    // answering 400 here would block an operation the server accepts — the
    // screen has to be able to tell "will not work" from "cannot be told".
    const resource = await withColumns('key-check-no-preview-pkg', ['id', 'line'])

    const res = await app.request(`/api/v1/resources/${resource.id}/column-settings/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['id', 'line'] }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ checked: false, reason: 'no-preview' })
  })

  it('returns 401 for unauthenticated users', async () => {
    const resource = await withColumns('key-unauth-pkg', ['id'])

    const res = await unauthApp.request(`/api/v1/resources/${resource.id}/column-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primaryKey: ['id'] }),
    })

    expect(res.status).toBe(401)
  })

  it('does not read the settings out to an unauthenticated caller', async () => {
    // The read goes with the writes, not with the resource: it is the settings
    // screen's, and a public resource's version list already says what each
    // version was read under.
    const resource = await withColumns('key-read-unauth-pkg', ['id'])

    const res = await unauthApp.request(`/api/v1/resources/${resource.id}/column-settings`)

    expect(res.status).toBe(401)
  })
})

describe('PUT /api/v1/resources/:id/summary (ADR-053)', () => {
  async function withAbstract(name: string) {
    const pkg = await createPackage(name)
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({
        summary: 'AI が書いた抄録。',
        summaryMeta: {
          source: 'ai',
          genKey: 'm|1|ja',
          model: 'm',
          version: 1,
          grounded: true,
        },
      })
      .where(eq(resourceTable.id, resource.id))
    return { pkg, resource }
  }

  async function storedSummary(id: string) {
    const [row] = await db
      .select({ summary: resourceTable.summary, meta: resourceTable.summaryMeta })
      .from(resourceTable)
      .where(eq(resourceTable.id, id))
    return row
  }

  function hide(id: string, body: unknown, as = app) {
    return as.request(`/api/v1/resources/${id}/summary`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it('takes the hidden abstract out of the search document before returning', async () => {
    // Through the sync lock like any other edit, not left to the queue
    const { resource } = await withAbstract('summary-hide-doc')
    vi.mocked(mockQueue.enqueue).mockClear()
    vi.mocked(mockSearch.bulkIndexResources).mockClear()

    expect((await hide(resource.id, { hidden: true })).status).toBe(200)

    expect(mockSearch.bulkIndexResources).toHaveBeenCalledWith([
      expect.objectContaining({ id: resource.id, summary: undefined }),
    ])
    await expectDocSettled(resource.id)
  })

  it('keeps hidden as state, so the next run does not undo it', async () => {
    const { resource } = await withAbstract('summary-hide')

    await hide(resource.id, { hidden: true })

    const stored = await storedSummary(resource.id)
    expect(stored.meta.hidden).toBe(true)
    // The text itself is kept: unhiding must not have lost it
    expect(stored.summary).toBe('AI が書いた抄録。')
  })

  it('serves a hidden abstract as absent, and never the private half of its record', async () => {
    const { resource } = await withAbstract('summary-projection')

    const before = await (await app.request(`/api/v1/resources/${resource.id}`)).json()
    expect(before.summary).toBe('AI が書いた抄録。')
    expect(before.summaryMeta.genKey).toBeUndefined()
    expect(before.summaryMeta.model).toBeUndefined()
    expect(before.summaryMeta.grounded).toBeUndefined()
    expect(before.summaryMeta.source).toBe('ai')

    await hide(resource.id, { hidden: true })

    const after = await (await app.request(`/api/v1/resources/${resource.id}`)).json()
    expect(after.summary).toBeNull()
  })

  it('serves the reason a refusal gave, and not the stamp it was recorded under', async () => {
    const { resource } = await withAbstract('summary-refusal-stamp')
    await db
      .update(resourceTable)
      .set({
        summaryMeta: sql`${resourceTable.summaryMeta} || ${JSON.stringify({
          skipReason: 'format-mismatch',
          skipGenKey: 'm|1|ja',
          skipVersion: 2,
        })}::jsonb`,
      })
      .where(eq(resourceTable.id, resource.id))

    const body = await (await app.request(`/api/v1/resources/${resource.id}`)).json()

    expect(body.summaryMeta.skipReason).toBe('format-mismatch')
    expect(body.summaryMeta.skipGenKey).toBeUndefined()
    expect(body.summaryMeta.skipVersion).toBeUndefined()
  })

  it('puts a hidden abstract back on the page when it is unhidden', async () => {
    const { resource } = await withAbstract('summary-unhide')
    await hide(resource.id, { hidden: true })

    await hide(resource.id, { hidden: false })

    const stored = await storedSummary(resource.id)
    expect(stored.meta.hidden).toBeUndefined()
    const served = await (await app.request(`/api/v1/resources/${resource.id}`)).json()
    expect(served.summary).toBe('AI が書いた抄録。')
  })

  it('does not take an override: the route is the hiding half alone', async () => {
    // Withheld until the provenance an override leaves behind is settled. The
    // service still has the branch, because the pipeline's guard needs the
    // state — but nobody can reach it through the API.
    const { resource } = await withAbstract('summary-no-override')

    const res = await hide(resource.id, { summary: '人が書いた説明。' })

    expect(res.status).toBe(400)
    const stored = await storedSummary(resource.id)
    expect(stored.summary).toBe('AI が書いた抄録。')
    expect(stored.meta.source).toBe('ai')
  })

  it('refuses an override smuggled in beside a hide, rather than dropping it', async () => {
    // The schema is strict for this: Zod strips what it does not know, which
    // would answer 200 and ignore the text — telling the caller their words
    // were accepted when nothing of them was kept.
    const { resource } = await withAbstract('summary-override-beside-hide')

    const res = await hide(resource.id, { hidden: true, summary: '人が書いた説明。' })

    expect(res.status).toBe(400)
    const stored = await storedSummary(resource.id)
    expect(stored.summary).toBe('AI が書いた抄録。')
    expect(stored.meta.source).toBe('ai')
    // And the hide did not happen either: the request was refused whole
    expect(stored.meta.hidden).toBeUndefined()
  })

  it('rejects a body that asks for nothing', async () => {
    const { resource } = await withAbstract('summary-empty-body')

    const res = await hide(resource.id, {})

    expect(res.status).toBe(400)
  })

  it('refuses an editor who has no rights to the package', async () => {
    const { resource } = await withAbstract('summary-outsider')

    const res = await hide(resource.id, { hidden: true }, outsiderApp)

    expect(res.status).toBe(403)
  })
})

describe('GET /api/v1/resources/:id/column-roles', () => {
  const COLUMNS = ['区分', '番号']
  const VOCABULARY = {
    concept: 'admin-area',
    pack: 'JP',
    scheme: 'jp-area-code',
    representation: 'code5',
    share: 0.95,
    ambiguous: 0,
    levels: [{ level: 'ADM2', matched: 2, total: 1741 }],
    periods: [{ validFrom: '2014-04-01' }],
    narrowedBy: ['011002'],
    alternatives: [{ pack: 'XA', scheme: 'xa', representation: 'c' }],
  }

  /** A table the pipeline has profiled: 区分 a category, 番号 an identifier. */
  async function profiled(name: string) {
    const pkg = await createPackage(name)
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ hash: 'sha256:live' })
      .where(eq(resourceTable.id, resource.id))
    const values = {
      status: 'complete' as const,
      metadata: {
        // Read from the bytes the resource serves
        sourceHash: 'sha256:live',
        schema: {
          rowCount: 2,
          columns: COLUMNS.map((column) => ({
            name: column,
            type: 'string' as const,
            nullable: false,
            nullCount: 0,
          })),
        },
      },
      profile: {
        columns: [
          { role: 'category' as const, roleBasis: { rule: 'other' as const } },
          {
            role: 'identifier' as const,
            roleBasis: { rule: 'name-hint' as const, hint: '番号' },
            vocabulary: VOCABULARY,
          },
        ],
      },
    }
    await db
      .insert(resourcePipeline)
      .values({ resourceId: resource.id, ...values })
      .onConflictDoUpdate({ target: resourcePipeline.resourceId, set: values })
    return resource
  }

  it('reads each column with the rule behind its role', async () => {
    const resource = await profiled('roles-read-pkg')

    const res = await app.request(`/api/v1/resources/${resource.id}/column-roles`)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      columns: [
        { name: '区分', type: 'string', role: 'category', roleBasis: { rule: 'other' } },
        {
          name: '番号',
          type: 'string',
          role: 'identifier',
          roleBasis: { rule: 'name-hint', hint: '番号' },
          // Whole, candidates and evidence too: the editors weigh them
          vocabulary: VOCABULARY,
        },
      ],
    })
  })

  it('has no columns where the profile is of content the resource no longer serves', async () => {
    // An interpretation that failed on new bytes leaves the previous one in place
    const resource = await profiled('roles-stale-pkg')
    await db
      .update(resourceTable)
      .set({ hash: 'sha256:new' })
      .where(eq(resourceTable.id, resource.id))

    const view = await (await app.request(`/api/v1/resources/${resource.id}/column-roles`)).json()

    expect(view.columns).toBeNull()
  })

  it('has no columns for a table with no profile', async () => {
    const pkg = await createPackage('roles-unprofiled-pkg')
    const resource = await createResource(pkg.id)

    const view = await (await app.request(`/api/v1/resources/${resource.id}/column-roles`)).json()

    expect(view).toEqual({ columns: null })
  })

  it('is for editors only', async () => {
    const resource = await profiled('roles-outsider-pkg')

    expect(
      (await outsiderApp.request(`/api/v1/resources/${resource.id}/column-roles`)).status
    ).toBe(403)
  })
})

describe('GET /api/v1/resources/count', () => {
  it('answers 0 to my_org for someone who may edit in no organization', async () => {
    const pkg = await createPackage('count-outsider-pkg')
    await createResource(pkg.id)

    const res = await outsiderApp.request('/api/v1/resources/count?my_org=true')

    expect(await res.json()).toEqual({ count: 0 })
  })

  it('counts my_org from the database, not the search index', async () => {
    // The index the app is given knows nothing; the dashboard must not lag behind a write
    const pkg = await createPackage('count-mine-pkg')
    await createResource(pkg.id)
    await createResource(pkg.id)

    const res = await app.request('/api/v1/resources/count?my_org=true')

    expect(await res.json()).toEqual({ count: 2 })
  })

  it('counts my_org over only the organizations the editor may write in', async () => {
    const mine = await createPackage('count-editor-pkg')
    await createResource(mine.id)
    const otherOrg = await (
      await app.request('/api/v1/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'count-other-org' }),
      })
    ).json()
    const theirs = await (
      await app.request('/api/v1/packages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'count-other-pkg', ownerOrg: otherOrg.id }),
      })
    ).json()
    await createResource(theirs.id)
    await app.request(`/api/v1/organizations/${testOrgId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'editor' }),
    })

    const res = await outsiderApp.request('/api/v1/resources/count?my_org=true')

    expect(await res.json()).toEqual({ count: 1 })
  })

  it('asks the search index for the public count, leaving out private datasets', async () => {
    const sumResourceCount = vi.fn(async () => 7)
    const anonymous = createTestApp(db, {
      user: null,
      search: { ...mockSearch, sumResourceCount },
    })

    const res = await anonymous.request('/api/v1/resources/count')

    expect(await res.json()).toEqual({ count: 7 })
    expect(sumResourceCount).toHaveBeenCalledWith({ filters: { excludePrivate: true } })
  })
})

describe('GET /api/v1/resources/:id/text', () => {
  const textStorage = (totalSize: number) => ({
    ...mockStorage,
    downloadRange: vi.fn(async () => ({
      stream: Readable.from([Buffer.from('a,b\n1,2\n')]),
      totalSize,
      start: 0,
      end: 7,
      partial: true,
    })),
  })

  it('names the charset the pipeline detected, and says when the text is cut', async () => {
    const pkg = await createPackage('text-sjis-pkg')
    const resource = await createResource(pkg.id)
    await db
      .insert(resourcePipeline)
      .values({ resourceId: resource.id, status: 'complete', metadata: { encoding: 'SJIS' } })
      .onConflictDoUpdate({
        target: resourcePipeline.resourceId,
        set: { metadata: { encoding: 'SJIS' } },
      })
    const storage = textStorage(TEXT_PREVIEW_LIMIT + 1)

    const res = await createTestApp(db, { storage }).request(
      `/api/v1/resources/${resource.id}/text`
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=shift_jis')
    expect(res.headers.get('X-Detected-Encoding')).toBe('SJIS')
    expect(res.headers.get('X-Truncated')).toBe('true')
    expect(storage.downloadRange).toHaveBeenCalledWith(
      expect.any(String),
      0,
      TEXT_PREVIEW_LIMIT - 1
    )
  })

  it('falls back to UTF-8 where no encoding was detected', async () => {
    const pkg = await createPackage('text-unknown-pkg')
    const resource = await createResource(pkg.id)

    // Exactly at the limit: the whole file fits, so nothing is cut
    const res = await createTestApp(db, { storage: textStorage(TEXT_PREVIEW_LIMIT) }).request(
      `/api/v1/resources/${resource.id}/text`
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('X-Detected-Encoding')).toBe('UNKNOWN')
    expect(res.headers.get('X-Truncated')).toBe('false')
    expect(await res.text()).toBe('a,b\n1,2\n')
  })

  it('answers 404 for a resource with no stored content', async () => {
    const pkg = await createPackage('text-nokey-pkg')
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ storageKey: null })
      .where(eq(resourceTable.id, resource.id))

    const res = await createTestApp(db, { storage: textStorage(8) }).request(
      `/api/v1/resources/${resource.id}/text`
    )

    expect(res.status).toBe(404)
    expect((await res.json()).title).toBe('NOT_FOUND')
  })
})

describe('GET /api/v1/resources/:id/download — uploaded content', () => {
  const contentStorage = {
    ...mockStorage,
    download: async () => Readable.from([Buffer.from('a,b\n1,2\n')]),
  }
  const contentApp = createTestApp(db, { storage: contentStorage })

  it('serves the file as an attachment under its uploaded name, with its size', async () => {
    const pkg = await createPackage('download-upload-pkg')
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ url: 'report.csv', urlType: 'upload', size: 8 })
      .where(eq(resourceTable.id, resource.id))

    const res = await contentApp.request(`/api/v1/resources/${resource.id}/download`)

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe(
      `attachment; filename="report.csv"; filename*=UTF-8''report.csv`
    )
    expect(res.headers.get('Content-Type')).toBe('text/csv')
    expect(res.headers.get('Content-Length')).toBe('8')
    expect(await res.text()).toBe('a,b\n1,2\n')
  })

  it('names a file with no name by the resource, and types it by its recorded mimetype', async () => {
    const pkg = await createPackage('download-noname-pkg')
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ url: null, urlType: 'upload', mimetype: 'application/x-custom', size: null })
      .where(eq(resourceTable.id, resource.id))

    const res = await contentApp.request(`/api/v1/resources/${resource.id}/download`)

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toContain(`filename="${resource.id}"`)
    expect(res.headers.get('Content-Type')).toBe('application/x-custom')
    expect(res.headers.get('Content-Length')).toBeNull()
  })

  it('refuses to redirect to a link that is not http(s)', async () => {
    const pkg = await createPackage('download-scheme-pkg')
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ url: 'javascript:alert(1)', urlType: null })
      .where(eq(resourceTable.id, resource.id))

    const res = await contentApp.request(`/api/v1/resources/${resource.id}/download`)

    expect(res.status).toBe(400)
    expect(res.headers.get('Location')).toBeNull()
    expect((await res.json()).title).toBe('VALIDATION_ERROR')
  })

  it('reports a storage outage as a failure, not as a missing file', async () => {
    const pkg = await createPackage('download-outage-pkg')
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ url: 'report.csv', urlType: 'upload' })
      .where(eq(resourceTable.id, resource.id))
    const down = createTestApp(db, {
      storage: {
        ...mockStorage,
        download: async () => {
          throw new Error('connect ECONNREFUSED')
        },
      },
    })

    const res = await down.request(`/api/v1/resources/${resource.id}/download`)

    expect(res.status).toBe(500)
  })
})

describe('GET /api/v1/resources/:id/preview — what is served', () => {
  it('serves the preview the pipeline wrote, typed by its key', async () => {
    const download = vi.fn(async () => Readable.from([Buffer.from('PAR1')]))
    const previewApp = createTestApp(db, { storage: { ...mockStorage, download } })
    const pkg = await createPackage('preview-parquet-pkg')
    const resource = await createResource(pkg.id, { format: 'CSV' })
    await db
      .insert(resourcePipeline)
      .values({ resourceId: resource.id, status: 'complete', previewKey: 'previews/p/r.parquet' })
      .onConflictDoUpdate({
        target: resourcePipeline.resourceId,
        set: { previewKey: 'previews/p/r.parquet' },
      })

    const res = await previewApp.request(`/api/v1/resources/${resource.id}/preview`)

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe(detectContentType('previews/p/r.parquet'))
    expect(download).toHaveBeenCalledWith('previews/p/r.parquet')
  })

  it('answers 404 for an image whose content was never stored', async () => {
    const pkg = await createPackage('preview-nokey-pkg')
    const resource = await createResource(pkg.id, { format: 'PNG' })
    await db
      .update(resourceTable)
      .set({ storageKey: null })
      .where(eq(resourceTable.id, resource.id))

    const res = await appWithStorage.request(`/api/v1/resources/${resource.id}/preview`)

    expect(res.status).toBe(404)
  })

  describe('when the object is gone or cannot be ranged', () => {
    let previewUrl: string

    beforeEach(async () => {
      const pkg = await createPackage('preview-gone-pkg')
      const resource = await createResource(pkg.id, { format: 'PNG' })
      previewUrl = `/api/v1/resources/${resource.id}/preview`
    })

    const goneStorage = { ...mockStorage, head: async () => null }

    it('answers 404 to HEAD and to a range of an object that is not there', async () => {
      const gone = createTestApp(db, { storage: goneStorage })

      expect((await gone.request(previewUrl, { method: 'HEAD' })).status).toBe(404)
      for (const range of ['bytes=-8', 'bytes=0-9']) {
        expect((await gone.request(previewUrl, { headers: { Range: range } })).status).toBe(404)
      }
    })

    it('answers 416 to an empty suffix, naming the size', async () => {
      const sized = createTestApp(db, {
        storage: { ...mockStorage, head: async () => ({ size: 10 }) },
      })

      const res = await sized.request(previewUrl, { headers: { Range: 'bytes=-0' } })

      expect(res.status).toBe(416)
      expect(res.headers.get('Content-Range')).toBe('bytes */10')
    })

    it('answers 416 to a range the backend refused by status, without a size it cannot know', async () => {
      const refusing = createTestApp(db, {
        storage: {
          ...goneStorage,
          downloadRange: async () => {
            throw Object.assign(new Error('Range Not Satisfiable'), {
              $metadata: { httpStatusCode: 416 },
            })
          },
        },
      })

      const res = await refusing.request(previewUrl, { headers: { Range: 'bytes=50-' } })

      expect(res.status).toBe(416)
      expect(res.headers.get('Content-Range')).toBeNull()
    })
  })
})

describe('GET /api/v1/resources/:id/versions/:v/download', () => {
  const download = vi.fn(async () => Readable.from([Buffer.from('v1-bytes')]))
  const versionApp = createTestApp(db, { storage: { ...mockStorage, download } })

  async function withVersion(name: string, url: string | null) {
    const pkg = await createPackage(name)
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ url, urlType: 'upload' })
      .where(eq(resourceTable.id, resource.id))
    await db.insert(resourceVersion).values({
      resourceId: resource.id,
      version: 1,
      storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
      size: 8,
      hash: 'sha256:v1',
      origin: 'upload',
    })
    return { pkg, resource }
  }

  it("serves the version's own bytes under a name that says which version", async () => {
    const { pkg, resource } = await withVersion('version-download-pkg', 'report.csv')

    const res = await versionApp.request(`/api/v1/resources/${resource.id}/versions/1/download`)

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toContain('filename="report.v1.csv"')
    expect(res.headers.get('Content-Type')).toBe('text/csv')
    expect(res.headers.get('Content-Length')).toBe('8')
    expect(download).toHaveBeenCalledWith(getStorageKey(pkg.id, resource.id, 'v1'))
    expect(await res.text()).toBe('v1-bytes')
  })

  it('names a version of a file with no name by the resource', async () => {
    const { resource } = await withVersion('version-download-noname-pkg', null)

    const res = await versionApp.request(`/api/v1/resources/${resource.id}/versions/1/download`)

    expect(res.headers.get('Content-Disposition')).toContain(`filename="${resource.id}.v1"`)
  })

  it('answers 404 when the version object has gone from storage', async () => {
    const { resource } = await withVersion('version-download-gone-pkg', 'report.csv')

    const res = await app.request(`/api/v1/resources/${resource.id}/versions/1/download`)

    expect(res.status).toBe(404)
  })

  it('refuses a version number that is not one', async () => {
    const { resource } = await withVersion('version-download-junk-pkg', 'report.csv')

    const res = await versionApp.request(`/api/v1/resources/${resource.id}/versions/abc/download`)

    expect(res.status).toBe(400)
    expect((await res.json()).detail).toBe('Invalid version number')
  })
})

describe('GET /api/v1/resources/:id/versions/:v/diff — from', () => {
  it('refuses a from that is not a version number', async () => {
    const pkg = await createPackage('diff-from-junk-pkg')
    const resource = await createResource(pkg.id)

    const res = await app.request(`/api/v1/resources/${resource.id}/versions/2/diff?from=x`)

    expect(res.status).toBe(400)
    expect((await res.json()).detail).toBe('Invalid version number')
  })
})

describe('POST /api/v1/resources/:id/versions/:v/purge', () => {
  const purge = (id: string, via: typeof app) =>
    via.request(`/api/v1/resources/${id}/versions/1/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'personal data' }),
    })

  it('claims the version for a sysadmin and answers before the content is destroyed', async () => {
    const pkg = await createPackage('purge-ok-pkg')
    const resource = await createResource(pkg.id)
    await db.insert(resourceVersion).values(
      [1, 2].map((version) => ({
        resourceId: resource.id,
        version,
        storageKey: getStorageKey(pkg.id, resource.id, `v${version}`),
        hash: `sha256:v${version}`,
        origin: 'upload' as const,
      }))
    )

    const res = await purge(resource.id, app)

    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ version: 1, state: 'purging' })
  })

  it('is refused to anyone but a sysadmin', async () => {
    const pkg = await createPackage('purge-auth-pkg')
    const resource = await createResource(pkg.id)

    expect((await purge(resource.id, unauthApp)).status).toBe(401)
    const outsider = await purge(resource.id, outsiderApp)
    expect(outsider.status).toBe(403)
    expect(await outsider.json()).toMatchObject({
      title: 'FORBIDDEN',
      type: problemTypeUri('sysadmin-required'),
    })
  })
})

describe('POST /api/v1/resources/:id/upload-complete — object missing', () => {
  it('refuses to promote an upload whose object never reached storage', async () => {
    const missingApp = createTestApp(db, { storage: { ...mockStorage, head: async () => null } })
    const pkg = await createPackage('upload-complete-missing-pkg')
    const resource = await createResource(pkg.id)
    await db
      .update(resourceTable)
      .set({ pendingStorageKey: `resources/${pkg.id}/${resource.id}.pending` })
      .where(eq(resourceTable.id, resource.id))

    const res = await missingApp.request(`/api/v1/resources/${resource.id}/upload-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(400)
    expect((await res.json()).detail).toBe('Uploaded object not found in storage')
    const [row] = await db
      .select({ pending: resourceTable.pendingStorageKey })
      .from(resourceTable)
      .where(eq(resourceTable.id, resource.id))
    expect(row.pending).not.toBeNull()
  })
})

describe('POST /api/v1/resources/:id/cancel-pipeline', () => {
  const cancel = (id: string, via = app) =>
    via.request(`/api/v1/resources/${id}/cancel-pipeline`, { method: 'POST' })

  it('stops the run holding the resource', async () => {
    const pkg = await createPackage('cancel-running-pkg')
    const resource = await createResource(pkg.id)
    const running = {
      status: 'processing' as const,
      claimOwner: randomUUID(),
      claimKind: 'run' as const,
      claimOwnerAt: new Date(),
    }
    await db
      .insert(resourcePipeline)
      .values({ resourceId: resource.id, ...running })
      .onConflictDoUpdate({ target: resourcePipeline.resourceId, set: running })

    const res = await cancel(resource.id)

    expect(await res.json()).toEqual({ id: resource.id, cancelled: true })
    const [row] = await db
      .select({ status: resourcePipeline.status, owner: resourcePipeline.claimOwner })
      .from(resourcePipeline)
      .where(eq(resourcePipeline.resourceId, resource.id))
    expect(row).toEqual({ status: 'cancelled', owner: null })
  })

  it('says nothing was stopped where nothing was running', async () => {
    const pkg = await createPackage('cancel-idle-pkg')
    const resource = await createResource(pkg.id)

    const res = await cancel(resource.id)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: resource.id, cancelled: false })
  })

  it('is refused to the unauthenticated, and to someone who may not edit', async () => {
    const pkg = await createPackage('cancel-auth-pkg')
    const resource = await createResource(pkg.id)

    expect((await cancel(resource.id, unauthApp)).status).toBe(401)
    expect((await cancel(resource.id, outsiderApp)).status).toBe(403)
  })
})

describe('POST /api/v1/resources/:id/revert', () => {
  const revert = (id: string, restoreTo: number | null, via = app) =>
    via.request(`/api/v1/resources/${id}/revert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restoreTo, ifLiveRevision: randomUUID() }),
    })

  it('refuses to restore a purged version', async () => {
    const pkg = await createPackage('revert-purged-pkg')
    const resource = await createResource(pkg.id)
    await db.insert(resourceVersion).values({
      resourceId: resource.id,
      version: 1,
      storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
      hash: 'sha256:v1',
      origin: 'upload',
      state: 'purged',
    })

    const res = await revert(resource.id, 1)

    expect(res.status).toBe(409)
    expect((await res.json()).title).toBe('CONFLICT')
  })

  it('answers 404 for a version the resource never had', async () => {
    const pkg = await createPackage('revert-missing-pkg')
    const resource = await createResource(pkg.id)

    expect((await revert(resource.id, 3)).status).toBe(404)
  })

  it('is refused to the unauthenticated, and to someone who may not edit', async () => {
    const pkg = await createPackage('revert-auth-pkg')
    const resource = await createResource(pkg.id)

    expect((await revert(resource.id, null, unauthApp)).status).toBe(401)
    expect((await revert(resource.id, null, outsiderApp)).status).toBe(403)
  })
})

describe('resource editor routes — unauthenticated', () => {
  it('refuses each without a session, and changes nothing', async () => {
    const pkg = await createPackage('unauth-writes-pkg')
    const resource = await createResource(pkg.id)
    const base = `/api/v1/resources/${resource.id}`
    const json = (method: string, body: unknown) => ({
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const answers = await Promise.all([
      unauthApp.request(`${base}/column-settings/check`, json('POST', { primaryKey: ['id'] })),
      unauthApp.request(`${base}/column-roles`),
      unauthApp.request(`${base}/summary`, json('PUT', { hidden: true })),
      unauthApp.request(base, json('PUT', { name: 'renamed' })),
      unauthApp.request(base, { method: 'DELETE' }),
    ])

    for (const res of answers) {
      expect(res.status).toBe(401)
      expect((await res.json()).title).toBe('UNAUTHORIZED')
    }
    const [row] = await db
      .select({ name: resourceTable.name, state: resourceTable.state })
      .from(resourceTable)
      .where(eq(resourceTable.id, resource.id))
    expect(row).toEqual({ name: 'test-resource', state: 'active' })
  })
})

describe('storage reads nobody is left to read', () => {
  /** A storage whose reads go on past any buffer, and the streams it opened. */
  function endlessStorage() {
    const opened: Readable[] = []
    const open = () => {
      const stream = new Readable({
        read() {
          this.push(Buffer.alloc(64 * 1024, 'a'))
        },
      })
      opened.push(stream)
      return stream
    }
    const storage: StorageAdapter = {
      ...mockStorage,
      download: async () => open(),
      downloadRange: async () => ({
        stream: open(),
        totalSize: JSON_PREVIEW_LIMIT,
        start: 0,
        end: JSON_PREVIEW_LIMIT - 1,
        partial: false,
      }),
    }
    return { opened, app: createTestApp(db, { storage }) }
  }

  async function withUpload(name: string, fields?: Partial<typeof resourceTable.$inferInsert>) {
    const pkg = await createPackage(name)
    const resource = await createResource(pkg.id, { format: 'JSON' })
    await db
      .update(resourceTable)
      .set({ url: 'data.json', urlType: 'upload', ...fields })
      .where(eq(resourceTable.id, resource.id))
    await db.insert(resourceVersion).values({
      resourceId: resource.id,
      version: 1,
      storageKey: getStorageKey(pkg.id, resource.id, 'v1'),
      size: 8,
      hash: 'sha256:v1',
      origin: 'upload',
    })
    return `/api/v1/resources/${resource.id}`
  }

  it.each(['text', 'json', 'download', 'versions/1/download'])(
    'closes the read after a HEAD on /%s, which answers as the GET does',
    async (path) => {
      const url = `${await withUpload('head-release-pkg')}/${path}`
      const { opened, app: endlessApp } = endlessStorage()

      const get = await endlessApp.request(url)
      await get.body!.cancel()
      const head = await endlessApp.request(url, { method: 'HEAD' })

      expect(head.status).toBe(200)
      expect([...head.headers]).toEqual([...get.headers])
      expect(opened).toHaveLength(2)
      await vi.waitFor(() => expect(opened.map((s) => s.destroyed)).toEqual([true, true]))
    }
  )

  it('closes the read when a /json client hangs up part way', async () => {
    const url = `${await withUpload('json-hangup-pkg')}/json`
    const { opened, app: endlessApp } = endlessStorage()

    const reader = (await endlessApp.request(url)).body!.getReader()
    await reader.read()
    await reader.cancel()

    await vi.waitFor(() => expect(opened.map((s) => s.destroyed)).toEqual([true]))
  })

  it.each(['download', 'versions/1/download'])(
    'opens no read on /%s for a stored type no header can carry',
    async (path) => {
      const url = `${await withUpload('bad-type-pkg', { mimetype: '表' })}/${path}`
      const { opened, app: endlessApp } = endlessStorage()

      expect((await endlessApp.request(url)).status).toBe(500)
      expect(opened).toHaveLength(0)
    }
  )
})
