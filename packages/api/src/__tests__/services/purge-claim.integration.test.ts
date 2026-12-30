/**
 * Integration tests for the purge paths' execution claim (ADR-044 §1).
 *
 * The hole these close: Interpret writes its preview to storage before the
 * database hears of it, and version create copies the file before inserting
 * the row. A purge crossing either window sweeps the bucket, and the run then
 * writes the content back — with no row left that names it, no entry in
 * `orphaned_object`, and no sweep that looks there. A purge that ends with the
 * content still in the bucket.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { job, organization, resource, resourcePipeline } from '@kukan/db'
import { PostgresJobQueue } from '@kukan/queue'
import { PURGE_ORG_JOB_TYPE } from '@kukan/shared'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { PackageService } from '../../services/package-service'
import { purgePackagesSearchDocs } from '../../services/package-cleanup'
import { OrganizationService } from '../../services/organization-service'
import { CLAIM_STALE_AFTER_MS, claimResources } from '../../services/pipeline/pipeline-claim'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { TEST_WEBHOOK } from '../test-helpers/fixtures'
import { queuedLakeDrops } from '../test-helpers/lake-drops'

const db = getTestDb()
const queue = new PostgresJobQueue({ db })

let orgId: string

/**
 * A storage adapter that records, each time it sweeps a prefix, whether any run
 * could still be writing to the objects it is deleting: either the resources
 * are claimed, or their pipeline rows are gone and nothing can claim them.
 */
function watchingStorage() {
  const duringSweep: { claimed: boolean; pipelineRows: number }[] = []
  const storage = {
    deleteByPrefix: vi.fn(async () => {
      const rows = await db.select().from(resourcePipeline)
      duringSweep.push({
        claimed: rows.some((r) => r.claimOwner !== null),
        pipelineRows: rows.length,
      })
    }),
    delete: vi.fn(),
    // Layer 2, by each resource's prefix (ADR-067): swept like the rest
    list: vi.fn(async () => {
      const rows = await db.select().from(resourcePipeline)
      duringSweep.push({
        claimed: rows.some((r) => r.claimOwner !== null),
        pipelineRows: rows.length,
      })
      return { objects: [] }
    }),
    deleteMany: vi.fn(async (keys: string[]) => keys),
  } as unknown as StorageAdapter
  return { storage, duringSweep }
}

async function addResource(packageId: string): Promise<string> {
  const [res] = await db
    .insert(resource)
    .values({ packageId, name: `r-${randomUUID()}`, urlType: 'upload' })
    .returning()
  await db.insert(resourcePipeline).values({ resourceId: res.id })
  return res.id
}

/** Take the resource, as a run in flight holds it. */
async function hold(resourceId: string) {
  await claimResources(db, [resourceId], randomUUID(), CLAIM_STALE_AFTER_MS, 'run')
}

function createInput(name: string, state?: 'draft') {
  return {
    name,
    ownerOrg: orgId,
    private: false,
    type: 'dataset',
    extras: {},
    tags: [],
    groups: [],
    resources: [],
    ...(state ? { state } : {}),
  }
}

const actor = { id: TEST_USER_ID, authMethod: 'session' as const }

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  const orgResult = await db.execute(sql`
    INSERT INTO organization (name, state) VALUES ('test-org-purge-claim', 'active') RETURNING id
  `)
  orgId = (orgResult.rows[0] as { id: string }).id
})

afterAll(async () => {
  await closeTestDb()
})

