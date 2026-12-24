import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono, type Context } from 'hono'
import { createLogger, SESSION_COOKIE_NAME } from '@kukan/shared'
import type { Database } from '@kukan/db'
import { ckanTokenAuth, optionalAuth, requireAuth, requireSysadmin } from '../../middleware/auth'
import { errorHandler } from '../../middleware/error-handler'

// Mock ApiTokenService
const mockValidate = vi.fn()
vi.mock('../../services/api-token-service', () => ({
  ApiTokenService: function () {
    return { validate: mockValidate }
  },
}))

// Mock auth object
function createMockAuth(sessionUser: Record<string, unknown> | null = null) {
  return {
    api: {
      getSession: vi
        .fn()
        .mockResolvedValue(sessionUser ? { user: sessionUser, session: { id: 's1' } } : null),
    },
  } as never
}

function createTestApp(middleware: ReturnType<typeof optionalAuth>) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('logger', createLogger({ name: 'test', level: 'silent' }))
    c.set('db', {} as Database) // nothing under test reaches it
    await next()
  })
  app.onError(errorHandler)
  app.use('/test', middleware)
  app.use('/api/3/*', middleware, ckanTokenAuth())
  const whoami = (c: Context) => c.json({ user: c.get('user') ?? null })
  app.get('/test', whoami)
  app.get('/api/3/action/whoami', whoami)
  return app
}

