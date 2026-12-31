/**
 * The catalog's changes in the audit log (ADR-085): one row each, with the
 * names of the fields an edit changed and never their values.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { auditLog, organization, packageTable, resource } from '@kukan/db'
import { createTestApp } from '../test-helpers/test-app'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { TEST_ACTOR } from '../test-helpers/fixtures'
import { GroupService } from '../../services/group-service'
import { OrganizationService } from '../../services/organization-service'
import { ResourceService } from '../../services/resource-service'
import { setResourceSummary } from '../../services/ai/resource-summary-service'
import { purgePackageExternals, purgePackageStorage } from '../../services/package-cleanup'

vi.mock('../../services/package-cleanup', { spy: true })

const db = getTestDb()
const app = createTestApp(db)

let orgId: string

async function send(method: string, path: string, body?: unknown) {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  expect(res.status, `${method} ${path}`).toBeLessThan(300)
  return res.json()
}

/** What was logged since the last call, as `[entityType, action, changes]` */
let seen = 0
async function logged() {
  const rows = await db.select().from(auditLog).orderBy(asc(auditLog.id))
  const fresh = rows.slice(seen)
  seen = rows.length
  return fresh
}
const brief = (rows: Awaited<ReturnType<typeof logged>>) =>
  rows.map((r) => {
    const { authMethod: _, ...changes } = r.changes!
    return [r.entityType, r.action, changes]
  })

const dataset = (over: Record<string, unknown> = {}) => ({
  name: 'logged',
  title: 'First title',
  ownerOrg: orgId,
  licenseId: 'cc-by',
  tags: [{ name: 'a' }],
  ...over,
})

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  seen = 0
  orgId = (await send('POST', '/organizations', { name: 'log-org', title: 'Log Org' })).id
  await logged()
})

afterAll(async () => {
  await closeTestDb()
})

describe('datasets', () => {
  it('records a creation with whose it is, who may see it and its resources', async () => {
    const pkg = await send(
      'POST',
      '/packages',
      dataset({ private: true, resources: [{ name: 'r1', url: 'https://example.com/a.csv' }] })
    )
    const rows = await logged()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      entityType: 'package',
      entityId: pkg.id,
      action: 'create',
      userId: TEST_USER_ID,
      changes: {
        state: 'active',
        ownerOrg: orgId,
        private: true,
        resourceIds: [pkg.resources[0].id],
        authMethod: 'session',
      },
    })
  })

  it('names the fields an edit changed, without their values', async () => {
    const pkg = await send('POST', '/packages', dataset())
    await logged()
    await send(
      'PUT',
      `/packages/${pkg.id}`,
      dataset({ title: 'Second title', tags: [{ name: 'b' }], extras: { k: 'v' } })
    )
    const rows = await logged()
    expect(brief(rows)).toEqual([['package', 'update', { fields: ['title', 'extras', 'tags'] }]])
    expect(JSON.stringify(rows)).not.toContain('title":')
    expect(JSON.stringify(rows)).not.toContain('Second')
  })

  it('records nothing for a save that changes nothing', async () => {
    await send('POST', '/groups', { name: 'topic', title: 'Topic' })
    const body = dataset({ groups: [{ name: 'topic' }], extras: { b: 1, a: { d: 1, c: 2 } } })
    const pkg = await send('POST', '/packages', body)
    await logged()
    await send('PUT', `/packages/${pkg.id}`, body)
    expect(await logged()).toEqual([])
    await send('PUT', `/packages/${pkg.id}`, { ...body, groups: [] })
    expect(brief(await logged())).toEqual([['package', 'update', { fields: ['groups'] }]])
  })

  it('keeps both values of who may see it', async () => {
    const other = await send('POST', '/organizations', { name: 'other-org', title: 'Other' })
    const pkg = await send('POST', '/packages', dataset())
    await logged()
    await send('PUT', `/packages/${pkg.id}`, dataset({ private: true, ownerOrg: other.id }))
    expect(brief(await logged())).toEqual([
      [
        'package',
        'update',
        {
          fields: ['ownerOrg', 'private'],
          previousPrivate: false,
          private: true,
          previousOwnerOrg: orgId,
          ownerOrg: other.id,
        },
      ],
    ])
  })

  it('records a draft made public once, and a deletion and a restore', async () => {
    const draft = await send('POST', '/packages/drafts', dataset())
    await send('POST', `/packages/${draft.id}/publish`)
    // Sent again to retry the search sync: nothing is published this time
    await send('POST', `/packages/${draft.id}/publish`)
    await send('DELETE', `/packages/${draft.id}`)
    await send('POST', `/packages/${draft.id}/restore`, { private: true })
    await send('POST', `/packages/${draft.id}/restore`)
    const seenByAll = { ownerOrg: orgId, private: false }
    expect(brief(await logged())).toEqual([
      ['package', 'create', { state: 'draft', ...seenByAll }],
      ['package', 'publish', seenByAll],
      ['package', 'delete', seenByAll],
      ['package', 'restore', { ownerOrg: orgId, private: true }],
    ])
  })

  it("records a draft's purge once, though the first attempt fails partway", async () => {
    const draft = await send('POST', '/packages/drafts', dataset())
    await logged()
    vi.mocked(purgePackageExternals).mockRejectedValueOnce(new Error('storage down'))
    const failed = await app.request(`/api/v1/packages/${draft.id}`, { method: 'DELETE' })
    expect(failed.status).toBe(500)
    await send('DELETE', `/packages/${draft.id}`)
    expect(brief(await logged())).toEqual([
      ['package', 'purge', { ownerOrg: orgId, draft: true, purgedName: 'First title' }],
    ])
  })

  it('names what was purged in the row of the purge alone', async () => {
    const pkg = await send('POST', '/packages', dataset({ title: undefined }))
    await send('DELETE', `/packages/${pkg.id}`)
    await logged()
    await send('POST', `/packages/${pkg.id}/purge`)
    expect(brief(await logged())).toEqual([
      ['package', 'purge', { ownerOrg: orgId, purgedName: 'logged' }],
    ])
    const { items } = await send('GET', `/admin/audit-log?target=${pkg.id}`)
    expect(items.map((i: { changes: object }) => 'purgedName' in i.changes)).toEqual([
      true,
      false,
      false,
    ])
  })

  it('records nothing for a change that is refused', async () => {
    await send('POST', '/packages', dataset())
    await logged()
    const res = await app.request('/api/v1/packages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dataset()),
    })
    expect(res.status).toBe(400)
    expect(await logged()).toEqual([])
  })
})