describe('PackageService.purge', () => {
  it('defers while a run holds one of the package resources', async () => {
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-held'), actor)
    await hold(await addResource(pkg.id))
    await service.delete(pkg.id, actor)
    const { storage } = watchingStorage()

    await expect(service.purge(pkg.id, { actor, storage, queue })).rejects.toThrow(
      /being processed/
    )
    expect(storage.deleteByPrefix).not.toHaveBeenCalled()

    // Still there for the retry — a half-done purge is the failure mode.
    expect(await service.getByNameOrId(pkg.id, 'deleted')).toBeTruthy()
  })

  it('sweeps only once nothing can take the resources any more', async () => {
    // This purge deletes the rows first, under the claim, and the claims go
    // with them — which is the point: from then on there is no pipeline row to
    // claim, so the sweep has nothing left to race.
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-free'), actor)
    await addResource(pkg.id)
    await service.delete(pkg.id, actor)
    const { storage, duringSweep } = watchingStorage()

    const purged = await service.purge(pkg.id, { actor, storage, queue })

    expect(purged.id).toBe(pkg.id)
    expect(duringSweep).not.toHaveLength(0)
    expect(duringSweep.every((s) => s.pipelineRows === 0)).toBe(true)
  })

  it("leaves every resource's layer 2 to the worker, queued with the rows", async () => {
    // Every one, not only those a catalog holds: a first load that failed
    // leaves files and no catalog (ADR-067)
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-lake'), actor)
    const a = await addResource(pkg.id)
    const b = await addResource(pkg.id)
    await service.delete(pkg.id, actor)

    await service.purge(pkg.id, { actor, storage: watchingStorage().storage, queue })

    const [drop] = (await queuedLakeDrops()) as { resourceIds: string[] }[]
    expect([...drop.resourceIds].sort()).toEqual([a, b].sort())
  })

  it('queues nothing when the purge is refused', async () => {
    const service = new PackageService(db, TEST_WEBHOOK)
    const held = await service.create(createInput('pkg-lake-held'), actor)
    const resourceId = await addResource(held.id)
    await hold(resourceId)
    await service.delete(held.id, actor)

    await expect(
      service.purge(held.id, { actor, storage: watchingStorage().storage, queue })
    ).rejects.toThrow(/being processed/)

    expect(await queuedLakeDrops()).toEqual([])
  })

  it('removes the search documents while the rows still say what they were', async () => {
    // Afterwards nothing would record that the index still holds the package
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-search-first'), actor)
    await addResource(pkg.id)
    await service.delete(pkg.id, actor)
    let rowsAtRemoval = -1
    const search = {
      deletePackage: vi.fn(async () => {
        rowsAtRemoval = (
          await db.execute(sql`SELECT 1 FROM package WHERE id = ${pkg.id} AND state = 'deleted'`)
        ).rows.length
      }),
    } as unknown as SearchAdapter

    await service.purge(pkg.id, { actor, search, storage: watchingStorage().storage, queue })

    expect(search.deletePackage).toHaveBeenCalledWith(pkg.id)
    expect(rowsAtRemoval).toBe(1)
  })

  it('leaves the package in the trash when the index refuses the removal', async () => {
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-search-down'), actor)
    const resourceId = await addResource(pkg.id)
    await service.delete(pkg.id, actor)
    const { storage } = watchingStorage()
    const search = {
      deletePackage: vi.fn(async () => {
        throw new Error('search unavailable')
      }),
    } as unknown as SearchAdapter

    await expect(service.purge(pkg.id, { actor, search, storage, queue })).rejects.toThrow(
      'search unavailable'
    )

    // As it was, so purging it again finishes the job
    expect(await service.getByNameOrId(pkg.id, 'deleted')).toBeTruthy()
    expect(
      (await db.execute(sql`SELECT 1 FROM resource WHERE id = ${resourceId}`)).rows
    ).toHaveLength(1)
    expect(storage.deleteByPrefix).not.toHaveBeenCalled()
    expect(await queuedLakeDrops()).toEqual([])
    // The claims went back with the refusal
    const pipelines = await db.select().from(resourcePipeline)
    expect(pipelines.every((p) => p.claimOwner === null)).toBe(true)

    vi.mocked(search.deletePackage).mockResolvedValue(undefined)
    await expect(service.purge(pkg.id, { actor, search, storage, queue })).resolves.toMatchObject({
      id: pkg.id,
    })
  })

  it('does not remove the documents of a package restored before the purge got to them', async () => {
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-restored'), actor)
    await service.delete(pkg.id, actor)
    await db.execute(sql`UPDATE package SET state = 'active' WHERE id = ${pkg.id}`)
    const search = { deletePackage: vi.fn() } as unknown as SearchAdapter

    await expect(
      purgePackagesSearchDocs(db, [pkg.id], search, { whileState: 'deleted' })
    ).rejects.toThrow(/no longer deleted/)
    expect(search.deletePackage).not.toHaveBeenCalled()
  })
})

describe('PackageService.purgeDraft', () => {
  it('defers while a run holds one of the draft resources', async () => {
    const service = new PackageService(db, TEST_WEBHOOK)
    const draft = await service.createDraft({ ownerOrg: orgId }, actor)
    await hold(await addResource(draft.id))
    const { storage } = watchingStorage()

    await expect(service.purgeDraft(draft.id, { actor, storage, queue })).rejects.toThrow(
      /being processed/
    )

    expect(storage.deleteByPrefix).not.toHaveBeenCalled()
    // Left claimed for purge, which is how a re-run finishes it (ADR-039).
    expect((await service.getByNameOrId(draft.id, 'purging')).state).toBe('purging')
  })

  it('holds the resources across the storage sweep, not just the row delete', async () => {
    // This purge deletes the objects *before* the rows, so a claim that ended
    // at the row delete would leave the whole sweep unguarded.
    const service = new PackageService(db, TEST_WEBHOOK)
    const draft = await service.createDraft({ ownerOrg: orgId }, actor)
    await addResource(draft.id)
    const { storage, duringSweep } = watchingStorage()

    await service.purgeDraft(draft.id, { actor, storage, queue })

    expect(duringSweep).not.toHaveLength(0)
    expect(duringSweep.every((s) => s.claimed)).toBe(true)
  })

  it('leaves the layer 2 to the worker, queued with the rows', async () => {
    const service = new PackageService(db, TEST_WEBHOOK)
    const draft = await service.createDraft({ ownerOrg: orgId }, actor)
    const resourceId = await addResource(draft.id)

    await service.purgeDraft(draft.id, { actor, storage: watchingStorage().storage, queue })

    expect(await queuedLakeDrops()).toEqual([{ resourceIds: [resourceId] }])
  })
})