describe('optionalAuth', () => {
  beforeEach(() => {
    mockValidate.mockReset()
  })

  it('should set user from session cookie', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'user@test.com',
      name: 'testuser',
      displayName: 'Test User',
      role: 'user',
      state: 'active',
    })
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=abc123` },
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.user).toEqual({
      id: 'u1',
      email: 'user@test.com',
      name: 'testuser',
      displayName: 'Test User',
      sysadmin: false,
      authMethod: 'session',
      sessionId: 's1',
    })
  })

  it('should set sysadmin true for sysadmin role', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'admin@test.com',
      name: 'admin',
      displayName: null,
      role: 'sysadmin',
      state: 'active',
    })
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=abc123` },
    })

    const body = await res.json()
    expect(body.user.sysadmin).toBe(true)
  })

  it('should skip deleted users even with valid session', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'deleted@test.com',
      name: 'deleted',
      role: 'user',
      state: 'deleted',
    })
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=abc123` },
    })

    const body = await res.json()
    expect(body.user).toBeNull()
  })

  it('should set user from Bearer API token', async () => {
    const auth = createMockAuth(null) // no session
    mockValidate.mockResolvedValue({
      id: 'u2',
      email: 'api@test.com',
      name: 'apiuser',
      displayName: null,
      sysadmin: false,
    })
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer kukan_abc123' },
    })

    const body = await res.json()
    expect(body.user).toEqual({
      id: 'u2',
      email: 'api@test.com',
      name: 'apiuser',
      displayName: null,
      sysadmin: false,
      authMethod: 'token',
    })
  })

  it.each<Record<string, string>>([
    { 'X-KUKAN-API-Key': 'kukan_abc123' },
    // Behind basic auth the Authorization header is the site's, not the token
    { Authorization: 'Basic dXNlcjpwYXNz', 'X-KUKAN-API-Key': 'kukan_abc123' },
  ])('reads the token from X-KUKAN-API-Key on every API (%o)', async (headers) => {
    mockValidate.mockResolvedValue({
      id: 'u2',
      email: 'api@test.com',
      name: 'apiuser',
      displayName: null,
      sysadmin: false,
    })
    const app = createTestApp(optionalAuth(createMockAuth(null)))

    for (const path of ['/test', '/api/3/action/whoami']) {
      const res = await app.request(path, { headers })
      expect((await res.json()).user).toMatchObject({ id: 'u2' })
    }
    expect(mockValidate).toHaveBeenCalledTimes(2)
    expect(mockValidate).toHaveBeenCalledWith('kukan_abc123')
  })

  it('prefers the Bearer token over X-KUKAN-API-Key', async () => {
    mockValidate.mockResolvedValue(null)
    const app = createTestApp(optionalAuth(createMockAuth(null)))

    await app.request('/test', {
      headers: { Authorization: 'Bearer kukan_bearer', 'X-KUKAN-API-Key': 'kukan_header' },
    })

    expect(mockValidate).toHaveBeenCalledTimes(1)
    expect(mockValidate).toHaveBeenCalledWith('kukan_bearer')
  })

  // ckanapi sends the token bare, older CKAN clients in X-CKAN-API-Key. Read by
  // the CKAN-compatible router's own step, so the rest of the API does not take them
  it.each<Record<string, string>>([
    { Authorization: 'kukan_abc123' },
    { 'X-CKAN-API-Key': 'kukan_abc123' },
    // Behind basic auth the Authorization header is the site's, not the token
    { Authorization: 'Basic dXNlcjpwYXNz', 'X-CKAN-API-Key': 'kukan_abc123' },
  ])('reads the token as CKAN clients send it on the CKAN-compatible API (%o)', async (headers) => {
    mockValidate.mockResolvedValue({
      id: 'u2',
      email: 'api@test.com',
      name: 'apiuser',
      displayName: null,
      sysadmin: false,
    })
    const app = createTestApp(optionalAuth(createMockAuth(null)))

    const ckan = await app.request('/api/3/action/whoami', { headers })
    expect((await ckan.json()).user).toMatchObject({ id: 'u2' })
    expect(mockValidate).toHaveBeenCalledWith('kukan_abc123')

    mockValidate.mockClear()
    const rest = await app.request('/test', { headers })
    expect((await rest.json()).user).toBeNull()
    expect(mockValidate).not.toHaveBeenCalled()
  })

  it('should not set user when no credentials provided', async () => {
    const auth = createMockAuth(null)
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test')

    const body = await res.json()
    expect(body.user).toBeNull()
  })

  it('should handle session validation error gracefully', async () => {
    const auth = {
      api: {
        getSession: vi.fn().mockRejectedValue(new Error('session expired')),
      },
    } as never
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=expired` },
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.user).toBeNull()
  })

  it('should handle API token validation error gracefully', async () => {
    const auth = createMockAuth(null)
    mockValidate.mockRejectedValue(new Error('db error'))
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer kukan_invalid' },
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.user).toBeNull()
  })

  it('should check __Secure- prefixed cookie', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'secure@test.com',
      name: 'secure',
      displayName: null,
      role: 'user',
      state: 'active',
    })
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: { cookie: `__Secure-${SESSION_COOKIE_NAME}=abc123` },
    })

    const body = await res.json()
    expect(body.user).not.toBeNull()
    expect(body.user.email).toBe('secure@test.com')
  })

  it('should prefer session cookie over API token', async () => {
    const auth = createMockAuth({
      id: 'session-user',
      email: 'session@test.com',
      name: 'session',
      displayName: null,
      role: 'user',
      state: 'active',
    })
    mockValidate.mockResolvedValue({
      id: 'token-user',
      email: 'token@test.com',
      name: 'token',
      displayName: null,
      sysadmin: false,
    })
    const app = createTestApp(optionalAuth(auth))

    const res = await app.request('/test', {
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=abc123`,
        Authorization: 'Bearer kukan_xyz',
      },
    })

    const body = await res.json()
    expect(body.user.id).toBe('session-user')
  })
})

describe('requireAuth', () => {
  it('should return 401 when not authenticated', async () => {
    const auth = createMockAuth(null)
    const app = createTestApp(requireAuth(auth))

    const res = await app.request('/test')

    expect(res.status).toBe(401)
  })

  it('should allow authenticated users', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'user@test.com',
      name: 'user',
      displayName: null,
      role: 'user',
      state: 'active',
    })
    const app = createTestApp(requireAuth(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=abc123` },
    })

    expect(res.status).toBe(200)
  })
})

describe('requireSysadmin', () => {
  it('should return 403 for non-sysadmin users', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'user@test.com',
      name: 'user',
      displayName: null,
      role: 'user',
      state: 'active',
    })
    const app = createTestApp(requireSysadmin(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=abc123` },
    })

    expect(res.status).toBe(403)
  })

  it('should allow sysadmin users', async () => {
    const auth = createMockAuth({
      id: 'u1',
      email: 'admin@test.com',
      name: 'admin',
      displayName: null,
      role: 'sysadmin',
      state: 'active',
    })
    const app = createTestApp(requireSysadmin(auth))

    const res = await app.request('/test', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=abc123` },
    })

    expect(res.status).toBe(200)
  })

  it('should return 401 when not authenticated', async () => {
    const auth = createMockAuth(null)
    const app = createTestApp(requireSysadmin(auth))

    const res = await app.request('/test')

    expect(res.status).toBe(401)
  })
})
