/**
 * The record of sign-ins (ADR-084), through Better Auth's own handler: what is
 * written, what is not, and that the answers stay as they were.
 * SSO is in sso-sign-in.integration.test.ts, with the test IdP.
 */
import { inspect } from 'node:util'
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { asc, DrizzleQueryError, eq } from 'drizzle-orm'
import { auditLog, session, signInLog, user } from '@kukan/db'
import { EDGE_CLIENT_IP_HEADER } from '@kukan/shared'
import { getTestDb, cleanDatabase, cleanUsers, closeTestDb } from '../test-helpers/test-db'
import { cookieOf, createPasswordUser } from '../test-helpers/auth-user'
import { createAuth, SIGN_IN_RATE_LIMIT, type Auth } from '../../auth/auth'
import { SsoProviderService } from '../../services/sso-provider-service'
import { resetBootstrapCache } from '../../services/bootstrap'

const db = getTestDb()
const TARO = { email: 'taro@example.com', password: 'harbor-lantern-quiet-42', name: 'taro' }
const SITE = 'http://localhost:3000'

let auth: Auth
let taroId: string

beforeEach(async () => {
  await cleanDatabase()
  await cleanUsers()
  resetBootstrapCache()
  auth = createAuth(db, EDGE_CLIENT_IP_HEADER)
  taroId = (await createPasswordUser(auth, TARO)).id
})

