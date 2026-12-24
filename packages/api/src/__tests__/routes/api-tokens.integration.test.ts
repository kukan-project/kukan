import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { Client } from 'pg'
import { apiToken, session } from '@kukan/db'
import { createLogger } from '@kukan/shared'
import { createAuth, type Auth } from '../../auth/auth'
import { errorHandler } from '../../middleware/error-handler'
import { optionalAuth } from '../../middleware/auth'
import { apiTokensRouter } from '../../routes/api-tokens'
import { ApiTokenService } from '../../services/api-token-service'
import { UserService } from '../../services/user-service'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import {
  getTestDb,
  cleanDatabase,
  cleanUsers,
  closeTestDb,
  ensureTestSession,
  ensureTestUser,
  getTestDatabaseUrl,
  TEST_USER_ID,
  waitForBlocked,
} from '../test-helpers/test-db'

const db = getTestDb()
const app = createTestApp(db)
const unauthApp = createTestApp(db, { user: null })
const tokenApp = createTestApp(db, { user: { ...defaultTestUser, authMethod: 'token' } })

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await ensureTestSession()
})

afterAll(async () => {
  await closeTestDb()
})

describe('API Tokens API', () => {
  describe('POST /api/v1/api-tokens', () => {
    it('should create a token and return it', async () => {
      const res = await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'CI Token' }),
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      expect(body.token).toBeDefined()
      expect(body.token).toMatch(/^kukan_/)
      expect(body.id).toBeDefined()
    })

    it('should create a token with expiration', async () => {
      const res = await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Expiring', expiresInDays: 30 }),
      })
      expect(res.status).toBe(201)

      const body = await res.json()
      expect(body.token).toBeDefined()
    })

    it('should create a token without name', async () => {
      const res = await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(201)
    })

    it('should return 401 for unauthenticated request', async () => {
      const res = await unauthApp.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test' }),
      })
      expect(res.status).toBe(401)
    })
  })

  describe('GET /api/v1/api-tokens', () => {
    it('should return empty list initially', async () => {
      const res = await app.request('/api/v1/api-tokens')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.items).toEqual([])
    })

    it('should list created tokens', async () => {
      // Create two tokens
      await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Token A' }),
      })
      await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Token B' }),
      })

      const res = await app.request('/api/v1/api-tokens')
      expect(res.status).toBe(200)

      const body = await res.json()
      expect(body.items).toHaveLength(2)
      // Token values should NOT be returned in list
      expect(body.items[0].token).toBeUndefined()
    })

    it('should return 401 for unauthenticated request', async () => {
      const res = await unauthApp.request('/api/v1/api-tokens')
      expect(res.status).toBe(401)
    })
  })

  describe('DELETE /api/v1/api-tokens/:id', () => {
    it('should revoke a token', async () => {
      // Create a token
      const createRes = await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'To Delete' }),
      })
      const { id } = await createRes.json()

      // Delete it
      const deleteRes = await app.request(`/api/v1/api-tokens/${id}`, {
        method: 'DELETE',
      })
      expect(deleteRes.status).toBe(200)

      // Verify it's gone
      const listRes = await app.request('/api/v1/api-tokens')
      const body = await listRes.json()
      expect(body.items).toHaveLength(0)
    })

    it('should return 404 for non-existent token', async () => {
      const res = await app.request('/api/v1/api-tokens/00000000-0000-0000-0000-000000000099', {
        method: 'DELETE',
      })
      expect(res.status).toBe(404)
    })

    it('should return 401 for unauthenticated request', async () => {
      const res = await unauthApp.request(
        '/api/v1/api-tokens/00000000-0000-0000-0000-000000000099',
        {
          method: 'DELETE',
        }
      )
      expect(res.status).toBe(401)
    })
  })

  describe('signed in with an API token', () => {
    it('should refuse to create, list or revoke tokens', async () => {
      const create = await tokenApp.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Minted with a token' }),
      })
      expect(create.status).toBe(403)

      const created = await app.request('/api/v1/api-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'From the session' }),
      })
      const { id } = await created.json()

      expect((await tokenApp.request('/api/v1/api-tokens')).status).toBe(403)
      const revoke = await tokenApp.request(`/api/v1/api-tokens/${id}`, { method: 'DELETE' })
      expect(revoke.status).toBe(403)

      const list = await (await app.request('/api/v1/api-tokens')).json()
      expect(list.items).toHaveLength(1)
    })
  })

  describe('when the password is reset while a token is being issued', () => {
    let auth: Auth
    let userId: string
    let cookie: string

    beforeEach(async () => {
      await cleanUsers()
      await ensureTestUser()
      auth = createAuth(db, 'x-forwarded-for')
      const { headers, response } = await auth.api.signUpEmail({
        body: { email: 'taro@example.com', password: 'harbor-lantern-quiet-42', name: 'taro' },
        returnHeaders: true,
      })
      userId = response.user.id
      cookie = headers.getSetCookie()[0].split(';')[0]
    })

    const resetPassword = () =>
      new UserService(db).setPassword(userId, 'meadow-copper-signal-77', async (p) => p, {
        id: TEST_USER_ID,
        authMethod: 'session',
      })

    /** Issues a token as app.ts wires it: the session first, then the body */
    function issue(body: ReadableStream<Uint8Array>) {
      const sessionApp = new Hono()
      sessionApp.onError(errorHandler)
      sessionApp.use('*', async (c, next) => {
        c.set('db', db)
        c.set('logger', createLogger({ name: 'test', level: 'silent' }))
        await next()
      })
      sessionApp.use('*', optionalAuth(auth))
      sessionApp.route('/api-tokens', apiTokensRouter)
      return sessionApp.request('/api-tokens', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit)
    }

    /** A body that `before` runs ahead of, once the route reads it */
    const bodyAfter = (before: () => Promise<void>) =>
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await before()
            controller.enqueue(new TextEncoder().encode('{"name":"late"}'))
            controller.close()
          },
        },
        { highWaterMark: 0 }
      )

    it('issues to a session still there when the body arrives', async () => {
      expect((await issue(bodyAfter(async () => {}))).status).toBe(201)
    })

    it('refuses a session revoked before the token is written', async () => {
      const res = await issue(bodyAfter(resetPassword))

      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ title: 'UNAUTHORIZED' })
      expect(await db.select().from(apiToken).where(eq(apiToken.userId, userId))).toEqual([])
    })

    it('deletes a token written just before the revocation', async () => {
      const [{ id: sessionId }] = await db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, userId))
      // Outside the pool, whose two connections are the ones being waited for
      const blocker = new Client({ connectionString: getTestDatabaseUrl() })
      await blocker.connect()

      const pending: Promise<unknown>[] = []
      try {
        // Holds the issue at its audit row: the token inserted, not committed
        await blocker.query('BEGIN')
        await blocker.query('LOCK TABLE audit_log IN EXCLUSIVE MODE')
        const actor = { id: userId, authMethod: 'session' as const }
        pending.push(new ApiTokenService(db).create(actor, sessionId, { name: 'early' }))
        await waitForBlocked(blocker, 1)
        pending.push(resetPassword())
        await waitForBlocked(blocker, 2)
      } finally {
        await blocker.end()
      }
      await Promise.all(pending)

      expect(await db.select().from(apiToken).where(eq(apiToken.userId, userId))).toEqual([])
    })
  })
})
