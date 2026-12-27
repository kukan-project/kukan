import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { auditLog, organization, packageTable, resource, user } from '@kukan/db'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import { getTestDb, cleanDatabase, cleanUsers, closeTestDb } from '../test-helpers/test-db'
import { pagedField } from '../test-helpers/paging'

const db = getTestDb()
const app = createTestApp(db)
const PATH = '/api/v1/admin/audit-log'

const ORG = '00000000-0000-4000-8000-000000000001'
const PKG = '00000000-0000-4000-8000-000000000002'
const OTHER_PKG = '00000000-0000-4000-8000-000000000003'
const RES = '00000000-0000-4000-8000-000000000004'
const PURGED_RES = '00000000-0000-4000-8000-000000000005'
const RANDOM = '00000000-0000-4000-8000-000000000009'

const at = (day: number) => new Date(Date.UTC(2026, 11, day))

beforeEach(async () => {
  await cleanDatabase()
  await cleanUsers()
  await db.insert(user).values([
    { id: 'u-taro', name: 'taro', email: 'taro@example.com' },
    { id: 'u-jiro', name: 'jiro', email: 'jiro@example.org' },
  ])
  await db.insert(organization).values({ id: ORG, name: 'org', title: '組織' })
  await db.insert(packageTable).values([
    { id: PKG, name: 'pkg', title: '人口', ownerOrg: ORG },
    { id: OTHER_PKG, name: 'other', ownerOrg: ORG },
  ])
  await db.insert(resource).values({ id: RES, packageId: PKG, name: '表' })
  await db.insert(auditLog).values([
    {
      entityType: 'package',
      entityId: PKG,
      action: 'create',
      userId: 'u-taro',
      changes: { ownerOrg: ORG, resourceIds: [RES], authMethod: 'token' },
      createdAt: at(1),
    },
    {
      entityType: 'resource',
      entityId: PURGED_RES,
      action: 'purge',
      userId: null,
      changes: { packageId: PKG, authMethod: 'system' },
      createdAt: at(2),
    },
    {
      entityType: 'resource_version',
      entityId: RES,
      action: 'type_review',
      userId: 'u-taro',
      changes: { version: 2 },
      createdAt: at(3),
    },
    {
      entityType: 'package',
      entityId: OTHER_PKG,
      action: 'update',
      userId: 'u-jiro',
      changes: { fields: ['title'] },
      createdAt: at(4),
    },
    {
      entityType: 'user',
      entityId: RANDOM,
      action: 'delete',
      userId: 'u-jiro',
      changes: { userId: 'u-taro' },
      createdAt: at(4),
    },
  ])
})

afterAll(async () => {
  await closeTestDb()
})

interface Page {
  total: number
  items: { entityType: string; action: string; [key: string]: unknown }[]
}
async function get(query = ''): Promise<Page> {
  const res = await app.request(`${PATH}${query}`)
  expect(res.status).toBe(200)
  return (await res.json()) as Page
}
const shown = ({ items }: Page) => items.map((i) => `${i.entityType} ${i.action}`)

