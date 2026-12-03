// Not in organizations/groups.integration.test.ts: those use the members API
// only to set up counts and to turn away deleted users. Keeping the role checks
// here lets one describe.each hold organizations and groups to the same table
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { createTestApp } from '../test-helpers/test-app'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  ensureOutsiderUser,
  OUTSIDER_USER_ID,
  TEST_USER_ID,
} from '../test-helpers/test-db'

const db = getTestDb()
const app = createTestApp(db) // sysadmin
const anonApp = createTestApp(db, { user: null })
const outsiderApp = createTestApp(db, {
  user: {
    id: OUTSIDER_USER_ID,
    email: 'outsider@example.com',
    name: 'outsider',
    sysadmin: false,
  },
})

const json = (data: Record<string, unknown>) => ({
  method: 'POST' as const,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
})

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await ensureOutsiderUser()
})

afterAll(async () => {
  await closeTestDb()
})

describe.each([
  ['organization', '/api/v1/organizations'],
  ['group', '/api/v1/groups'],
])('%s members — who may do what', (_entityType, base) => {
  const members = `${base}/roster-target/members`

  beforeEach(async () => {
    expect((await app.request(base, json({ name: 'roster-target' }))).status).toBe(201)
    // Not a third user: users outlive cleanDatabase, so one made here would be
    // left behind in the user table other files count
    expect(
      (await app.request(members, json({ user_id: TEST_USER_ID, role: 'member' }))).status
    ).toBe(201)
  })

  const join = async (role: 'admin' | 'editor' | 'member') => {
    const res = await app.request(members, json({ user_id: OUTSIDER_USER_ID, role }))
    expect(res.status).toBe(201)
  }

  const roster = async () => {
    const res = await app.request(members)
    expect(res.status).toBe(200)
    const { items } = await res.json()
    return Object.fromEntries(
      items.map((m: { userId: string; role: string }) => [m.userId, m.role])
    )
  }

  describe('GET /:nameOrId/members (member or above)', () => {
    it.each(['member', 'editor', 'admin'] as const)(
      'lets a caller with the %s role read the roster',
      async (role) => {
        await join(role)
        const res = await outsiderApp.request(members)
        expect(res.status).toBe(200)
        const { items } = await res.json()
        expect(items.map((m: { userId: string }) => m.userId).sort()).toEqual(
          [OUTSIDER_USER_ID, TEST_USER_ID].sort()
        )
      }
    )

    it('refuses a signed-in user who is not a member with 403', async () => {
      expect((await outsiderApp.request(members)).status).toBe(403)
    })

    it('refuses an anonymous caller with 401', async () => {
      expect((await anonApp.request(members)).status).toBe(401)
    })
  })

  describe('POST /:nameOrId/members (admin only)', () => {
    it('lets an admin who is not a sysadmin add or update a member', async () => {
      await join('admin')
      const res = await outsiderApp.request(
        members,
        json({ user_id: TEST_USER_ID, role: 'editor' })
      )
      expect(res.status).toBe(201)
      expect((await roster())[TEST_USER_ID]).toBe('editor')
    })

    it.each(['member', 'editor'] as const)(
      'refuses an %s raising themselves to admin with 403',
      async (role) => {
        await join(role)
        const res = await outsiderApp.request(
          members,
          json({ user_id: OUTSIDER_USER_ID, role: 'admin' })
        )
        expect(res.status).toBe(403)
        expect((await roster())[OUTSIDER_USER_ID]).toBe(role)
      }
    )

    it('refuses a signed-in user who is not a member with 403', async () => {
      const res = await outsiderApp.request(
        members,
        json({ user_id: OUTSIDER_USER_ID, role: 'admin' })
      )
      expect(res.status).toBe(403)
      expect((await roster())[OUTSIDER_USER_ID]).toBeUndefined()
    })

    it('refuses an anonymous caller with 401', async () => {
      const res = await anonApp.request(members, json({ user_id: TEST_USER_ID, role: 'admin' }))
      expect(res.status).toBe(401)
      expect((await roster())[TEST_USER_ID]).toBe('member')
    })
  })

  describe('DELETE /:nameOrId/members/:userId (admin only)', () => {
    const removeTestUser = { method: 'DELETE' as const }

    it('lets an admin who is not a sysadmin remove a member', async () => {
      await join('admin')
      const res = await outsiderApp.request(`${members}/${TEST_USER_ID}`, removeTestUser)
      expect(res.status).toBe(200)
      expect((await roster())[TEST_USER_ID]).toBeUndefined()
    })

    it.each(['member', 'editor'] as const)(
      'refuses an %s removing another member with 403',
      async (role) => {
        await join(role)
        const res = await outsiderApp.request(`${members}/${TEST_USER_ID}`, removeTestUser)
        expect(res.status).toBe(403)
        expect((await roster())[TEST_USER_ID]).toBe('member')
      }
    )

    it('refuses a signed-in user who is not a member with 403', async () => {
      const res = await outsiderApp.request(`${members}/${TEST_USER_ID}`, removeTestUser)
      expect(res.status).toBe(403)
      expect((await roster())[TEST_USER_ID]).toBe('member')
    })

    it('refuses an anonymous caller with 401', async () => {
      const res = await anonApp.request(`${members}/${TEST_USER_ID}`, removeTestUser)
      expect(res.status).toBe(401)
      expect((await roster())[TEST_USER_ID]).toBe('member')
    })
  })
})
