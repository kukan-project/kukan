import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { pagedField, rankedId } from '../test-helpers/paging'
import { hashPassword, verifyPassword } from 'better-auth/crypto'
import { PASSWORD_MIN_SCORE } from '@kukan/shared'
import type { Auth } from '../../auth/auth'
import {
  account,
  organization,
  group,
  user,
  userOrgMembership,
  userGroupMembership,
} from '@kukan/db'
import { SsoProviderService } from '../../services/sso-provider-service'

const db = getTestDb()

const mockCreateUser = vi.fn().mockResolvedValue({
  user: {
    id: 'new-user-id',
    name: 'new-user',
    email: 'new@example.com',
    role: 'user',
    // Internal fields that should NOT be exposed in the response
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
})
const mockAuth = {
  api: { createUser: mockCreateUser },
  $context: Promise.resolve({ password: { hash: hashPassword } }),
} as unknown as Auth

const app = createTestApp(db, { auth: mockAuth })
const unauthApp = createTestApp(db, { user: null, auth: mockAuth })
const nonAdminApp = createTestApp(db, {
  user: {
    id: '00000000-0000-0000-0000-000000000002',
    email: 'regular@example.com',
    name: 'regular-user',
    sysadmin: false,
  },
  auth: mockAuth,
})
const tokenApp = createTestApp(db, {
  user: { ...defaultTestUser, authMethod: 'token' },
  auth: mockAuth,
})

/** Insert a test user directly into the database */
async function insertUser(
  id: string,
  name: string,
  email: string,
  role = 'user',
  state = 'active'
) {
  await db.execute(sql`
    INSERT INTO "user" (id, email, name, "emailVerified", role, state)
    VALUES (${id}, ${email}, ${name}, true, ${role}, ${state})
    ON CONFLICT (id) DO NOTHING
  `)
}

const ALICE = '00000000-0000-0000-0000-000000000010'
const BOB = '00000000-0000-0000-0000-000000000011'
const CAROL = '00000000-0000-0000-0000-000000000012'
const DAVE = '00000000-0000-0000-0000-000000000013'

/** The names a list request answers with, in its order */
async function names(path: string, on = app): Promise<string[]> {
  const res = await on.request(path)
  expect(res.status).toBe(200)
  return (await res.json()).items.map((u: { name: string }) => u.name)
}

/** An app that reads the site's IdP afresh, after a test saved one */
const freshApp = () => createTestApp(db, { auth: mockAuth })

async function joinOrg(
  userId: string,
  name: string,
  state = 'active',
  title: string | null = null,
  role = 'member'
) {
  const [org] = await db
    .insert(organization)
    .values({ name, title, state })
    .onConflictDoUpdate({ target: organization.name, set: { state } })
    .returning({ id: organization.id })
  await db.insert(userOrgMembership).values({ userId, organizationId: org.id, role })
}

async function joinGroup(
  userId: string,
  name: string,
  state = 'active',
  title: string | null = null,
  role = 'member'
) {
  const [row] = await db
    .insert(group)
    .values({ name, title, state })
    .onConflictDoUpdate({ target: group.name, set: { state } })
    .returning({ id: group.id })
  await db.insert(userGroupMembership).values({ userId, groupId: row.id, role })
}

async function linkAccount(userId: string, providerId: string) {
  await db.insert(account).values({
    id: `${userId}-${providerId}`,
    userId,
    accountId: `${userId}-${providerId}`,
    providerId,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

/** Give the site an IdP, as the admin screen saves one */
async function saveIdp(
  settings: { enabled?: boolean; passwordSysadminOnly?: boolean } = {}
): Promise<string> {
  const { providerId } = await new SsoProviderService(db).save(
    {
      ...settings,
      issuer: 'https://idp.example.com',
      clientId: 'kukan',
      clientSecret: 'secret',
      label: 'IdP',
      endpoints: {
        authorization: 'https://idp.example.com/auth',
        token: 'https://idp.example.com/token',
        jwks: 'https://idp.example.com/jwks',
      },
    },
    { id: TEST_USER_ID, authMethod: 'session' }
  )
  return providerId
}

beforeEach(async () => {
  await cleanDatabase()
  // Clean non-default users (keep test-admin for FK constraints)
  await db.execute(sql`DELETE FROM "user" WHERE id != ${TEST_USER_ID}`)
  await ensureTestUser()
  mockCreateUser.mockClear()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await closeTestDb()
})

describe('Admin Users API', () => {
  // ---- GET /api/v1/admin/users/stats ----
  describe('GET /api/v1/admin/users/stats', () => {
    it('should reject unauthenticated requests', async () => {
      const res = await unauthApp.request('/api/v1/admin/users/stats')
      expect(res.status).toBe(401)
    })

    it('should reject non-sysadmin requests', async () => {
      const res = await nonAdminApp.request('/api/v1/admin/users/stats')
      expect(res.status).toBe(403)
    })

    it('should return stats with only the test admin', async () => {
      const res = await app.request('/api/v1/admin/users/stats')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body).toEqual({ all: 1, sysadmin: 1, user: 0, deleted: 0 })
    })

    it('should count users by state and role', async () => {
      await insertUser(
        '00000000-0000-0000-0000-000000000010',
        'user-a',
        'a@example.com',
        'user',
        'active'
      )
      await insertUser(
        '00000000-0000-0000-0000-000000000011',
        'user-b',
        'b@example.com',
        'user',
        'active'
      )
      await insertUser(
        '00000000-0000-0000-0000-000000000012',
        'user-c',
        'c@example.com',
        'user',
        'deleted'
      )

      const res = await app.request('/api/v1/admin/users/stats')
      const body = await res.json()

      expect(body.all).toBe(3) // test-admin + user-a + user-b
      expect(body.sysadmin).toBe(1) // test-admin only
      expect(body.deleted).toBe(1) // user-c

      const withDeleted = await (
        await app.request('/api/v1/admin/users/stats?includeDeleted=true')
      ).json()
      expect(withDeleted).toMatchObject({ all: 4, deleted: 1 })
    })

    it('counts under the same filters as the list', async () => {
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await insertUser(BOB, 'bob', 'bob@team.test', 'user', 'deleted')
      await insertUser(CAROL, 'carol', 'carol@team.test')
      await joinOrg(CAROL, 'org-a')

      const stats = async (query: string) =>
        (await app.request(`/api/v1/admin/users/stats?q=team.test${query}`)).json()

      expect(await stats('')).toEqual({ all: 2, sysadmin: 0, user: 2, deleted: 1 })
      expect(await stats('&organization=org-a')).toEqual({
        all: 1,
        sysadmin: 0,
        user: 1,
        deleted: 0,
      })
    })
  })

  // ---- GET /api/v1/admin/users ----
  describe('GET /api/v1/admin/users', () => {
    it('should reject unauthenticated requests', async () => {
      const res = await unauthApp.request('/api/v1/admin/users')
      expect(res.status).toBe(401)
    })

    it('should reject non-sysadmin requests', async () => {
      const res = await nonAdminApp.request('/api/v1/admin/users')
      expect(res.status).toBe(403)
    })

    it('should return paginated user list', async () => {
      await insertUser('00000000-0000-0000-0000-000000000010', 'alice', 'alice@example.com')
      await insertUser('00000000-0000-0000-0000-000000000011', 'bob', 'bob@example.com')

      const res = await app.request('/api/v1/admin/users')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.total).toBe(3)
      expect(body.items).toHaveLength(3)
      expect(body.items[0]).toHaveProperty('id')
      expect(body.items[0]).toHaveProperty('name')
      expect(body.items[0]).toHaveProperty('email')
      expect(body.items[0]).toHaveProperty('role')
      expect(body.items[0]).toHaveProperty('state')
      expect(body.items[0]).toHaveProperty('createdAt')
    })

    it('says how each user signs in: a password, the IdP, or both', async () => {
      const providers = new SsoProviderService(db)
      const { providerId } = await providers.save(
        {
          issuer: 'https://idp.example.com',
          clientId: 'kukan',
          clientSecret: 'secret',
          label: 'IdP',
          endpoints: {
            authorization: 'https://idp.example.com/auth',
            token: 'https://idp.example.com/token',
            jwks: 'https://idp.example.com/jwks',
          },
        },
        { id: TEST_USER_ID, authMethod: 'session' }
      )
      await insertUser('00000000-0000-0000-0000-000000000010', 'alice', 'alice@example.com')
      await insertUser('00000000-0000-0000-0000-000000000011', 'bob', 'bob@example.com')
      await db.insert(account).values([
        {
          id: 'a1',
          userId: '00000000-0000-0000-0000-000000000010',
          accountId: 'alice',
          providerId: 'credential',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'a2',
          userId: '00000000-0000-0000-0000-000000000010',
          accountId: 'sub-a',
          providerId,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'a3',
          userId: '00000000-0000-0000-0000-000000000011',
          accountId: 'sub-b',
          providerId: 'oidc-old',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ])

      const res = await createTestApp(db, { auth: mockAuth }).request('/api/v1/admin/users')

      const byName = Object.fromEntries(
        (await res.json()).items.map((u: { name: string }) => [u.name, u])
      )
      expect(byName.alice).toMatchObject({ hasPassword: true, ssoLinked: true })
      // A link to an IdP the site no longer has is no link
      expect(byName.bob).toMatchObject({ hasPassword: false, ssoLinked: false })
    })

    it('says whose email address is not known to be theirs', async () => {
      await insertUser('00000000-0000-0000-0000-000000000010', 'alice', 'alice@example.com')
      await insertUser('00000000-0000-0000-0000-000000000011', 'bob', 'bob@example.com')
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, '00000000-0000-0000-0000-000000000011'))

      const res = await createTestApp(db, { auth: mockAuth }).request('/api/v1/admin/users')

      const byName = Object.fromEntries(
        (await res.json()).items.map((u: { name: string }) => [u.name, u])
      )
      expect(byName.alice).toMatchObject({ emailVerified: true })
      expect(byName.bob).toMatchObject({ emailVerified: false })
    })

    it('should search by name', async () => {
      await insertUser('00000000-0000-0000-0000-000000000010', 'alice', 'alice@example.com')
      await insertUser('00000000-0000-0000-0000-000000000011', 'bob', 'bob@example.com')

      const res = await app.request('/api/v1/admin/users?q=alice')
      const body = await res.json()

      expect(body.total).toBe(1)
      expect(body.items[0].name).toBe('alice')
    })

    it('should search by email', async () => {
      await insertUser('00000000-0000-0000-0000-000000000010', 'alice', 'alice@special.com')

      const res = await app.request('/api/v1/admin/users?q=special')
      const body = await res.json()

      expect(body.total).toBe(1)
      expect(body.items[0].email).toBe('alice@special.com')
    })

    it('pages users created at the same moment without repeating or skipping one', async () => {
      for (const i of [0, 1, 2, 3]) {
        // see test-helpers/paging
        await insertUser(rankedId(i + 1), `tie-${i}`, `tie-${i}@example.com`)
      }
      await db.execute(
        sql`UPDATE "user" SET "createdAt" = '2026-01-01T00:00:00Z' WHERE name LIKE 'tie-%'`
      )

      expect(await pagedField(app, '/api/v1/admin/users?q=tie-', 'name', 3)).toEqual([
        'tie-3',
        'tie-2',
        'tie-1',
        'tie-0',
      ])
    })

    it('leaves deleted users out unless asked for', async () => {
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await insertUser(BOB, 'bob', 'bob@team.test', 'user', 'deleted')

      expect(await names('/api/v1/admin/users?q=team.test')).toEqual(['alice'])
      expect(await names('/api/v1/admin/users?q=team.test&includeDeleted=true')).toEqual([
        'bob',
        'alice',
      ])
    })

    it('filters by role', async () => {
      await insertUser(ALICE, 'alice', 'alice@team.test', 'sysadmin')
      await insertUser(BOB, 'bob', 'bob@team.test')

      expect(await names('/api/v1/admin/users?q=team.test&role=sysadmin')).toEqual(['alice'])
      expect(await names('/api/v1/admin/users?q=team.test&role=user')).toEqual(['bob'])
    })

    it('counts active memberships and finds the members of an organization', async () => {
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await insertUser(BOB, 'bob', 'bob@team.test')
      await insertUser(CAROL, 'carol', 'carol@team.test')
      await joinOrg(ALICE, 'org-a')
      await joinOrg(ALICE, 'org-b')
      await joinGroup(ALICE, 'group-a')
      // A deleted organization is no membership
      await joinOrg(BOB, 'org-gone', 'deleted')
      await joinGroup(CAROL, 'group-b')

      const res = await app.request('/api/v1/admin/users?q=team.test')
      const byName = Object.fromEntries(
        (await res.json()).items.map((u: { name: string }) => [u.name, u])
      )
      expect(byName.alice).toMatchObject({ organizationCount: 2, groupCount: 1 })
      expect(byName.bob).toMatchObject({ organizationCount: 0, groupCount: 0 })
      expect(byName.carol).toMatchObject({ organizationCount: 0, groupCount: 1 })

      expect(await names('/api/v1/admin/users?q=team.test&organization=org-a')).toEqual(['alice'])
      // A deleted organization has no members to find
      expect(await names('/api/v1/admin/users?q=team.test&organization=org-gone')).toEqual([])
      expect(await names('/api/v1/admin/users?q=team.test&organization=no-such-org')).toEqual([])
    })

    it('filters by how users can sign in now', async () => {
      const providerId = await saveIdp({ enabled: true })
      for (const [id, name] of [
        [ALICE, 'alice'],
        [BOB, 'bob'],
        [CAROL, 'carol'],
        [DAVE, 'dave'],
      ]) {
        await insertUser(id, name, `${name}@team.test`)
      }
      await linkAccount(ALICE, 'credential')
      await linkAccount(BOB, providerId)
      await linkAccount(CAROL, 'credential')
      await linkAccount(CAROL, providerId)
      // dave has neither

      const signIn = (by: string) =>
        names(`/api/v1/admin/users?q=team.test&${by}&orderBy=name`, freshApp())
      expect(await signIn('password=true')).toEqual(['alice', 'carol'])
      expect(await signIn('password=false')).toEqual(['bob', 'dave'])
      expect(await signIn('ssoLinked=true')).toEqual(['bob', 'carol'])
      expect(await signIn('ssoLinked=false')).toEqual(['alice', 'dave'])
      expect(await signIn('password=true&ssoLinked=true')).toEqual(['carol'])
      expect(await signIn('password=false&ssoLinked=false')).toEqual(['dave'])
    })

    it('takes no password from a deleted user, and still shows the link', async () => {
      const providerId = await saveIdp({ enabled: true })
      await insertUser(ALICE, 'alice', 'alice@team.test', 'user', 'deleted')
      await linkAccount(ALICE, 'credential')
      await linkAccount(ALICE, providerId)

      const signIn = (by: string) =>
        names(`/api/v1/admin/users?q=team.test&includeDeleted=true&${by}`, freshApp())
      expect(await signIn('password=true')).toEqual([])
      expect(await signIn('password=false&ssoLinked=true')).toEqual(['alice'])
    })

    it('takes no password from a regular user while passwords are for sysadmins', async () => {
      await saveIdp({ enabled: true, passwordSysadminOnly: true })
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await insertUser(BOB, 'bob', 'bob@team.test', 'sysadmin')
      await linkAccount(ALICE, 'credential')
      await linkAccount(BOB, 'credential')

      const signIn = (by: string) => names(`/api/v1/admin/users?q=team.test&${by}`, freshApp())
      // alice's password is still held, but she cannot sign in with it
      expect(await signIn('password=true')).toEqual(['bob'])
      expect(await signIn('password=false')).toEqual(['alice'])
    })

    it('finds the links to an IdP that is turned off, which outlive it', async () => {
      const providerId = await saveIdp({ enabled: false })
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await linkAccount(ALICE, providerId)

      const signIn = (by: string) => names(`/api/v1/admin/users?q=team.test&${by}`, freshApp())
      expect(await signIn('ssoLinked=true')).toEqual(['alice'])
      expect(await signIn('ssoLinked=false')).toEqual([])
      const res = await freshApp().request('/api/v1/admin/users?q=team.test')
      expect((await res.json()).items[0]).toMatchObject({ ssoLinked: true })
    })

    it('matches no one by the IdP when the site has none', async () => {
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await linkAccount(ALICE, 'oidc-old')

      expect(await names('/api/v1/admin/users?q=team.test&ssoLinked=true')).toEqual([])
    })

    it('sorts by name or by when users were created', async () => {
      await insertUser(ALICE, 'alice', 'alice@team.test')
      await insertUser(BOB, 'bob', 'bob@team.test')
      await insertUser(CAROL, 'carol', 'carol@team.test')
      await db.execute(sql`
        UPDATE "user" SET "createdAt" = CASE name
          WHEN 'alice' THEN '2026-01-02T00:00:00Z'::timestamptz
          WHEN 'bob' THEN '2026-01-03T00:00:00Z'::timestamptz
          ELSE '2026-01-01T00:00:00Z'::timestamptz END
        WHERE name IN ('alice', 'bob', 'carol')
      `)

      const sorted = (query: string) => names(`/api/v1/admin/users?q=team.test&${query}`)
      expect(await sorted('')).toEqual(['bob', 'alice', 'carol'])
      expect(await sorted('sortOrder=asc')).toEqual(['carol', 'alice', 'bob'])
      expect(await sorted('orderBy=name')).toEqual(['alice', 'bob', 'carol'])
      expect(await sorted('orderBy=name&sortOrder=desc')).toEqual(['carol', 'bob', 'alice'])
    })

    it('refuses a filter or order it does not know', async () => {
      for (const query of ['password=maybe', 'orderBy=email', 'role=owner']) {
        const res = await app.request(`/api/v1/admin/users?${query}`)
        expect(res.status, query).toBe(400)
      }
    })

    it('should support pagination', async () => {
      for (let i = 0; i < 5; i++) {
        await insertUser(
          `00000000-0000-0000-0000-0000000000${10 + i}`,
          `user-${i}`,
          `user${i}@example.com`
        )
      }

      const res = await app.request('/api/v1/admin/users?limit=2&offset=0')
      const body = await res.json()

      expect(body.total).toBe(6) // 5 + test-admin
      expect(body.items).toHaveLength(2)
    })
  })

  // ---- GET /api/v1/admin/users/:userId/memberships ----
  describe('GET /api/v1/admin/users/:userId/memberships', () => {
    it('should reject non-sysadmin requests', async () => {
      const res = await nonAdminApp.request(`/api/v1/admin/users/${TEST_USER_ID}/memberships`)
      expect(res.status).toBe(403)
    })

    it('lists the active organizations and groups with the role in each', async () => {
      await insertUser(ALICE, 'alice', 'alice@example.com')
      await joinOrg(ALICE, 'org-b', 'active', 'Org B', 'editor')
      await joinOrg(ALICE, 'org-a', 'active', 'Org A', 'admin')
      await joinOrg(ALICE, 'org-gone', 'deleted')
      await joinGroup(ALICE, 'group-a', 'active', 'Group A')

      const res = await app.request(`/api/v1/admin/users/${ALICE}/memberships`)
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.organizations).toEqual([
        { id: expect.any(String), name: 'org-a', title: 'Org A', role: 'admin' },
        { id: expect.any(String), name: 'org-b', title: 'Org B', role: 'editor' },
      ])
      expect(body.groups).toEqual([
        { id: expect.any(String), name: 'group-a', title: 'Group A', role: 'member' },
      ])
    })

    it('should return 404 for a user that does not exist', async () => {
      const res = await app.request('/api/v1/admin/users/no-such-user/memberships')
      expect(res.status).toBe(404)
    })
  })

  // ---- POST /api/v1/admin/users ----
  describe('POST /api/v1/admin/users', () => {
    const validBody = {
      name: 'new-user',
      email: 'new@example.com',
      password: 'harbor-lantern-quiet-42',
      role: 'user',
    }

    it('should reject unauthenticated requests', async () => {
      const res = await unauthApp.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      expect(res.status).toBe(401)
    })

    it('should reject non-sysadmin requests', async () => {
      const res = await nonAdminApp.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      expect(res.status).toBe(403)
    })

    it('should create a user via auth.api.createUser', async () => {
      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      expect(res.status).toBe(201)

      expect(mockCreateUser).toHaveBeenCalledOnce()
      expect(mockCreateUser).toHaveBeenCalledWith({
        body: {
          name: 'new-user',
          email: 'new@example.com',
          password: 'harbor-lantern-quiet-42',
          data: { emailVerified: true },
        },
      })
    })

    it('should only return id, name, email, role in response', async () => {
      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      expect(Object.keys(body).sort()).toEqual(['email', 'id', 'name', 'role'])
      expect(body).toEqual({
        id: 'new-user-id',
        name: 'new-user',
        email: 'new@example.com',
        role: 'user',
      })
    })

    it('should pass displayName through as extra data', async () => {
      await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, displayName: '新規 太郎' }),
      })

      expect(mockCreateUser).toHaveBeenCalledWith({
        body: {
          name: 'new-user',
          email: 'new@example.com',
          password: 'harbor-lantern-quiet-42',
          data: { emailVerified: true, displayName: '新規 太郎' },
        },
      })
    })

    it('should pass sysadmin role when specified', async () => {
      await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, role: 'sysadmin' }),
      })

      expect(mockCreateUser).toHaveBeenCalledWith({
        body: {
          name: 'new-user',
          email: 'new@example.com',
          password: 'harbor-lantern-quiet-42',
          role: 'sysadmin',
          data: { emailVerified: true },
        },
      })
    })

    it('should reject invalid name format', async () => {
      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, name: 'UPPER CASE' }),
      })
      expect(res.status).toBe(400)
    })

    it('should reject missing required fields', async () => {
      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'test' }),
      })
      expect(res.status).toBe(400)
    })

    it("should answer an auth refusal in this API's shape, keeping its code", async () => {
      // The strength policy lives in the auth hook (see the password-policy
      // suite); what this route owes the caller is the refusal in Problem
      // Details rather than the 500 an unmapped APIError used to produce
      mockCreateUser.mockRejectedValueOnce(
        Object.assign(new Error('Password is too easy to guess'), {
          name: 'APIError',
          statusCode: 400,
          body: { code: 'PASSWORD_TOO_WEAK', message: 'Password is too easy to guess' },
        })
      )

      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        title: 'PASSWORD_TOO_WEAK',
        detail: 'Password is too easy to guess',
      })
    })

    it('should reject a password that fails the length rule', async () => {
      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, password: 'password123' }),
      })
      expect(res.status).toBe(400)
      expect(mockCreateUser).not.toHaveBeenCalled()
    })

    it.each([
      ['name', { name: 'existing-user' }, {}],
      [
        'email, whatever its case',
        { email: 'EX@example.com' },
        { type: 'https://kukan.dev/problems/user-email-taken' },
      ],
    ])('should refuse a taken %s before creating anyone', async (_, taken, problem) => {
      await insertUser('00000000-0000-0000-0000-000000000011', 'existing-user', 'ex@example.com')

      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validBody, ...taken }),
      })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ title: 'CONFLICT', ...problem })
      expect(mockCreateUser).not.toHaveBeenCalled()
    })

    it('should return 400 when auth.api.createUser fails', async () => {
      mockCreateUser.mockResolvedValueOnce(null)

      const res = await app.request('/api/v1/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        title: 'VALIDATION_ERROR',
        detail: 'Failed to create user',
      })
    })
  })

  // ---- PATCH /api/v1/admin/users/:userId ----
  describe('PATCH /api/v1/admin/users/:userId', () => {
    const targetId = '00000000-0000-0000-0000-000000000010'

    beforeEach(async () => {
      await insertUser(targetId, 'target-user', 'target@example.com', 'user')
    })

    it('should reject unauthenticated requests', async () => {
      const res = await unauthApp.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'New Name' }),
      })
      expect(res.status).toBe(401)
    })

    it('should reject non-sysadmin requests', async () => {
      const res = await nonAdminApp.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'New Name' }),
      })
      expect(res.status).toBe(403)
    })

    it('should update name', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed-user' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.name).toBe('renamed-user')
    })

    it('should reject duplicate name', async () => {
      await insertUser('00000000-0000-0000-0000-000000000011', 'existing-user', 'ex@example.com')

      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'existing-user' }),
      })
      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.title).toBe('CONFLICT')
      expect(body.detail).toContain('already taken')
    })

    it('should allow keeping the same name', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'target-user' }),
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.name).toBe('target-user')
    })

    it('should update displayName', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Updated Display' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.displayName).toBe('Updated Display')
      expect(body.role).toBe('user')
    })

    it('should update role', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'sysadmin' }),
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.role).toBe('sysadmin')
    })

    it('should reject self-demotion', async () => {
      const res = await app.request(`/api/v1/admin/users/${TEST_USER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user' }),
      })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.title).toBe('VALIDATION_ERROR')
      expect(body.detail).toContain('demote')
    })

    it('should refuse an update with no fields', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        title: 'VALIDATION_ERROR',
        detail: 'No fields to update',
      })
    })

    it('should return 404 for a user that does not exist', async () => {
      const res = await app.request('/api/v1/admin/users/00000000-0000-0000-0000-0000000000ff', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'nobody' }),
      })
      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ title: 'NOT_FOUND', detail: 'User not found' })
    })

    it('should reject invalid name format', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'UPPER CASE!' }),
      })
      expect(res.status).toBe(400)
    })

    it('should return 400 for empty update', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(400)
    })

    it.each([true, false])('keeps emailVerified (%s) when the email changes', async (verified) => {
      await db.execute(sql`UPDATE "user" SET "emailVerified" = ${verified} WHERE id = ${targetId}`)
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'moved@example.com' }),
      })
      expect(res.status).toBe(200)

      const { rows } = await db.execute(
        sql`SELECT email, "emailVerified" FROM "user" WHERE id = ${targetId}`
      )
      expect(rows).toEqual([{ email: 'moved@example.com', emailVerified: verified }])
    })

    it('should change the email, lowercased, and audit it', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'Moved@Example.com' }),
      })
      expect(res.status).toBe(200)
      expect((await res.json()).email).toBe('moved@example.com')

      const audit = await db.execute(
        sql`SELECT action, changes FROM audit_log WHERE changes->>'userId' = ${targetId}`
      )
      expect(audit.rows).toEqual([
        {
          action: 'update',
          changes: {
            userId: targetId,
            previousEmail: 'target@example.com',
            email: 'moved@example.com',
            authMethod: 'session',
          },
        },
      ])
    })

    it('should refuse an email another user signs in with, whatever its case', async () => {
      await insertUser('00000000-0000-0000-0000-000000000011', 'existing-user', 'ex@example.com')

      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'EX@example.com' }),
      })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({
        title: 'CONFLICT',
        type: 'https://kukan.dev/problems/user-email-taken',
      })
    })

    it('should not audit an email left as it was', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'target@example.com', displayName: 'Same Address' }),
      })
      expect(res.status).toBe(200)
      const audit = await db.execute(sql`SELECT 1 FROM audit_log`)
      expect(audit.rows).toHaveLength(0)
    })

    it('should return 404 for non-existent user', async () => {
      const res = await app.request('/api/v1/admin/users/00000000-0000-0000-0000-999999999999', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'test' }),
      })
      expect(res.status).toBe(404)
    })
  })

  // ---- DELETE /api/v1/admin/users/:userId ----
  describe('DELETE /api/v1/admin/users/:userId', () => {
    const targetId = '00000000-0000-0000-0000-000000000010'

    beforeEach(async () => {
      await insertUser(targetId, 'target-user', 'target@example.com', 'user')
    })

    it('should reject unauthenticated requests', async () => {
      const res = await unauthApp.request(`/api/v1/admin/users/${targetId}`, {
        method: 'DELETE',
      })
      expect(res.status).toBe(401)
    })

    it('should reject non-sysadmin requests', async () => {
      const res = await nonAdminApp.request(`/api/v1/admin/users/${targetId}`, {
        method: 'DELETE',
      })
      expect(res.status).toBe(403)
    })

    it('should soft-delete user (set state to deleted)', async () => {
      const res = await app.request(`/api/v1/admin/users/${targetId}`, {
        method: 'DELETE',
      })
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.success).toBe(true)

      // Verify state changed
      const result = await db.execute(sql`SELECT state FROM "user" WHERE id = ${targetId}`)
      expect((result.rows[0] as Record<string, unknown>).state).toBe('deleted')
    })

    it('should reject self-deletion', async () => {
      const res = await app.request(`/api/v1/admin/users/${TEST_USER_ID}`, {
        method: 'DELETE',
      })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.title).toBe('VALIDATION_ERROR')
      expect(body.detail).toContain('yourself')
    })

    it('should return 404 for non-existent user', async () => {
      const res = await app.request('/api/v1/admin/users/00000000-0000-0000-0000-999999999999', {
        method: 'DELETE',
      })
      expect(res.status).toBe(404)
    })

    it('should revoke all sessions and API tokens on delete', async () => {
      // Insert a session for target user
      await db.execute(sql`
        INSERT INTO "session" (id, "userId", "expiresAt", token)
        VALUES ('sess-1', ${targetId}, NOW() + INTERVAL '1 day', 'session-token-1')
      `)
      // Insert an API token for target user
      await db.execute(sql`
        INSERT INTO "api_token" (user_id, token_hash, name)
        VALUES (${targetId}, 'hash-1', 'test-token')
      `)

      // Verify they exist before delete
      const sessionsBefore = await db.execute(
        sql`SELECT COUNT(*)::int AS count FROM "session" WHERE "userId" = ${targetId}`
      )
      expect((sessionsBefore.rows[0] as Record<string, unknown>).count).toBe(1)
      const tokensBefore = await db.execute(
        sql`SELECT COUNT(*)::int AS count FROM "api_token" WHERE user_id = ${targetId}`
      )
      expect((tokensBefore.rows[0] as Record<string, unknown>).count).toBe(1)

      // Delete the user
      const res = await app.request(`/api/v1/admin/users/${targetId}`, { method: 'DELETE' })
      expect(res.status).toBe(200)

      // Verify sessions and tokens are gone
      const sessionsAfter = await db.execute(
        sql`SELECT COUNT(*)::int AS count FROM "session" WHERE "userId" = ${targetId}`
      )
      expect((sessionsAfter.rows[0] as Record<string, unknown>).count).toBe(0)
      const tokensAfter = await db.execute(
        sql`SELECT COUNT(*)::int AS count FROM "api_token" WHERE user_id = ${targetId}`
      )
      expect((tokensAfter.rows[0] as Record<string, unknown>).count).toBe(0)
    })
  })

  // ---- POST /api/v1/admin/users/:userId/password ----
  describe('POST /api/v1/admin/users/:userId/password', () => {
    const targetId = '00000000-0000-0000-0000-000000000010'
    const path = `/api/v1/admin/users/${targetId}/password`
    const newPassword = 'harbor-lantern-quiet-42'

    function post(appUnderTest: typeof app, body: unknown, to = path) {
      return appUnderTest.request(to, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    }

    async function storedHash() {
      const result = await db.execute(
        sql`SELECT password FROM account WHERE "userId" = ${targetId} AND "providerId" = 'credential'`
      )
      return (result.rows[0] as { password: string } | undefined)?.password
    }

    beforeEach(async () => {
      await insertUser(targetId, 'target-user', 'target@example.com', 'user')
      await db.execute(sql`
        INSERT INTO account (id, "accountId", "providerId", "userId", password)
        VALUES ('acct-1', ${targetId}, 'credential', ${targetId}, 'old-hash')
      `)
      await db.execute(sql`
        INSERT INTO "session" (id, "userId", "expiresAt", token)
        VALUES ('sess-1', ${targetId}, NOW() + INTERVAL '1 day', 'session-token-1')
      `)
      await db.execute(sql`
        INSERT INTO "api_token" (user_id, token_hash, name)
        VALUES (${targetId}, 'hash-1', 'test-token')
      `)
    })

    it('should reject unauthenticated requests', async () => {
      expect((await post(unauthApp, { newPassword })).status).toBe(401)
    })

    it('should reject non-sysadmin requests', async () => {
      expect((await post(nonAdminApp, { newPassword })).status).toBe(403)
      expect(await storedHash()).toBe('old-hash')
    })

    it('should set the password, revoke sessions and tokens, and audit it without the password', async () => {
      const res = await post(app, { newPassword })
      expect(res.status).toBe(200)

      expect(await verifyPassword({ hash: (await storedHash())!, password: newPassword })).toBe(
        true
      )
      const sessions = await db.execute(sql`SELECT 1 FROM "session" WHERE "userId" = ${targetId}`)
      expect(sessions.rows).toHaveLength(0)
      const tokens = await db.execute(sql`SELECT 1 FROM api_token WHERE user_id = ${targetId}`)
      expect(tokens.rows).toHaveLength(0)
      const audit = await db.execute(sql`SELECT action, changes FROM audit_log`)
      expect(audit.rows).toEqual([
        { action: 'set-password', changes: { userId: targetId, authMethod: 'session' } },
      ])
    })

    it('should refuse a password that is easy to guess from the target', async () => {
      // The integration setup turns scoring off; the production threshold is what is under test.
      // Acceptable against the acting sysadmin's name, so this also shows whose details count
      vi.stubEnv('PASSWORD_MIN_SCORE', String(PASSWORD_MIN_SCORE))
      const res = await post(app, { newPassword: 'target-user-2026-2026' })
      expect(res.status).toBe(400)
      expect((await res.json()).title).toBe('PASSWORD_TOO_WEAK')
      expect(await storedHash()).toBe('old-hash')
    })

    it('should refuse a password that fails the length rule', async () => {
      const res = await post(app, { newPassword: 'short' })
      expect(res.status).toBe(400)
      expect(await storedHash()).toBe('old-hash')
    })

    it("should refuse the sysadmin's own password, which needs the current one", async () => {
      const res = await post(app, { newPassword }, `/api/v1/admin/users/${TEST_USER_ID}/password`)
      expect(res.status).toBe(400)
      expect((await res.json()).title).toBe('VALIDATION_ERROR')
    })

    it('should refuse a user without a password account, changing nothing', async () => {
      await db.execute(sql`DELETE FROM account WHERE "userId" = ${targetId}`)
      const res = await post(app, { newPassword })
      expect(res.status).toBe(400)
      const sessions = await db.execute(sql`SELECT 1 FROM "session" WHERE "userId" = ${targetId}`)
      expect(sessions.rows).toHaveLength(1)
    })

    it('should return 404 for a user that does not exist', async () => {
      const res = await post(
        app,
        { newPassword },
        '/api/v1/admin/users/00000000-0000-0000-0000-0000000000ff/password'
      )
      expect(res.status).toBe(404)
    })

    it('refuses an API token, which the session can', async () => {
      const res = await post(tokenApp, { newPassword })
      expect(res.status).toBe(403)
      expect((await res.json()).detail).toBe(
        'This operation is available only from a signed-in session'
      )
      expect(await storedHash()).toBe('old-hash')
    })
  })

  // ---- Signed in with an API token ----
  describe('signed in with an API token', () => {
    const TARGET_ID = '00000000-0000-0000-0000-0000000000a1'

    async function targetRow() {
      const result = await db.execute(sql`SELECT role, state FROM "user" WHERE id = ${TARGET_ID}`)
      return result.rows[0] as { role: string; state: string } | undefined
    }

    async function expectRefused(res: Response) {
      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.title).toBe('FORBIDDEN')
      expect(body.detail).toBe('This operation is available only from a signed-in session')
    }

    it('still lists users', async () => {
      await insertUser(TARGET_ID, 'listed-user', 'listed@example.com')
      const res = await tokenApp.request('/api/v1/admin/users')
      expect(res.status).toBe(200)
      expect((await tokenApp.request('/api/v1/admin/users/stats')).status).toBe(200)
    })

    it('refuses to create a user, which the session can', async () => {
      const init = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'minted-admin',
          email: 'minted@example.com',
          password: 'harbor-lantern-quiet-42',
          role: 'sysadmin',
        }),
      }
      await expectRefused(await tokenApp.request('/api/v1/admin/users', init))
      expect(mockCreateUser).not.toHaveBeenCalled()

      expect((await app.request('/api/v1/admin/users', init)).status).toBe(201)
    })

    it('refuses to change a role, which the session can', async () => {
      await insertUser(TARGET_ID, 'promoted-user', 'promoted@example.com')
      const init = {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'sysadmin' }),
      }
      await expectRefused(await tokenApp.request(`/api/v1/admin/users/${TARGET_ID}`, init))
      expect((await targetRow())?.role).toBe('user')

      expect((await app.request(`/api/v1/admin/users/${TARGET_ID}`, init)).status).toBe(200)
      expect((await targetRow())?.role).toBe('sysadmin')
    })

    it('refuses to delete a user, which the session can', async () => {
      await insertUser(TARGET_ID, 'deleted-user', 'deleted@example.com')
      const path = `/api/v1/admin/users/${TARGET_ID}`
      await expectRefused(await tokenApp.request(path, { method: 'DELETE' }))
      expect((await targetRow())?.state).toBe('active')

      expect((await app.request(path, { method: 'DELETE' })).status).toBe(200)
      expect((await targetRow())?.state).toBe('deleted')
    })

    it('refuses to restore a user, which the session can', async () => {
      await insertUser(TARGET_ID, 'restored-user', 'restored@example.com', 'user', 'deleted')
      const path = `/api/v1/admin/users/${TARGET_ID}/restore`
      await expectRefused(await tokenApp.request(path, { method: 'POST' }))
      expect((await targetRow())?.state).toBe('deleted')

      expect((await app.request(path, { method: 'POST' })).status).toBe(200)
      expect((await targetRow())?.state).toBe('active')
    })

    it('refuses to purge a user, which the session can', async () => {
      await insertUser(TARGET_ID, 'purged-user', 'purged@example.com', 'user', 'deleted')
      const path = `/api/v1/admin/users/${TARGET_ID}/purge`
      await expectRefused(await tokenApp.request(path, { method: 'POST' }))
      expect(await targetRow()).toBeDefined()

      expect((await app.request(path, { method: 'POST' })).status).toBe(200)
      expect(await targetRow()).toBeUndefined()
    })
  })
})
