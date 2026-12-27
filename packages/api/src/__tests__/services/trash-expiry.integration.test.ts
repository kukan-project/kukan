import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { auditLog, job, packageTable, resource } from '@kukan/db'
import { PostgresJobQueue } from '@kukan/queue'
import { NotFoundError, PURGE_RESOURCE_JOB_TYPE, type Logger } from '@kukan/shared'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { PackageService } from '../../services/package-service'
import { purgeExpiredTrash } from '../../services/trash-expiry'
import { CLAIM_STALE_AFTER_MS, claimResources } from '../../services/pipeline/pipeline-claim'
import { getTestDb, cleanDatabase, closeTestDb, ensureTestUser } from '../test-helpers/test-db'

const db = getTestDb()
const queue = new PostgresJobQueue({ db })
const log = { warn: vi.fn() } as unknown as Logger
let deps: { queue: PostgresJobQueue; storage: StorageAdapter; search: SearchAdapter }

type State = 'active' | 'deleted' | 'draft' | 'purging'
/** null: in the trash with no time recorded */
const ago = (days: number | null) =>
  days === null ? null : sql`NOW() - make_interval(days => ${days})`

async function addPackage(state: State, days: number | null) {
  const [row] = await db
    .insert(packageTable)
    .values({ name: `p-${randomUUID()}`, title: 'An old survey', state, deletedAt: ago(days) })
    .returning({ id: packageTable.id })
  return row.id
}
async function addResource(packageId: string, state: State, days: number | null) {
  const [row] = await db
    .insert(resource)
    .values({ name: 'A table', packageId, state, deletedAt: ago(days) })
    .returning({ id: resource.id })
  return row.id
}
const packageOf = async (id: string) =>
  (await db.select().from(packageTable).where(eq(packageTable.id, id)))[0]
const resourceOf = async (id: string) =>
  (await db.select().from(resource).where(eq(resource.id, id)))[0]
const run = (days = 30) => purgeExpiredTrash(db, deps, days, log)

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  vi.mocked(log.warn).mockClear()
  deps = {
    queue,
    storage: {
      deleteByPrefix: vi.fn(),
      list: vi.fn(async () => ({ objects: [] })),
      deleteMany: vi.fn(async (keys: string[]) => keys),
    } as unknown as StorageAdapter,
    search: { deletePackage: vi.fn() } as unknown as SearchAdapter,
  }
})

afterAll(async () => {
  await closeTestDb()
})

describe('purgeExpiredTrash', () => {
  it('purges the datasets past their days, with their files, and leaves the others', async () => {
    const expired = await addPackage('deleted', 31)
    await addResource(expired, 'active', null)
    const kept = [
      await addPackage('deleted', 29),
      await addPackage('active', null),
      // Live again, whatever its old time says
      await addPackage('active', 99),
      await addPackage('draft', null),
      // A draft's own purge, its editor's to retry
      await addPackage('purging', null),
    ]

    expect(await run()).toEqual({ packages: 1, resources: 0 })

    expect(await packageOf(expired)).toBeUndefined()
    for (const id of kept) expect(await packageOf(id)).toBeDefined()
    expect(deps.search.deletePackage).toHaveBeenCalledExactlyOnceWith(expired)
    for (const [prefix] of vi.mocked(deps.storage.deleteByPrefix).mock.calls) {
      expect(prefix).toContain(expired)
    }
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.entityId, expired))
    expect(entry).toMatchObject({
      entityType: 'package',
      action: 'purge',
      userId: null,
      changes: { authMethod: 'system', purgedName: 'An old survey' },
    })
  })

  it('queues the purge of the resources past their days, and leaves the others', async () => {
    const pkg = await addPackage('active', null)
    const expired = await addResource(pkg, 'deleted', 31)
    const recent = await addResource(pkg, 'deleted', 29)
    const live = await addResource(pkg, 'active', 99)

    expect(await run()).toEqual({ packages: 0, resources: 1 })

    expect((await resourceOf(expired)).state).toBe('purging')
    expect((await resourceOf(recent)).state).toBe('deleted')
    expect((await resourceOf(live)).state).toBe('active')
    expect(await db.select({ type: job.type, payload: job.payload }).from(job)).toEqual([
      { type: PURGE_RESOURCE_JOB_TYPE, payload: { resourceId: expired } },
    ])
    const entries = await db.select().from(auditLog)
    expect(entries).toEqual([
      expect.objectContaining({
        entityId: expired,
        action: 'purge',
        userId: null,
        changes: { packageId: pkg, authMethod: 'system', purgedName: 'A table' },
      }),
    ])
  })

  it('starts the days of what has no time recorded, rather than purging it', async () => {
    const pkg = await addPackage('deleted', null)
    const live = await addPackage('active', null)
    const res = await addResource(live, 'deleted', null)

    expect(await run()).toEqual({ packages: 0, resources: 0 })

    expect((await packageOf(pkg)).deletedAt).not.toBeNull()
    expect((await resourceOf(res)).deletedAt).not.toBeNull()
    expect((await packageOf(live)).deletedAt).toBeNull()
  })

  it('purges nothing where the site keeps its trash', async () => {
    const pkg = await addPackage('deleted', 9999)
    expect(await run(0)).toEqual({ packages: 0, resources: 0 })
    expect((await packageOf(pkg)).state).toBe('deleted')
  })

  it('finishes on the next pass a purge that failed partway, and the others go on', async () => {
    const failing = await addPackage('deleted', 40)
    const other = await addPackage('deleted', 31)
    vi.mocked(deps.storage.deleteByPrefix).mockRejectedValueOnce(new Error('storage down'))

    expect(await run()).toEqual({ packages: 1, resources: 0 })
    expect(log.warn).toHaveBeenCalledOnce()
    // Past restoring, its row kept to find the rest by
    expect((await packageOf(failing)).state).toBe('purging')
    expect(await packageOf(other)).toBeUndefined()
    // Not a draft whose purge failed, which its creator may see and retry
    const service = new PackageService(db)
    await expect(service.getByNameOrId(failing, ['draft', 'purging'])).rejects.toThrow(
      NotFoundError
    )

    expect(await run()).toEqual({ packages: 1, resources: 0 })
    expect(await packageOf(failing)).toBeUndefined()
    // Recorded once, by the pass that took it
    expect(await db.$count(auditLog, eq(auditLog.entityId, failing))).toBe(1)
  })

  it('finishes a purge already begun after the site turns it off', async () => {
    const pkg = await addPackage('deleted', 40)
    vi.mocked(deps.storage.deleteByPrefix).mockRejectedValueOnce(new Error('storage down'))
    await run()
    expect((await packageOf(pkg)).state).toBe('purging')

    expect(await run(0)).toEqual({ packages: 1, resources: 0 })
    expect(await packageOf(pkg)).toBeUndefined()
  })

  it('waits for a resource being processed', async () => {
    const pkg = await addPackage('deleted', 31)
    const res = await addResource(pkg, 'active', null)
    await claimResources(db, [res], randomUUID(), CLAIM_STALE_AFTER_MS, 'run')

    expect(await run()).toEqual({ packages: 0, resources: 0 })
    expect(await packageOf(pkg)).toBeDefined()
    expect(deps.storage.deleteByPrefix).not.toHaveBeenCalled()
  })
})
