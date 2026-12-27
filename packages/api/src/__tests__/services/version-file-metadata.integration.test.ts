/**
 * The reading of a file's embedded metadata, kept beside its version (ADR-081):
 * what replaces it, and that it goes and moves with the version's content.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import {
  packageTable,
  resource,
  resourcePipeline,
  resourceVersion,
  resourceVersionFileMetadata,
} from '@kukan/db'
import { getStorageKey, type FileMetadataReading } from '@kukan/shared'
import type { JobQueue } from '@kukan/queue'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { ResourceVersionService } from '../../services/resource-version-service'
import {
  deletePurgedFileMetadata,
  getServedFileMetadata,
  listFileMetadataChecks,
  setVersionFileMetadataIfHeld,
  versionHasFileMetadata,
} from '../../services/version-file-metadata'
import {
  TEST_USER_ID,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  getTestDb,
} from '../test-helpers/test-db'
import { mockTransaction } from '../test-helpers/test-app'
import { TEST_ACTOR } from '../test-helpers/fixtures'

const db = getTestDb()
const service = new ResourceVersionService(db)
const queue = {
  enqueue: vi.fn().mockResolvedValue('job-1'),
  transaction: mockTransaction(),
} as unknown as JobQueue
const storage = {
  copy: vi.fn(),
  delete: vi.fn(),
  deleteMany: vi.fn().mockImplementation((keys: string[]) => Promise.resolve(keys)),
  list: vi.fn().mockResolvedValue({ objects: [] }),
} as unknown as StorageAdapter

let resourceId: string

const by = (author: string): FileMetadataReading => ({
  status: 'read',
  fields: [{ group: 'PDF', name: 'Author', value: author }],
  truncated: false,
})
const record = (version: number, reading: FileMetadataReading) =>
  setVersionFileMetadataIfHeld(db, null, { resourceId, version, reading })

/** Each version's reading, by its number. */
const readings = () =>
  db
    .select({
      version: resourceVersion.version,
      status: resourceVersionFileMetadata.status,
      fields: resourceVersionFileMetadata.fields,
    })
    .from(resourceVersionFileMetadata)
    .innerJoin(resourceVersion, eq(resourceVersion.id, resourceVersionFileMetadata.versionId))
    .orderBy(asc(resourceVersion.version))

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  const [pkg] = await db.insert(packageTable).values({ name: 'file-metadata' }).returning()
  const [res] = await db
    .insert(resource)
    .values({ packageId: pkg.id, urlType: 'upload', hash: 'sha256:v2', size: 2, format: 'PDF' })
    .returning()
  resourceId = res.id
  const key = (version: number) => getStorageKey(pkg.id, resourceId, `v${version}`)
  await db.insert(resourceVersion).values(
    [1, 2].map((version) => ({
      resourceId,
      version,
      storageKey: key(version),
      size: version,
      hash: `sha256:v${version}`,
      origin: 'upload' as const,
      state: 'active' as const,
      format: 'PDF',
    }))
  )
  await db
    .update(resource)
    .set({ storageKey: key(2) })
    .where(eq(resource.id, resourceId))
})

afterAll(closeTestDb)

describe('setVersionFileMetadataIfHeld', () => {
  it('replaces a reading with a later one, but not with a failure', async () => {
    expect(await versionHasFileMetadata(db, resourceId, 2)).toBe(false)
    await record(2, { status: 'failed', reason: 'timed-out' })
    expect(await versionHasFileMetadata(db, resourceId, 2)).toBe(true)
    await record(2, by('first'))
    await record(2, by('second'))
    await record(2, { status: 'failed', reason: 'timed-out' })
    expect(await readings()).toEqual([
      { version: 2, status: 'read', fields: [{ group: 'PDF', name: 'Author', value: 'second' }] },
    ])
  })

  it('writes nothing for a run that lost the resource, or a version being purged', async () => {
    const [pipeline] = await db
      .insert(resourcePipeline)
      .values({ resourceId, status: 'processing', claimOwner: randomUUID(), claimKind: 'run' })
      .returning()
    await setVersionFileMetadataIfHeld(
      db,
      { id: pipeline.id, resourceId, owner: randomUUID() },
      { resourceId, version: 2, reading: by('displaced') }
    )
    await db.update(resourceVersion).set({ state: 'purging' }).where(eq(resourceVersion.version, 1))
    await record(1, by('purging'))
    expect(await readings()).toEqual([])
  })
})

