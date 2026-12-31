import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import {
  auditLog,
  job,
  orphanedObject,
  resource,
  resourcePipeline,
  resourceVersion,
} from '@kukan/db'
import { PostgresJobQueue } from '@kukan/queue'
import { PURGE_RESOURCE_JOB_TYPE } from '@kukan/shared'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { PackageService } from '../../services/package-service'
import { ResourceService } from '../../services/resource-service'
import { purgeDeletedResource, queueStrandedResourcePurges } from '../../services/resource-purge'
import { CLAIM_STALE_AFTER_MS, claimResources } from '../../services/pipeline/pipeline-claim'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { TEST_WEBHOOK } from '../test-helpers/fixtures'

const db = getTestDb()
const queue = new PostgresJobQueue({ db })
const actor = { id: TEST_USER_ID, authMethod: 'session' as const }

let packageId: string
let resourceId: string

/** A bucket held in memory, listing and deleting by prefix as S3 does */
function bucket(keys: string[]) {
  const objects = new Set(keys)
  const storage = {
    list: vi.fn(async (prefix: string) => ({
      objects: [...objects].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
    })),
    deleteMany: vi.fn(async (gone: string[]) => {
      for (const key of gone) objects.delete(key)
      return gone
    }),
  } as unknown as StorageAdapter
  return { storage, objects }
}

const fakeSearch = () =>
  ({ deleteResources: vi.fn(), deleteContent: vi.fn() }) as unknown as SearchAdapter

async function addResource() {
  const id = randomUUID()
  await db.insert(resource).values({
    id,
    packageId,
    name: 'r',
    urlType: 'upload',
    storageKey: `resources/${packageId}/${id}.live`,
    pendingStorageKey: `uploads/${packageId}/${id}.pending`,
  })
  await db.insert(resourcePipeline).values({ resourceId: id })
  return id
}

const keysOf = (id: string) => [
  `resources/${packageId}/${id}.live`,
  `resources/${packageId}/${id}.v1`,
  `uploads/${packageId}/${id}.pending`,
  `previews/${packageId}/${id}.run.parquet`,
  `lake/${id}/g1/catalog.sqlite`,
  // Uploaded through a request that spelled the id in capitals
  `resources/${packageId}/${id.toUpperCase()}.v0`,
]
const rowOf = (id: string) => db.select().from(resource).where(eq(resource.id, id))

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  const org = await db.execute(sql`
    INSERT INTO organization (name, state) VALUES ('test-org-resource-purge', 'active') RETURNING id
  `)
  const pkg = await new PackageService(db, TEST_WEBHOOK).create(
    {
      name: 'resource-purge',
      ownerOrg: (org.rows[0] as { id: string }).id,
      private: false,
      type: 'dataset',
      extras: {},
      tags: [],
      groups: [],
      resources: [],
    },
    actor
  )
  packageId = pkg.id
  resourceId = await addResource()
})

afterAll(async () => {
  await closeTestDb()
})

/** Through the trash, as a person does it */
async function trashAndPurge(id: string) {
  const service = new ResourceService(db)
  await service.delete(id, actor)
  // As a request may spell it; the job takes the database's spelling
  await service.purge(id.toUpperCase(), { actor, queue })
}

const auditOf = (id: string) =>
  db.select().from(auditLog).where(eq(auditLog.entityId, id)).orderBy(auditLog.id)

describe('ResourceService trash', () => {
  it('keeps a deleted resource and its content, and records who deleted it', async () => {
    const service = new ResourceService(db)
    await service.delete(resourceId, actor)

    const [row] = await rowOf(resourceId)
    expect(row).toMatchObject({ state: 'deleted', deletedAt: expect.any(Date) })
    expect(row.storageKey).not.toBeNull()
    expect(await db.$count(job)).toBe(0)
    expect(await service.listDeleted(packageId)).toEqual([
      expect.objectContaining({ id: resourceId, name: 'r' }),
    ])
    await expect(service.delete(resourceId, actor)).rejects.toThrow(/not found/i)
  })

  it('restores to the end of the list, marked for its documents and vector', async () => {
    const service = new ResourceService(db)
    const other = await addResource()
    await db.update(resource).set({ position: 5 }).where(eq(resource.id, other))
    await service.delete(resourceId, actor)
    await db
      .update(resource)
      .set({ docSyncDueAt: null, embeddingDueAt: null })
      .where(eq(resource.id, resourceId))

    expect(await service.restore(resourceId, actor)).toMatchObject({ state: 'active', position: 6 })
    const [row] = await rowOf(resourceId)
    expect(row.deletedAt).toBeNull()
    expect(row.docSyncDueAt).not.toBeNull()
    expect(row.embeddingDueAt).not.toBeNull()
    expect(await service.listDeleted(packageId)).toEqual([])

    // Sent again, it moves nothing and logs nothing
    expect(await service.restore(resourceId, actor)).toMatchObject({ position: 6 })
    expect((await auditOf(resourceId)).map((e) => e.action)).toEqual(['delete', 'restore'])
  })

  it.each([
    { sections: ['a', 'b'], restored: null },
    { sections: ['b', 'a'], restored: 'a' },
  ])('restores section a into $sections as $restored', async ({ sections, restored }) => {
    const service = new ResourceService(db)
    await db.update(resource).set({ section: 'a' }).where(eq(resource.id, resourceId))
    for (const [i, section] of sections.entries()) {
      const id = await addResource()
      await db
        .update(resource)
        .set({ section, position: i + 1 })
        .where(eq(resource.id, id))
    }
    await service.delete(resourceId, actor)

    expect((await service.restore(resourceId, actor)).section).toBe(restored)
  })

  it('does not restore or purge what is not in the trash', async () => {
    const service = new ResourceService(db)
    await expect(service.purge(resourceId, { actor, queue })).rejects.toThrow(/not found/i)
    await trashAndPurge(resourceId)
    await expect(service.restore(resourceId, actor)).rejects.toThrow(/not found/i)
    await expect(service.purge(resourceId, { actor, queue })).rejects.toThrow(/not found/i)
  })

  it('queues the purge and records it, with the name on the purge alone', async () => {
    await trashAndPurge(resourceId)

    expect((await rowOf(resourceId))[0].state).toBe('purging')
    expect(await db.select({ type: job.type, payload: job.payload }).from(job)).toEqual([
      { type: PURGE_RESOURCE_JOB_TYPE, payload: { resourceId } },
    ])
    const entries = await auditOf(resourceId)
    expect(entries.map((e) => e.action)).toEqual(['delete', 'purge'])
    for (const entry of entries) {
      expect(entry).toMatchObject({ entityType: 'resource', userId: TEST_USER_ID })
    }
    const about = { packageId, authMethod: 'session' }
    expect(entries.map((e) => e.changes)).toEqual([about, { ...about, purgedName: 'r' }])
  })

  it.each([
    ['https://user:secret@example.com/a.csv?key=secret#secret', 'https://example.com/a.csv'],
    [' https://example.com/a.csv?key=secret', 'https://example.com/a.csv'],
    ['調査 #1?.csv', '調査 #1?.csv'],
  ])('records the address of one with no name, less any key: %s', async (url, kept) => {
    await db.update(resource).set({ name: null, url }).where(eq(resource.id, resourceId))
    await trashAndPurge(resourceId)
    expect((await auditOf(resourceId)).at(-1)!.changes).toMatchObject({ purgedName: kept })
  })
})

