/**
 * First-user bootstrap through the real Better Auth sign-up flow (ADR-038), and
 * the sign-up closing behind it (ADR-079).
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { user, auditLog } from '@kukan/db'
import { getTestDb, cleanDatabase, cleanUsers, closeTestDb } from '../test-helpers/test-db'
import { createAuth, type Auth } from '../../auth/auth'
import { resetBootstrapCache } from '../../services/bootstrap'

const db = getTestDb()
const password = 'harbor-lantern-quiet-42'
let auth: Auth

beforeEach(async () => {
  await cleanDatabase()
  await cleanUsers()
  resetBootstrapCache()
  auth = createAuth(db, 'x-forwarded-for')
})

afterAll(async () => {
  await closeTestDb()
})

const signUp = (name: string) =>
  auth.api.signUpEmail({ body: { email: `${name}@example.com`, password, name } })

const CLOSED = { statusCode: 403, body: { code: 'SIGN_UP_CLOSED' } }

describe('first-user bootstrap', () => {
  it('makes the first sign-up the sysadmin and audits it', async () => {
    await signUp('first-user')

    const [first] = await db.select().from(user)
    // Trusted with their address too, for SSO to link them by email (ADR-076 §4)
    expect(first).toMatchObject({ role: 'sysadmin', emailVerified: true })
    const logs = await db.select().from(auditLog).where(eq(auditLog.entityType, 'user'))
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      userId: first.id,
      changes: { userId: first.id, role: 'sysadmin', bootstrap: true },
    })
  })

  it('refuses everyone after them, without a word on the address or the password', async () => {
    await signUp('first-user')
    const hash = vi.spyOn((await auth.$context).password, 'hash')

    await expect(signUp('second-user')).rejects.toMatchObject(CLOSED)
    await expect(signUp('first-user')).rejects.toMatchObject(CLOSED)

    expect(hash).not.toHaveBeenCalled()
    expect(await db.$count(user)).toBe(1)
  })

  it('makes exactly one user of concurrent sign-ups', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => signUp(`race-${i}`))
    )

    const refused = results.filter((r) => r.status === 'rejected')
    expect(refused).toHaveLength(4)
    for (const { reason } of refused) expect(reason).toMatchObject(CLOSED)
    expect(await db.select().from(user)).toMatchObject([{ role: 'sysadmin' }])
  })

  it('stays open when the first sign-up fails halfway', async () => {
    const adapter = (await auth.$context).internalAdapter
    vi.spyOn(adapter, 'linkAccount').mockRejectedValueOnce(new Error('connection lost'))
    await expect(signUp('failed-user')).rejects.toThrow('connection lost')

    await signUp('retry-user')

    expect(await db.select().from(user)).toMatchObject([{ name: 'retry-user', role: 'sysadmin' }])
  })

  it('refuses a name the sign-up form would not send, and creates no user', async () => {
    await expect(signUp('Evil User')).rejects.toMatchObject({
      statusCode: 400,
      body: { code: 'INVALID_USER_NAME' },
    })
    expect(await db.$count(user)).toBe(0)
  })
})
