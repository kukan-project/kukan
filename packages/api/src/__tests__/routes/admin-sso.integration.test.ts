import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { APIError } from 'better-auth/api'
import { auditLog, ssoProvider } from '@kukan/db'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import { getTestDb, cleanDatabase, closeTestDb, ensureTestUser } from '../test-helpers/test-db'
import type { Auth } from '../../auth/auth'

const db = getTestDb()

const PASSWORD = 'harbor-lantern-quiet-42'
const verifyPassword = vi.fn(async ({ body }: { body: { password: string } }) => {
  if (body.password !== PASSWORD) {
    throw new APIError('BAD_REQUEST', { message: 'Invalid password', code: 'INVALID_PASSWORD' })
  }
  return { status: true }
})
const mockAuth = { api: { verifyPassword } } as unknown as Auth

const app = createTestApp(db, { auth: mockAuth })
const tokenApp = createTestApp(db, {
  user: { ...defaultTestUser, authMethod: 'token' },
  auth: mockAuth,
})
const nonAdminApp = createTestApp(db, {
  user: { id: defaultTestUser.id, email: 'u@example.com', name: 'u', sysadmin: false },
  auth: mockAuth,
})

/** Entered endpoints, so saving needs no IdP to discover */
const IDP = {
  issuer: 'https://idp.example.com/realms/kukan',
  clientId: 'kukan',
  clientSecret: 'top-secret',
  label: 'Example IdP',
  endpoints: {
    authorization: 'https://idp.example.com/auth',
    token: 'https://idp.example.com/token',
    jwks: 'https://idp.example.com/jwks',
  },
}

function put(target: typeof app, body: object) {
  return target.request('/api/v1/admin/sso', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await db.delete(ssoProvider)
  verifyPassword.mockClear()
})

afterAll(async () => {
  await closeTestDb()
})

describe('PUT /api/v1/admin/sso', () => {
  it('saves the IdP with the password entered again, and never returns the secret', async () => {
    const res = await put(app, { ...IDP, currentPassword: PASSWORD })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ issuer: IDP.issuer, label: 'Example IdP', endpointsEntered: true })
    expect(JSON.stringify(body)).not.toContain('top-secret')
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityType, 'sso_provider'))
    expect(JSON.stringify(audit.changes)).not.toContain('top-secret')
  })

  it('turns SSO on in the same save, audited with the rest', async () => {
    const res = await put(app, { ...IDP, enabled: true, currentPassword: PASSWORD })

    expect(await res.json()).toMatchObject({ enabled: true })
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityType, 'sso_provider'))
    expect(audit.changes).toMatchObject({ enabled: true })
  })

  it('refuses a wrong password and saves nothing', async () => {
    const res = await put(app, { ...IDP, currentPassword: 'wrong' })

    expect(res.status).toBe(400)
    expect(await db.select().from(ssoProvider)).toEqual([])
  })

  it('refuses a request without the password', async () => {
    const res = await put(app, IDP)

    expect(res.status).toBe(400)
    expect(verifyPassword).not.toHaveBeenCalled()
  })

  it('refuses an API token', async () => {
    const res = await put(tokenApp, { ...IDP, currentPassword: PASSWORD })

    expect(res.status).toBe(403)
    expect(await db.select().from(ssoProvider)).toEqual([])
  })

  it('refuses a user who is not a sysadmin', async () => {
    const res = await put(nonAdminApp, { ...IDP, currentPassword: PASSWORD })

    expect(res.status).toBe(403)
  })
})

describe('GET /api/v1/admin/sso', () => {
  it('names the callback URI to register at the IdP', async () => {
    await put(app, { ...IDP, currentPassword: PASSWORD })

    const res = await app.request('/api/v1/admin/sso')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(new URL(body.callbackUrl).pathname).toBe('/api/auth/sso/callback')
    expect(body.provider).toMatchObject({ clientId: 'kukan' })
    expect(JSON.stringify(body)).not.toContain('top-secret')
  })
})

describe('DELETE /api/v1/admin/sso', () => {
  it('turns SSO off with the password entered again', async () => {
    await put(app, { ...IDP, currentPassword: PASSWORD })

    const res = await app.request('/api/v1/admin/sso', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: PASSWORD }),
    })

    expect(res.status).toBe(204)
    expect(await db.select().from(ssoProvider)).toEqual([])
  })
})