describe('purgeDeletedResource', () => {
  it('erases every trace of the resource, and nothing of the one beside it', async () => {
    const other = await addResource()
    await db.insert(resourceVersion).values({
      resourceId,
      version: 1,
      storageKey: `resources/${packageId}/${resourceId}.v1`,
      hash: 'sha256:v1',
      origin: 'upload',
    })
    const { storage, objects } = bucket([...keysOf(resourceId), ...keysOf(other)])
    const search = fakeSearch()
    await trashAndPurge(resourceId)

    expect(await purgeDeletedResource(db, resourceId, { search, storage })).toEqual({
      purged: true,
    })

    expect([...objects].sort()).toEqual(keysOf(other).sort())
    expect(search.deleteResources).toHaveBeenCalledWith([resourceId])
    expect(search.deleteContent).toHaveBeenCalledWith(resourceId)
    expect(await rowOf(resourceId)).toEqual([])
    expect(await db.$count(resourceVersion)).toBe(0)
    expect(await rowOf(other)).toHaveLength(1)
    // An upload URL still valid could write them again
    expect(
      (await db.select({ key: orphanedObject.key }).from(orphanedObject)).map((r) => r.key).sort()
    ).toEqual([
      `resources/${packageId}/${resourceId}.live`,
      `uploads/${packageId}/${resourceId}.pending`,
    ])
    // Run again, it finds nothing to do
    expect(await purgeDeletedResource(db, resourceId, { search, storage })).toEqual({
      purged: false,
    })
  })

  it.each(['active', 'deleted'])('leaves a resource that is %s alone', async (state) => {
    await db.update(resource).set({ state }).where(eq(resource.id, resourceId))
    const { storage, objects } = bucket(keysOf(resourceId))

    expect(await purgeDeletedResource(db, resourceId, { storage })).toEqual({ purged: false })
    expect(objects.size).toBe(6)
    expect(await rowOf(resourceId)).toHaveLength(1)
  })

  it('defers while a run holds the resource', async () => {
    await trashAndPurge(resourceId)
    await claimResources(db, [resourceId], randomUUID(), CLAIM_STALE_AFTER_MS, 'run')
    const { storage, objects } = bucket(keysOf(resourceId))

    await expect(purgeDeletedResource(db, resourceId, { storage })).rejects.toThrow(
      /being processed/
    )
    expect(objects.size).toBe(6)
  })

  it('keeps the row for the retry when the storage fails', async () => {
    await trashAndPurge(resourceId)
    const { storage } = bucket(keysOf(resourceId))
    vi.mocked(storage.list).mockRejectedValueOnce(new Error('storage down'))

    await expect(purgeDeletedResource(db, resourceId, { storage })).rejects.toThrow('storage down')
    expect((await rowOf(resourceId))[0].state).toBe('purging')
    expect(await purgeDeletedResource(db, resourceId, { storage })).toEqual({ purged: true })
  })
})

describe('queueStrandedResourcePurges', () => {
  it('queues a purge whose job is gone, revives one that gave up, and leaves the rest', async () => {
    await trashAndPurge(resourceId)
    // In the trash: not taken without being asked
    await new ResourceService(db).delete(await addResource(), actor)

    expect(await queueStrandedResourcePurges(db, queue)).toEqual({ queued: 0, revived: 0 })

    await db.update(job).set({ state: 'dead', attempts: 3 })
    expect(await queueStrandedResourcePurges(db, queue)).toEqual({ queued: 0, revived: 1 })

    await db.delete(job)
    expect(await queueStrandedResourcePurges(db, queue)).toEqual({ queued: 1, revived: 0 })
    expect(await db.select({ payload: job.payload }).from(job)).toEqual([
      { payload: { resourceId } },
    ])
  })
})