describe('resources', () => {
  it('records an addition, an edit, a new file and a rearrangement', async () => {
    const pkg = await send('POST', '/packages', dataset())
    const add = (name: string) =>
      send('POST', `/packages/${pkg.id}/resources`, { name, url: `https://example.com/${name}` })
    const [a, b] = [await add('a'), await add('b')]
    await logged()

    const edit = { name: 'renamed', url: a.url, format: a.format }
    await send('PUT', `/resources/${a.id}`, edit)
    await send('PUT', `/resources/${a.id}`, edit)

    const service = new ResourceService(db)
    const key = await service.prepareForUpload(a.id, { filename: 'x.csv', contentType: 'text/csv' })
    expect(await service.promoteUpload(a.id, key, { size: 1, key }, TEST_ACTOR, null)).toBe(true)
    // No longer the pending one, so not published twice
    expect(await service.promoteUpload(a.id, key, { size: 1, key }, TEST_ACTOR, null)).toBe(false)

    const reorder = (ids: string[], section: string | null) =>
      send('PUT', `/packages/${pkg.id}/resources/reorder`, {
        resourceIds: ids,
        sections: ids.map((id) => ({ resourceId: id, section })),
      })
    await reorder([b.id, a.id], null)
    await reorder([b.id, a.id], null)
    await reorder([b.id, a.id], 'Tables')

    const rows = await logged()
    expect(rows.map((r) => r.entityId)).toEqual([a.id, a.id, pkg.id, pkg.id])
    expect(brief(rows)).toEqual([
      ['resource', 'update', { packageId: pkg.id, fields: ['name'] }],
      ['resource', 'update', { packageId: pkg.id, fields: ['file'] }],
      ['package', 'update', { fields: ['resourceOrder'] }],
      ['package', 'update', { fields: ['resourceSections'] }],
    ])
  })

  it('records which of the column settings were changed', async () => {
    const pkg = await send(
      'POST',
      '/packages',
      dataset({ resources: [{ name: 'r', url: 'https://example.com/a.csv' }] })
    )
    const { id } = pkg.resources[0]
    await db
      .update(resource)
      .set({ columnSettings: { primaryKey: ['code'] } })
      .where(eq(resource.id, id))
    await logged()
    await send('PUT', `/resources/${id}/column-settings`, { primaryKey: null })
    await send('PUT', `/resources/${id}/column-settings`, { primaryKey: null })
    expect(brief(await logged())).toEqual([
      ['resource', 'update', { packageId: pkg.id, fields: ['primaryKey'] }],
    ])
  })

  it('records an abstract taken off the page', async () => {
    const pkg = await send(
      'POST',
      '/packages',
      dataset({ resources: [{ name: 'r', url: 'https://example.com/a.csv' }] })
    )
    await logged()
    const { id } = pkg.resources[0]
    await setResourceSummary(db, id, { hidden: true }, TEST_ACTOR)
    await setResourceSummary(db, id, { hidden: true }, TEST_ACTOR)
    expect(brief(await logged())).toEqual([
      ['resource', 'update', { packageId: pkg.id, fields: ['summaryHidden'] }],
    ])
  })
})