describe('GET /api/v1/admin/audit-log', () => {
  it('lists newest first, with who and what each id is called today', async () => {
    const page = await get()
    expect(page.total).toBe(5)
    expect(shown(page)).toEqual([
      'user delete',
      'package update',
      'resource_version type_review',
      'resource purge',
      'package create',
    ])
    expect(page.items[4]).toEqual({
      id: expect.any(Number),
      entityType: 'package',
      entityId: PKG,
      action: 'create',
      userId: 'u-taro',
      userName: 'taro',
      userEmail: 'taro@example.com',
      changes: { ownerOrg: ORG, resourceIds: [RES], authMethod: 'token' },
      names: { [PKG]: '人口', [ORG]: '組織' },
      createdAt: at(1).toISOString(),
    })
    expect(page.items.map((i) => i.names)).toEqual([
      { 'u-taro': 'taro' },
      // No title: the name in addresses
      { [OTHER_PKG]: 'other' },
      { [RES]: '表' },
      // The purged resource has no name any more
      { [PKG]: '人口' },
      { [PKG]: '人口', [ORG]: '組織' },
    ])
  })

  it('pages through entries of the same instant once each', async () => {
    await db.insert(auditLog).values(
      Array.from({ length: 5 }, () => ({
        entityType: 'group' as const,
        entityId: RANDOM,
        action: 'update' as const,
        createdAt: at(9),
      }))
    )
    const ids = await pagedField(app, PATH, 'id', 2)
    expect(ids).toHaveLength(10)
    expect(new Set(ids).size).toBe(10)
  })

  it('narrows to who made the change', async () => {
    expect((await get('?user=taro')).total).toBe(2)
    expect((await get('?user=tar')).total).toBe(0)
    expect((await get('?q=example.org')).total).toBe(2)
  })

  it('narrows to a dataset with its resources and their versions, by id or name', async () => {
    const about = ['resource_version type_review', 'resource purge', 'package create']
    expect(shown(await get(`?target=${PKG}`))).toEqual(about)
    expect(shown(await get(`?target=${PKG.toUpperCase()}`))).toEqual(about)
    expect(shown(await get('?target=pkg'))).toEqual(about)
  })

  it('keeps the versions of a purged resource with its dataset, purged or not', async () => {
    const GONE_RES = '00000000-0000-4000-8000-000000000006'
    const GONE_PKG = '00000000-0000-4000-8000-000000000007'
    const purge = { entityType: 'resource_version', action: 'purge', createdAt: at(5) } as const
    await db.insert(auditLog).values([
      // From before a version's row named the dataset
      { ...purge, entityId: PURGED_RES, changes: { version: 1 } },
      { ...purge, entityId: GONE_RES, changes: { version: 1 } },
      { ...purge, entityId: GONE_RES, changes: { version: 2, packageId: GONE_PKG } },
    ])
    const inPkg = await get(`?target=${PKG}`)
    expect(shown(inPkg)[0]).toBe('resource_version purge')
    expect(inPkg.total).toBe(4)
    expect((await get(`?target=${GONE_PKG}`)).total).toBe(2)
  })

  it('narrows to a resource, a user, and nothing for an unknown name', async () => {
    expect(shown(await get(`?target=${RES}`))).toEqual([
      'resource_version type_review',
      'package create',
    ])
    expect(shown(await get(`?target=${PURGED_RES}`))).toEqual(['resource purge'])
    expect(shown(await get('?target=u-taro'))).toEqual(['user delete'])
    expect(shown(await get('?target=taro'))).toEqual(['user delete'])
    expect((await get('?target=nobody')).total).toBe(0)
  })

  it('narrows by type, action and period, the end left out', async () => {
    expect(shown(await get('?entityType=package&action=update'))).toEqual(['package update'])
    const from = encodeURIComponent('2026-12-02T09:00:00+09:00')
    const to = encodeURIComponent('2026-12-04T09:00:00+09:00')
    const page = await get(`?from=${from}&to=${to}`)
    expect(shown(page)).toEqual(['resource_version type_review', 'resource purge'])
    expect(page.total).toBe(2)
  })

  it('refuses an unknown type or action, and a time with no offset', async () => {
    for (const query of ['entityType=nope', 'action=nope', 'from=2026-12-01']) {
      expect((await app.request(`${PATH}?${query}`)).status).toBe(400)
    }
  })

  it('is for a sysadmin signed in on the screen only', async () => {
    const as = (user: Parameters<typeof createTestApp>[1]) => createTestApp(db, user).request(PATH)
    expect((await as({ user: null })).status).toBe(401)
    expect((await as({ user: { ...defaultTestUser, sysadmin: false } })).status).toBe(403)
    expect((await as({ user: { ...defaultTestUser, authMethod: 'token' } })).status).toBe(403)
  })
})