describe('OrganizationService.purgeDeletedOrg', () => {
  async function deletedOrgWithResource() {
    const pkgService = new PackageService(db, TEST_WEBHOOK)
    const pkg = await pkgService.create(createInput('pkg-org'), actor)
    const resourceId = await addResource(pkg.id)
    await pkgService.delete(pkg.id, actor)
    await db.execute(sql`UPDATE organization SET state = 'deleted' WHERE id = ${orgId}::uuid`)
    return { resourceId }
  }

  it('defers while a run holds one of the org resources', async () => {
    const { resourceId } = await deletedOrgWithResource()
    await hold(resourceId)
    const { storage } = watchingStorage()

    await expect(new OrganizationService(db).purgeDeletedOrg(orgId, { storage })).rejects.toThrow(
      /being processed/
    )

    expect(storage.deleteByPrefix).not.toHaveBeenCalled()
    // Left 'purging', which the job's redelivery already expects.
    const rows = await db.execute(sql`SELECT state FROM organization WHERE id = ${orgId}::uuid`)
    expect((rows.rows[0] as { state: string }).state).toBe('purging')
  })

  it('holds every resource across the erasure', async () => {
    await deletedOrgWithResource()
    const { storage, duringSweep } = watchingStorage()

    const result = await new OrganizationService(db).purgeDeletedOrg(orgId, { storage })

    expect(result.purged).toBe(true)
    expect(duringSweep).not.toHaveLength(0)
    expect(duringSweep.every((s) => s.claimed)).toBe(true)
  })

  it("deletes each resource's layer 2 by its prefix, under the claim", async () => {
    const { resourceId } = await deletedOrgWithResource()
    const { storage } = watchingStorage()
    vi.mocked(storage.list).mockResolvedValueOnce({
      objects: [{ key: `lake/${resourceId}/g/data/f.parquet`, lastModified: new Date() }],
    })

    await new OrganizationService(db).purgeDeletedOrg(orgId, { storage })

    expect(storage.list).toHaveBeenCalledWith(`lake/${resourceId}/`, undefined)
    expect(storage.deleteMany).toHaveBeenCalledWith([`lake/${resourceId}/g/data/f.parquet`])
  })
})

describe('OrganizationService.queueStrandedPurges', () => {
  it('queues the purge again once its job is gone, and not while one stands behind it', async () => {
    // Claimed by the job itself, so the purge route (which takes only a
    // 'deleted' organization) cannot ask again
    await db.update(organization).set({ state: 'purging' })
    const service = new OrganizationService(db)
    const queue = new PostgresJobQueue({ db })
    await queue.enqueue(PURGE_ORG_JOB_TYPE, { organizationId: orgId })

    expect(await service.queueStrandedPurges(queue)).toEqual({ queued: 0, revived: 0 })

    await db.delete(job)
    expect(await service.queueStrandedPurges(queue)).toEqual({ queued: 1, revived: 0 })
    expect(await db.select({ payload: job.payload }).from(job)).toEqual([
      { payload: { organizationId: orgId } },
    ])
  })

  it('puts a job that gave up back, rather than leaving the organization purging', async () => {
    await db.update(organization).set({ state: 'purging' })
    const service = new OrganizationService(db)
    const queue = new PostgresJobQueue({ db })
    await queue.enqueue(PURGE_ORG_JOB_TYPE, { organizationId: orgId })
    await db.update(job).set({ state: 'dead', attempts: 3 })

    expect(await service.queueStrandedPurges(queue)).toEqual({ queued: 0, revived: 1 })
    expect(await db.select({ state: job.state, attempts: job.attempts }).from(job)).toEqual([
      { state: 'ready', attempts: 0 },
    ])
    expect(await service.queueStrandedPurges(queue)).toEqual({ queued: 0, revived: 0 })
  })
})

describe('a resource with no pipeline row', () => {
  it('does not stop a purge', async () => {
    // Nothing can run against it either, so there is nothing to exclude.
    const service = new PackageService(db, TEST_WEBHOOK)
    const pkg = await service.create(createInput('pkg-unprocessed'), actor)
    await db.insert(resource).values({ packageId: pkg.id, name: 'r', urlType: 'upload' })
    await service.delete(pkg.id, actor)

    await expect(
      service.purge(pkg.id, { actor, storage: watchingStorage().storage, queue })
    ).resolves.toBeTruthy()
  })
})