describe('organizations and groups', () => {
  it.each([
    ['organization', '/organizations'],
    ['group', '/groups'],
  ])('records a %s created, edited, deleted and restored', async (entityType, base) => {
    const { id } = await send('POST', base, { name: 'logged-one', title: 'One' })
    const edit = { name: 'logged-one', title: 'Two' }
    await send('PUT', `${base}/logged-one`, edit)
    await send('PUT', `${base}/logged-one`, edit)
    await send('DELETE', `${base}/logged-one`)
    await send('POST', `${base}/logged-one/restore`)

    const rows = await logged()
    expect(new Set(rows.map((r) => r.entityId))).toEqual(new Set([id]))
    expect(brief(rows)).toEqual([
      [entityType, 'create', {}],
      [entityType, 'update', { fields: ['title'] }],
      [entityType, 'delete', {}],
      [entityType, 'restore', {}],
    ])
  })

  it('records a restore by the one request that made it', async () => {
    const service = new GroupService(db)
    const { id } = await service.create({ name: 'twice', extras: {} }, TEST_ACTOR)
    await service.delete(id, TEST_ACTOR)
    await logged()
    const both = await Promise.allSettled([
      service.restore(id, TEST_ACTOR),
      service.restore(id, TEST_ACTOR),
    ])
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(brief(await logged())).toEqual([['group', 'restore', {}]])
  })

  it('records a group purged', async () => {
    const { id } = await send('POST', '/groups', { name: 'gone', title: 'Gone' })
    await send('DELETE', '/groups/gone')
    await logged()
    await send('POST', '/groups/gone/purge')
    expect(await logged()).toMatchObject([
      { entityType: 'group', entityId: id, action: 'purge', changes: { purgedName: 'Gone' } },
    ])
  })

  it('records who asked for an organization to be purged, and what the job then erased', async () => {
    const pkg = await send('POST', '/packages', dataset())
    await send('DELETE', `/packages/${pkg.id}`)
    const draft = await send('POST', '/packages/drafts', dataset({ name: 'unpublished' }))
    // Its own purge began, and was logged, but never finished
    const begun = await send('POST', '/packages/drafts', dataset({ name: 'half-purged' }))
    await db.update(packageTable).set({ state: 'purging' }).where(eq(packageTable.id, begun.id))
    await send('DELETE', '/organizations/log-org')
    await logged()

    await send('POST', '/organizations/log-org/purge')
    expect(await logged()).toMatchObject([
      {
        entityType: 'organization',
        entityId: orgId,
        action: 'purge_request',
        userId: TEST_USER_ID,
      },
    ])

    vi.mocked(purgePackageStorage).mockResolvedValue(undefined)
    const storage = { deleteByPrefix: vi.fn(), deleteMany: vi.fn() } as never
    const service = new OrganizationService(db)
    await service.purgeDeletedOrg(orgId, { storage })
    await service.purgeDeletedOrg(orgId, { storage })
    expect(await db.select().from(packageTable)).toEqual([])
    expect(await db.select().from(organization).where(eq(organization.id, orgId))).toEqual([])
    const rows = await logged()
    const system = { ownerOrg: orgId, authMethod: 'system' }
    const purged = rows.filter((r) => r.entityType === 'package')
    expect(purged.every((r) => r.action === 'purge' && r.userId === null)).toBe(true)
    expect(Object.fromEntries(purged.map((r) => [r.entityId, r.changes]))).toEqual({
      [pkg.id]: { ...system, purgedName: 'First title' },
      [draft.id]: { ...system, draft: true, purgedName: 'First title' },
    })
    expect(rows.slice(purged.length)).toMatchObject([
      {
        entityType: 'organization',
        entityId: orgId,
        action: 'purge',
        userId: null,
        changes: { packages: 3, purgedName: 'Log Org', authMethod: 'system' },
      },
    ])
  })
})

describe('announcements', () => {
  it('records each change, with when it is published', async () => {
    const at = '2026-06-05T10:00:00.000Z'
    const body = { title: 'Notice', category: 'info' }
    const { id } = await send('POST', '/announcements', body)
    await send('PUT', `/announcements/${id}`, { ...body, publishedAt: at })
    await send('PUT', `/announcements/${id}`, { ...body, publishedAt: at })
    await send('DELETE', `/announcements/${id}`)
    expect(brief(await logged())).toEqual([
      ['announcement', 'create', { publishedAt: null }],
      [
        'announcement',
        'update',
        { fields: ['publishedAt'], previousPublishedAt: null, publishedAt: at },
      ],
      ['announcement', 'delete', {}],
    ])
  })
})