afterAll(async () => {
  await closeTestDb()
})

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return auth.handler(
    new Request(`${SITE}/api/auth${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: SITE,
        'user-agent': 'TestBrowser/1.0',
        [EDGE_CLIENT_IP_HEADER]: '198.51.100.7',
        ...headers,
      },
      body: JSON.stringify(body),
    })
  )
}

const signIn = (email: string, password: string, headers?: Record<string, string>) =>
  post('/sign-in/email', { email, password }, headers)

const log = () => db.select().from(signInLog).orderBy(asc(signInLog.id))

describe('sign-in log', () => {
  it('records a sign-in and the sign-out after it, with where they came from', async () => {
    const res = await signIn(TARO.email, TARO.password)
    expect(res.status).toBe(200)
    expect((await post('/sign-out', {}, { cookie: cookieOf(res.headers) })).status).toBe(200)

    const from = { userId: taroId, ipAddress: '198.51.100.7', userAgent: 'TestBrowser/1.0' }
    expect(await log()).toEqual([
      expect.objectContaining({ event: 'sign-in', method: 'password', reason: null, ...from }),
      expect.objectContaining({ event: 'sign-out', method: null, reason: null, ...from }),
    ])
  })

  it('records the first user signing up as a sign-in', async () => {
    await cleanDatabase()
    await cleanUsers()
    resetBootstrapCache()
    expect((await post('/sign-up/email', TARO)).status).toBe(200)

    expect(await log()).toEqual([expect.objectContaining({ event: 'sign-in', method: 'password' })])
  })

  it('tells a wrong password from an unknown address, in the record only', async () => {
    const wrong = await signIn('Taro@Example.com', 'not-the-password-1')
    const unknown = await signIn('correct-horse@example.com', 'not-the-password-1')
    expect([wrong.status, unknown.status]).toEqual([401, 401])
    expect(await wrong.json()).toEqual(await unknown.json())

    const rows = await log()
    expect(rows).toEqual([
      expect.objectContaining({
        event: 'sign-in-failed',
        method: 'password',
        reason: 'wrong-password',
        userId: taroId,
      }),
      expect.objectContaining({
        event: 'sign-in-failed',
        method: 'password',
        reason: 'unknown-user',
        userId: null,
      }),
    ])
    // People type a password into the address field
    expect(JSON.stringify(rows)).not.toContain('correct-horse')
  })

  it('records an inactive user refused with the right password', async () => {
    await db.update(user).set({ state: 'deleted' }).where(eq(user.id, taroId))
    expect((await signIn(TARO.email, TARO.password)).status).toBe(403)

    expect(await log()).toEqual([
      expect.objectContaining({ event: 'sign-in-failed', reason: 'inactive', userId: taroId }),
    ])
  })

  it('names the user refused where only sysadmins sign in by password', async () => {
    const providers = new SsoProviderService(db)
    vi.spyOn(providers, 'passwordSysadminOnly').mockResolvedValue(true)
    auth = createAuth(db, EDGE_CLIENT_IP_HEADER, providers)
    expect((await signIn(TARO.email, TARO.password)).status).toBe(401)
    expect((await signIn('nobody@example.com', TARO.password)).status).toBe(401)

    expect(await log()).toEqual([
      expect.objectContaining({ reason: 'password-not-allowed', userId: taroId }),
      expect.objectContaining({ reason: 'unknown-user', userId: null }),
    ])
  })

  it('asks the database as often for a sysadmin as for anyone it refuses', async () => {
    const providers = new SsoProviderService(db)
    vi.spyOn(providers, 'passwordSysadminOnly').mockResolvedValue(true)
    auth = createAuth(db, EDGE_CLIENT_IP_HEADER, providers)
    await createPasswordUser(auth, { ...TARO, email: 'root@example.com', name: 'root' })
    await db.update(user).set({ role: 'sysadmin' }).where(eq(user.email, 'root@example.com'))

    const select = vi.spyOn(db, 'select')
    const counts = []
    for (const email of ['root@example.com', TARO.email, 'nobody@example.com']) {
      select.mockClear()
      expect((await signIn(email, 'not-the-password-1')).status).toBe(401)
      counts.push(select.mock.calls.length)
    }
    select.mockRestore()

    expect(new Set(counts).size).toBe(1)
    expect((await log()).map((row) => row.reason)).toEqual([
      'wrong-password',
      'password-not-allowed',
      'unknown-user',
    ])
  })

  it('leaves out malformed requests, those over the rate limit, and other session changes', async () => {
    expect((await signIn('not-an-address', TARO.password)).status).toBe(400)
    expect(await log()).toEqual([])

    // A password change re-creates the session
    const cookie = cookieOf((await signIn(TARO.email, TARO.password)).headers)
    const changed = await post(
      '/change-password',
      {
        currentPassword: TARO.password,
        newPassword: 'orchard-violet-thunder-91',
        revokeOtherSessions: true,
      },
      { cookie }
    )
    expect(changed.status).toBe(200)
    expect(await log()).toHaveLength(1)
    // It is a change, so the audit log's (ADR-085); a refused one is nobody's
    const refused = await post(
      '/change-password',
      { currentPassword: 'not-the-password-1', newPassword: 'meadow-copper-lattice-58' },
      { cookie: cookieOf(changed.headers) }
    )
    expect(refused.status).toBe(400)
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, 'change-password'))
    ).toMatchObject([
      { entityType: 'user', userId: taroId, changes: { userId: taroId, authMethod: 'session' } },
    ])

    // Signing out with no session, and with one already expired
    await post('/sign-out', {})
    await db.update(session).set({ expiresAt: new Date(Date.now() - 1000) })
    await post('/sign-out', {}, { cookie: cookieOf(changed.headers) })
    expect(await log()).toHaveLength(1)

    const elsewhere = { [EDGE_CLIENT_IP_HEADER]: '203.0.113.9' }
    for (let i = 0; i <= SIGN_IN_RATE_LIMIT.max; i++) {
      await signIn('nobody@example.com', 'not-the-password-1', elsewhere)
    }
    const fromThere = (await log()).filter((row) => row.ipAddress === '203.0.113.9')
    expect(fromThere).toHaveLength(SIGN_IN_RATE_LIMIT.max)
  })

  it('cuts a long user agent, and keeps the record when the user is purged', async () => {
    await signIn(TARO.email, TARO.password, { 'user-agent': 'x'.repeat(5000) })
    await db.delete(user).where(eq(user.id, taroId))

    const [row] = await log()
    expect(row.userAgent).toHaveLength(512)
    expect(row.userId).toBeNull()
  })

  it('signs in, and refuses, all the same when the record cannot be written', async () => {
    const insert = db.insert.bind(db)
    const spy = vi.spyOn(db, 'insert').mockImplementation((table) => {
      if ((table as unknown) === signInLog) {
        throw new DrizzleQueryError('insert', [TARO.email], new Error('no room'))
      }
      return insert(table)
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await signIn(TARO.email, TARO.password)).status).toBe(200)
      expect((await signIn(TARO.email, 'not-the-password-1')).status).toBe(401)
      expect(errors).toHaveBeenCalledTimes(2)
      const logged = inspect(errors.mock.calls)
      expect(logged).toContain('no room')
      expect(logged).not.toContain(TARO.email)
    } finally {
      spy.mockRestore()
      errors.mockRestore()
    }
    expect(await log()).toEqual([])
  })
})