it('is deleted by the purge of its version, and of no other', async () => {
  await record(1, by('one'))
  await record(2, by('two'))
  await service.claimPurge(resourceId, 1, TEST_USER_ID, 'test', queue)
  await service.executePurge(resourceId, 1, { storage, queue })
  expect(await readings()).toEqual([expect.objectContaining({ version: 2 })])
})

it('is deleted later where a worker that did not know of it purged the version', async () => {
  await record(1, by('one'))
  await record(2, by('two'))
  await db.update(resourceVersion).set({ state: 'purged' }).where(eq(resourceVersion.version, 1))
  expect(await deletePurgedFileMetadata(db)).toBe(1)
  expect(await readings()).toEqual([expect.objectContaining({ version: 2 })])
})

it('goes with the content a revert issues again', async () => {
  await record(1, by('one'))
  const { liveRevision } = await service.revertContext(resourceId)
  await service.revertLiveContent(
    resourceId,
    { restoreTo: 1, ifLiveRevision: liveRevision },
    { storage, queue, actor: TEST_ACTOR }
  )
  expect((await readings()).map(({ version, fields }) => [version, fields[0].value])).toEqual([
    [1, 'one'],
    [3, 'one'],
  ])
})

describe('what the editor is shown', () => {
  const served = () => getServedFileMetadata(db, resourceId)
  const move = (to: Partial<typeof resource.$inferInsert>) =>
    db.update(resource).set(to).where(eq(resource.id, resourceId))

  it('is of the version served, though an older or a newer one was read', async () => {
    await record(1, by('first'))
    expect(await served()).toEqual(null)
    await record(2, by('second'))
    expect(await served()).toEqual(by('second'))
    const [first] = await db
      .select()
      .from(resourceVersion)
      .where(eq(resourceVersion.version, 1))
      .limit(1)
    await move({ storageKey: first.storageKey, hash: first.hash })
    expect(await served()).toEqual(by('first'))
  })

  it('follows the content where no version owns the object, and is nothing for a new upload', async () => {
    await record(2, by('second'))
    await move({ storageKey: 'refetched' })
    expect(await served()).toEqual(by('second'))
    await move({ storageKey: 'uploaded', hash: null })
    expect(await served()).toEqual(null)
  })

  it('is not the file of the URL before where a link could not be fetched', async () => {
    await record(2, by('second'))
    await move({ urlType: null })
    const settle = (status: 'complete' | 'error') =>
      db
        .insert(resourcePipeline)
        .values({ resourceId, status })
        .onConflictDoUpdate({ target: resourcePipeline.resourceId, set: { status } })
    await settle('complete')
    expect(await served()).toEqual(by('second'))
    await settle('error')
    expect(await served()).toEqual(null)
  })

  it("lists a dataset's files to check, unread and failed, by kind and not by value", async () => {
    const [{ packageId }] = await db.select().from(resource)
    const check = { resourceId }
    const checks = () => listFileMetadataChecks(db, packageId)
    expect(await checks()).toEqual([{ ...check, status: 'unread', kinds: [] }])
    await record(2, { status: 'failed', reason: 'encrypted' })
    expect(await checks()).toEqual([{ ...check, status: 'failed', kinds: [] }])
    await record(2, by('someone'))
    expect(await checks()).toEqual([{ ...check, status: 'read', kinds: ['author'] }])
    await record(2, { status: 'read', fields: [], truncated: false, warning: 'Invalid xref table' })
    expect(await checks()).toEqual([{ ...check, status: 'partial', kinds: [] }])
    await record(2, { status: 'read', fields: [], truncated: false })
    expect(await checks()).toEqual([])
    // Not a format that is read, and one in the trash
    await move({ format: 'CSV' })
    expect(await checks()).toEqual([])
    await record(2, by('someone'))
    await move({ format: 'PDF', state: 'deleted' })
    expect(await checks()).toEqual([])
  })
})
