/**
 * Sign-in through the site's OIDC IdP (ADR-076), against a test IdP that issues
 * whatever claims each case needs. The IdP is saved as the admin screens save
 * it, so these pin that the plugin signs in with a row KUKAN wrote. The flow
 * runs as a browser would: start the sign-in, follow the IdP's redirect, and
 * come back to the callback with the cookies the start set.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { OAuth2Server } from 'oauth2-mock-server'
import {
  account,
  apiToken,
  auditLog,
  session,
  ssoLinkReservation,
  ssoProvider,
  user,
} from '@kukan/db'
import { PASSWORD_MAX_LENGTH } from '@kukan/shared'
import {
  getTestDb,
  cleanDatabase,
  cleanUsers,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { createAuth, type Auth } from '../../auth/auth'
import { authAwareDb } from '../../auth/auth-transaction'
import { SsoProviderService, type SsoProviderInput } from '../../services/sso-provider-service'
import { SsoLinkService } from '../../services/sso-link-service'
import { resetBootstrapCache } from '../../services/bootstrap'

const db = getTestDb()
const idp = new OAuth2Server()
const SITE = 'http://localhost:3000'

let auth: Auth
let providers: SsoProviderService
let providerId: string
const ADMIN = { id: TEST_USER_ID, authMethod: 'session' as const }

/** The claims the test IdP puts in the next ID token and UserInfo answer. */
let claims: Record<string, unknown>
/** Claims the ID token has and UserInfo does not, as with Entra ID's upn */
let idTokenOnly: Record<string, unknown>

beforeAll(async () => {
  await idp.issuer.keys.generate('RS256')
  await idp.start(0, 'localhost')
  // UserInfo and the ID token must name the same subject, or the plugin refuses
  idp.service.on('beforeTokenSigning', (token) => Object.assign(token.payload, claims, idTokenOnly))
  idp.service.on('beforeUserinfo', (response) => {
    response.body = { ...claims }
  })
})

beforeEach(async () => {
  await cleanDatabase()
  await cleanUsers()
  resetBootstrapCache()
  claims = { sub: 'entra-sub-1', email: 'taro.yamada@example.org', name: 'Taro Yamada' }
  idTokenOnly = {}
  providers = new SsoProviderService(authAwareDb(db))
  auth = createAuth(db, 'x-forwarded-for', providers)
  // Saved by the sysadmin, who is then the only user: bootstrap is over
  await ensureTestUser()
  providerId = (await providers.save(input(), ADMIN)).providerId
})

afterAll(async () => {
  await idp.stop()
  await closeTestDb()
})

function input(overrides: Partial<SsoProviderInput> = {}): SsoProviderInput {
  return {
    issuer: idp.issuer.url!,
    clientId: 'kukan',
    clientSecret: 'secret',
    label: 'Test IdP',
    enabled: true,
    ...overrides,
  }
}

/** Where the callback sends the browser, and the cookies it sets. */
async function signInWithSso(): Promise<{ location: string; cookies: string[] }> {
  const start = await auth.handler(
    new Request(`${SITE}/api/auth/sign-in/sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: SITE },
      body: JSON.stringify({
        providerId,
        callbackURL: `${SITE}/dashboard`,
        errorCallbackURL: `${SITE}/auth/sign-in`,
      }),
    })
  )
  expect(start.status).toBe(200)
  const { url } = (await start.json()) as { url: string }
  const startCookies = start.headers.getSetCookie().map((c) => c.split(';')[0])

  // The test IdP signs in whoever asks and redirects straight back
  const authorize = await fetch(url, { redirect: 'manual' })
  const callback = authorize.headers.get('location')!
  // The shared callback, the same whatever the provider ID (ADR-076 §1)
  expect(new URL(callback).pathname).toBe('/api/auth/sso/callback')

  const res = await auth.handler(
    new Request(callback, { headers: { cookie: startCookies.join('; ') } })
  )
  expect(res.status).toBe(302)
  return { location: res.headers.get('location')!, cookies: res.headers.getSetCookie() }
}

async function userByEmail(email: string) {
  const [row] = await db.select().from(user).where(eq(user.email, email))
  return row
}

describe('the first SSO sign-in', () => {
  it('creates the user with a slug name and the IdP name as display name', async () => {
    const { location, cookies } = await signInWithSso()

    expect(location).toBe(`${SITE}/dashboard`)
    expect(cookies.some((c) => c.includes('session_token'))).toBe(true)
    const created = await userByEmail('taro.yamada@example.org')
    expect(created).toMatchObject({
      name: 'taro.yamada',
      displayName: 'Taro Yamada',
      role: 'user',
      state: 'active',
    })
  })

  it('numbers the name when another user has it', async () => {
    await auth.api.signUpEmail({
      body: {
        email: 'other@example.com',
        password: 'harbor-lantern-quiet-42',
        name: 'taro.yamada',
      },
    })

    await signInWithSso()

    expect((await userByEmail('taro.yamada@example.org')).name).toBe('taro.yamada-2')
  })

  it('signs the same subject in as the same user the next time', async () => {
    await signInWithSso()
    const first = await userByEmail('taro.yamada@example.org')

    const { location } = await signInWithSso()

    expect(location).toBe(`${SITE}/dashboard`)
    const users = await db.select().from(user).where(eq(user.email, 'taro.yamada@example.org'))
    expect(users.map((u) => u.id)).toEqual([first.id])
  })
})

describe('an Entra ID user with no email attribute', () => {
  const ENTRA = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0'
  const UPN = 'taro.yamada@example.org'

  /** The test IdP, answering as the tenant whose issuer this is */
  async function saveAs(issuer: string, overrides: Partial<SsoProviderInput> = {}) {
    const url = idp.issuer.url!
    const endpoints = {
      authorization: `${url}/authorize`,
      token: `${url}/token`,
      jwks: `${url}/jwks`,
    }
    providerId = (await providers.save(input({ issuer, endpoints, ...overrides }), ADMIN))
      .providerId
    idTokenOnly = { iss: issuer, upn: 'Taro.Yamada@example.org' }
  }

  beforeEach(async () => {
    claims = { sub: 'entra-sub-1', name: 'Taro Yamada' }
    await saveAs(ENTRA)
  })

  it('is created with the UPN, which counts as verified', async () => {
    expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
    expect(await userByEmail(UPN)).toMatchObject({
      name: 'taro.yamada',
      displayName: 'Taro Yamada',
      emailVerified: true,
    })
  })

  it('keeps the address once the email attribute is filled in', async () => {
    await signInWithSso()
    claims.email = 'taro@example.com'

    expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
    expect(await userByEmail(UPN)).toBeDefined()
    expect(await userByEmail('taro@example.com')).toBeUndefined()
  })

  it('takes the email over the UPN, unverified unless xms_edov says so', async () => {
    claims.email = 'taro@example.com'

    await signInWithSso()

    expect(await userByEmail(UPN)).toBeUndefined()
    expect(await userByEmail('taro@example.com')).toMatchObject({ emailVerified: false })
  })

  describe('and a local user with that address', () => {
    let localId: string
    beforeEach(async () => {
      await auth.api.signUpEmail({
        body: { email: UPN, password: 'harbor-lantern-quiet-42', name: 'local-taro' },
      })
      localId = (await userByEmail(UPN)).id
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, localId))
    })
    const links = () => db.select().from(account).where(eq(account.providerId, providerId))

    it('is linked where the domain is listed', async () => {
      await saveAs(ENTRA, { linkDomains: ['example.org'] })

      expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
      expect(await links()).toMatchObject([{ userId: localId }])
    })

    it('is refused where it is not', async () => {
      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
      expect(await links()).toEqual([])
    })

    it('is refused when an unverified email claim says the same as the UPN', async () => {
      await saveAs(ENTRA, { linkDomains: ['example.org'] })
      claims.email = UPN

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
      expect(await links()).toEqual([])
    })

    it('is linked by a reservation', async () => {
      await new SsoLinkService(db, providers).reserve(localId, UPN, ADMIN)

      expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
      expect(await links()).toMatchObject([{ userId: localId }])
    })
  })

  it('does not stand in for another claim the sysadmin chose', async () => {
    await saveAs(ENTRA, { emailClaim: 'mail' })

    const { location } = await signInWithSso()

    expect(new URL(location).searchParams.get('error_description')).toBe('missing_user_info')
  })

  it.each([
    ['another IdP', 'https://idp.example.org/realms/kukan', 'taro.yamada@example.org'],
    ['a guest', ENTRA, 'taro_example.com#EXT#@example.onmicrosoft.com'],
  ])('does not take the upn of %s', async (_, issuer, upn) => {
    await saveAs(issuer)
    idTokenOnly.upn = upn

    const { location } = await signInWithSso()

    expect(new URL(location).searchParams.get('error_description')).toBe('missing_user_info')
  })
})

describe('an SSO sign-in that is refused', () => {
  it('does not link to a local user with the same email', async () => {
    await auth.api.signUpEmail({
      body: {
        email: 'taro.yamada@example.org',
        password: 'harbor-lantern-quiet-42',
        name: 'local-taro',
      },
    })

    const { location, cookies } = await signInWithSso()

    expect(new URL(location).pathname).toBe('/auth/sign-in')
    expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
    expect(cookies.some((c) => c.includes('session_token=') && !c.includes('Max-Age=0'))).toBe(
      false
    )
    expect((await userByEmail('taro.yamada@example.org')).name).toBe('local-taro')
  })

  it('is refused while SSO is turned off, though the button would be gone', async () => {
    await providers.save(input({ clientSecret: undefined, enabled: false }), ADMIN)

    const start = await auth.handler(
      new Request(`${SITE}/api/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({ providerId, callbackURL: `${SITE}/dashboard` }),
      })
    )

    expect(start.status).toBe(403)
    expect(await start.json()).toMatchObject({ code: 'SSO_DISABLED' })
    expect(await providers.signIn()).toBeNull()
  })

  it('creates no user while bootstrap is pending', async () => {
    await db.delete(auditLog)
    await cleanUsers()
    resetBootstrapCache()

    const { location } = await signInWithSso()

    expect(new URL(location).searchParams.get('error')).toBe('SSO_BOOTSTRAP_PENDING')
    expect(await db.select().from(user)).toEqual([])
  })
})

describe('saving the IdP', () => {
  it('keeps the provider ID and the links for a new secret or label', async () => {
    await signInWithSso()

    const saved = await providers.save(input({ clientSecret: undefined, label: 'Renamed' }), ADMIN)

    expect(saved).toMatchObject({ providerId, label: 'Renamed' })
    expect(await db.select().from(account).where(eq(account.providerId, providerId))).toHaveLength(
      1
    )
    // The secret it kept still signs in
    const { location } = await signInWithSso()
    expect(location).toBe(`${SITE}/dashboard`)
  })

  it('gives a new client ID a new provider ID and drops the old links', async () => {
    await signInWithSso()

    const saved = await providers.save(input({ clientId: 'kukan-2', clientSecret: 's2' }), ADMIN)

    expect(saved.providerId).not.toBe(providerId)
    expect(await db.select().from(ssoProvider)).toHaveLength(1)
    // No foreign key would have taken them with the row
    expect(await db.select().from(account).where(eq(account.providerId, providerId))).toEqual([])
  })

  it('asks for a secret for a new app registration', async () => {
    await expect(
      providers.save(input({ clientId: 'kukan-2', clientSecret: undefined }), ADMIN)
    ).rejects.toThrow('client secret is required')
  })

  it('never shows or audits the secret', async () => {
    const view = await providers.get()
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityType, 'sso_provider'))

    expect(JSON.stringify(view)).not.toContain('secret"')
    expect(JSON.stringify(audits)).not.toContain('"secret"')
    expect(audits[0].changes).toMatchObject({ clientSecretChanged: true })
  })

  it('shows the discovered endpoints but trusts only the issuer', async () => {
    const view = await providers.get()

    expect(view?.endpointsEntered).toBe(false)
    expect(view?.endpoints.token).toBe(`${idp.issuer.url}/token`)
    expect(await providers.origins()).toEqual([new URL(idp.issuer.url!).origin])
  })

  it('reads the claims from the ID token unless told to use UserInfo', async () => {
    claims = { sub: 'entra-sub-1', name: 'Taro Yamada' }
    idTokenOnly = { upn: 'taro.yamada@example.org' }
    await providers.save(input({ clientSecret: undefined, emailClaim: 'upn' }), ADMIN)

    expect(await providers.get()).toMatchObject({ claimsFromUserInfo: false })
    expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)

    await providers.save(
      input({ clientSecret: undefined, emailClaim: 'upn', claimsFromUserInfo: true }),
      ADMIN
    )
    const view = await providers.get()
    expect(view).toMatchObject({ claimsFromUserInfo: true })
    expect(view?.endpoints.userInfo).toBe(`${idp.issuer.url}/userinfo`)
    const { location } = await signInWithSso()
    expect(new URL(location).searchParams.get('error_description')).toBe('missing_user_info')
  })

  it('saves with the stored endpoints while the IdP is down', async () => {
    const issuer = idp.issuer.url!
    const port = Number(new URL(issuer).port)
    await idp.stop()
    try {
      const saved = await providers.save(
        input({ issuer, clientSecret: undefined, enabled: false }),
        ADMIN
      )
      expect(saved).toMatchObject({ providerId, enabled: false })
      expect(saved.endpoints.token).toBe(`${issuer}/token`)
      // A new IdP has nothing stored to fall back on
      await expect(
        providers.save(input({ issuer, clientId: 'kukan-2', clientSecret: 's2' }), ADMIN)
      ).rejects.toThrow('Discovery failed')
    } finally {
      await idp.start(port, 'localhost')
    }
  })

  it('trusts the endpoints entered for a closed network', async () => {
    await providers.save(
      input({
        endpoints: {
          authorization: 'https://idp.internal/auth',
          token: 'https://idp.internal/token',
          jwks: 'https://keys.internal/jwks',
        },
      }),
      ADMIN
    )

    expect(await providers.origins()).toEqual([
      new URL(idp.issuer.url!).origin,
      'https://idp.internal',
      'https://keys.internal',
    ])
  })

  it('saves an IdP turned off unless asked', async () => {
    await providers.remove(ADMIN)
    const { enabled: _enabled, ...rest } = input()

    expect((await providers.save(rest, ADMIN)).enabled).toBe(false)
    expect(await providers.signIn()).toBeNull()
  })

  it('removes the IdP and its links', async () => {
    await signInWithSso()

    expect(await providers.remove(ADMIN)).toBe(true)

    expect(await providers.signIn()).toBeNull()
    expect(await db.select().from(account).where(eq(account.providerId, providerId))).toEqual([])
  })
})

describe('password sign-in for sysadmins only', () => {
  const PASSWORD = 'harbor-lantern-quiet-42'

  async function passwordUser(email: string, name: string, role = 'user') {
    await auth.api.signUpEmail({ body: { email, password: PASSWORD, name } })
    await db.update(user).set({ role }).where(eq(user.email, email))
  }

  function signInEmail(email: string, overrides: Record<string, unknown> = {}) {
    return auth.handler(
      new Request(`${SITE}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({ email, password: PASSWORD, ...overrides }),
      })
    )
  }

  beforeEach(async () => {
    await passwordUser('admin@example.org', 'local-admin', 'sysadmin')
    await passwordUser('hanako@example.org', 'hanako')
    await providers.save(input({ clientSecret: undefined, passwordSysadminOnly: true }), ADMIN)
  })

  it('refuses anyone but a sysadmin, as a wrong password would', async () => {
    const refused = await signInEmail('hanako@example.org')
    const unknown = await signInEmail('nobody@example.org')

    expect(refused.status).toBe(401)
    expect(await refused.json()).toEqual(await unknown.json())
    expect((await signInEmail('admin@example.org')).status).toBe(200)
  })

  it('spends the password hash on whoever it refuses', async () => {
    const hash = vi.spyOn((await auth.$context).password, 'hash')

    expect((await signInEmail('hanako@example.org')).status).toBe(401)
    expect(hash).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a wrong password', { password: 'not-the-password' }, 401],
    ['an over-long password', { password: 'a'.repeat(PASSWORD_MAX_LENGTH + 1) }, 400],
    ['a malformed request', { rememberMe: 'yes' }, 400],
  ])('answers %s alike, sysadmin or not', async (_, overrides, status) => {
    const answers = await Promise.all(
      ['admin@example.org', 'hanako@example.org'].map((email) => signInEmail(email, overrides))
    )

    expect(answers.map((res) => res.status)).toEqual([status, status])
    expect(await answers[1].json()).toEqual(await answers[0].json())
  })

  it('lets everyone back in once SSO is turned off', async () => {
    await providers.save(
      input({ clientSecret: undefined, enabled: false, passwordSysadminOnly: true }),
      ADMIN
    )

    expect((await signInEmail('hanako@example.org')).status).toBe(200)
  })
})

describe('linking an SSO sign-in to a local user', () => {
  const PASSWORD = 'harbor-lantern-quiet-42'
  const EMAIL = 'taro.yamada@example.org'
  let links: SsoLinkService
  let localId: string

  /** A local user with a password, a session and an API token, as one who has been using KUKAN */
  async function localUser(overrides: { emailVerified?: boolean; role?: string } = {}) {
    await auth.api.signUpEmail({ body: { email: EMAIL, password: PASSWORD, name: 'local-taro' } })
    const { id } = await userByEmail(EMAIL)
    await db
      .update(user)
      .set({ emailVerified: overrides.emailVerified ?? false, role: overrides.role ?? 'user' })
      .where(eq(user.id, id))
    await auth.api.signInEmail({ body: { email: EMAIL, password: PASSWORD } })
    await db.insert(apiToken).values({ userId: id, name: 't', tokenHash: 'h' })
    return id
  }

  async function linkedTo(userId: string) {
    return db
      .select()
      .from(account)
      .where(eq(account.userId, userId))
      .then((rows) => rows.filter((a) => a.providerId === providerId))
  }

  beforeEach(async () => {
    links = new SsoLinkService(db, providers)
    await providers.save(input({ clientSecret: undefined, linkDomains: ['example.org'] }), ADMIN)
  })

  describe('by email', () => {
    it('links a verified address in a listed domain to the same local user', async () => {
      localId = await localUser({ emailVerified: true })
      claims.email_verified = true

      const { location } = await signInWithSso()

      expect(location).toBe(`${SITE}/dashboard`)
      expect(await linkedTo(localId)).toHaveLength(1)
      // Linking keeps the password and the KUKAN name
      expect((await userByEmail(EMAIL)).name).toBe('local-taro')
      const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'sso-link'))
      expect(audits[0].changes).toMatchObject({ userId: localId, by: 'email' })
    })

    it("does not link a self-registered user, whose address may be someone else's", async () => {
      localId = await localUser()
      claims.email_verified = true

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
      expect(await linkedTo(localId)).toEqual([])
      // Nothing ended: a reservation decides that
      const left = await db.select().from(account).where(eq(account.userId, localId))
      expect(left.map((a) => a.providerId)).toEqual(['credential'])
      expect(await db.select().from(apiToken).where(eq(apiToken.userId, localId))).toHaveLength(1)
    })

    it("drops a password sign-in's session when a link ended its password meanwhile", async () => {
      localId = await localUser()
      const before = await db.select().from(session).where(eq(session.userId, localId))
      const adapter = (await auth.$context).internalAdapter
      const createSession = adapter.createSession
      // The link lands between the password check and the session
      const spy = vi.spyOn(adapter, 'createSession').mockImplementationOnce(async (...args) => {
        await db
          .delete(account)
          .where(and(eq(account.userId, localId), eq(account.providerId, 'credential')))
        return createSession.apply(adapter, args)
      })

      await expect(
        auth.api.signInEmail({ body: { email: EMAIL, password: PASSWORD } })
      ).rejects.toThrow()

      spy.mockRestore()
      expect(await db.select().from(session).where(eq(session.userId, localId))).toEqual(before)
    })

    it("drops a password change's session when a link ended the password meanwhile", async () => {
      localId = await localUser()
      const { headers } = await auth.api.signInEmail({
        body: { email: EMAIL, password: PASSWORD },
        returnHeaders: true,
      })
      const cookie = headers.getSetCookie().map((c) => c.split(';')[0])
      const adapter = (await auth.$context).internalAdapter
      const deleteUserSessions = adapter.deleteUserSessions
      // The link lands between the password check and the writes
      const spy = vi.spyOn(adapter, 'deleteUserSessions').mockImplementationOnce(async (id) => {
        await db.delete(account).where(eq(account.userId, localId))
        await db.delete(session).where(eq(session.userId, localId))
        return deleteUserSessions.call(adapter, id)
      })

      const res = await auth.handler(
        new Request(`${SITE}/api/auth/change-password`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: SITE, cookie: cookie.join('; ') },
          body: JSON.stringify({
            currentPassword: PASSWORD,
            newPassword: 'meadow-copper-signal-77',
            revokeOtherSessions: true,
          }),
        })
      )

      expect(spy).toHaveBeenCalledOnce()
      spy.mockRestore()
      expect(res.status).toBe(401)
      expect(await db.select().from(session).where(eq(session.userId, localId))).toEqual([])
    })

    it("takes Entra ID's xms_edov as the IdP's word", async () => {
      localId = await localUser({ emailVerified: true })
      claims.xms_edov = '1'

      expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
      expect(await linkedTo(localId)).toHaveLength(1)
    })

    it.each([
      ['the IdP has not verified the address', { idp: false, domains: ['example.org'] }],
      ['the domain is not listed', { idp: true, domains: ['example.com'] }],
    ])('refuses when %s', async (_, c) => {
      localId = await localUser({ emailVerified: true })
      if (c.idp) claims.email_verified = true
      await providers.save(input({ clientSecret: undefined, linkDomains: c.domains }), ADMIN)

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
      expect(await linkedTo(localId)).toEqual([])
    })

    it.each([
      ['idp-unverified', { idp: false, domains: ['example.org'], local: true, auto: null }],
      [
        'domain-not-listed',
        { idp: true, domains: ['example.com'], local: true, auto: 'domain-not-listed' },
      ],
      [
        'local-unverified',
        { idp: true, domains: ['example.org'], local: false, auto: 'local-unverified' },
      ],
    ])('records why it refused (%s) for the user list to show', async (reason, c) => {
      localId = await localUser({ emailVerified: c.local })
      if (c.idp) claims.email_verified = true
      await providers.save(input({ clientSecret: undefined, linkDomains: c.domains }), ADMIN)

      await signInWithSso()

      // Recorded after the refused sign-in rolls back
      await vi.waitFor(async () =>
        expect((await links.status(localId)).lastRefusal).toMatchObject({ reason })
      )
      expect((await links.status(localId)).autoLinkRefusal).toBe(c.auto)
    })

    it('does not take a verified flag that belongs to another claim', async () => {
      localId = await localUser({ emailVerified: true })
      // The sign-in email comes from upn; email_verified speaks for `email`
      await providers.save(
        input({ clientSecret: undefined, linkDomains: ['example.org'], emailClaim: 'upn' }),
        ADMIN
      )
      claims = { ...claims, email: 'other@example.org', email_verified: true, upn: EMAIL }

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
    })

    it('refuses a user who is not active', async () => {
      localId = await localUser({ emailVerified: true })
      await db.update(user).set({ state: 'deleted' }).where(eq(user.id, localId))
      claims.email_verified = true

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('USER_INACTIVE')
    })
  })

  describe('by reservation', () => {
    beforeEach(async () => {
      // A domain nobody may be linked by: only the reservation can do it
      await providers.save(input({ clientSecret: undefined, linkDomains: [] }), ADMIN)
      claims.email_verified = true
    })

    it('links, ends the access of an unverified address, and is used up', async () => {
      localId = await localUser()
      await links.reserve(localId, EMAIL, ADMIN)

      const { location } = await signInWithSso()

      expect(location).toBe(`${SITE}/dashboard`)
      expect(await linkedTo(localId)).toHaveLength(1)
      const left = await db.select().from(account).where(eq(account.userId, localId))
      expect(left.map((a) => a.providerId)).toEqual([providerId])
      expect(await db.select().from(apiToken).where(eq(apiToken.userId, localId))).toEqual([])
      // Only the session this sign-in made
      expect(await db.select().from(session).where(eq(session.userId, localId))).toHaveLength(1)
      expect(await db.select().from(ssoLinkReservation)).toEqual([])
      const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, 'sso-link'))
      expect(audit.changes).toMatchObject({ by: 'reservation', accessRevoked: true })
      // Nobody else's access is left, and the IdP vouched for this address
      expect((await userByEmail(EMAIL)).emailVerified).toBe(true)
    })

    it.each([
      ['an address known to be theirs', { emailVerified: true }],
      ['a sysadmin, who may be the only one with a password', { role: 'sysadmin' }],
    ])('keeps the password and the mark of %s', async (_, overrides) => {
      localId = await localUser(overrides)
      await links.reserve(localId, EMAIL, ADMIN)

      await signInWithSso()

      const left = await db.select().from(account).where(eq(account.userId, localId))
      expect(left.map((a) => a.providerId).sort()).toEqual(['credential', providerId].sort())
      expect(await db.select().from(apiToken).where(eq(apiToken.userId, localId))).toHaveLength(1)
      expect((await userByEmail(EMAIL)).emailVerified).toBe('emailVerified' in overrides)
    })

    it("links a user whose own address differs from the IdP's", async () => {
      await auth.api.signUpEmail({
        body: { email: 'old@example.net', password: PASSWORD, name: 'old-taro' },
      })
      localId = (await userByEmail('old@example.net')).id
      await links.reserve(localId, EMAIL, ADMIN)

      expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
      expect(await linkedTo(localId)).toHaveLength(1)
      // The IdP said nothing of the address KUKAN keeps
      expect((await userByEmail('old@example.net')).emailVerified).toBe(false)
    })

    it('is not used for an address the IdP has not verified', async () => {
      localId = await localUser()
      await links.reserve(localId, EMAIL, ADMIN)
      delete claims.email_verified

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
      expect(await db.select().from(ssoLinkReservation)).toHaveLength(1)
    })

    it('is not used once it has expired', async () => {
      localId = await localUser()
      await links.reserve(localId, EMAIL, ADMIN)
      await db.update(ssoLinkReservation).set({ expires: new Date(Date.now() - 1000) })

      const { location } = await signInWithSso()

      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
    })

    it('cannot be made for a user already linked, nor twice for one email', async () => {
      localId = await localUser()
      await links.reserve(localId, EMAIL, ADMIN)
      await signInWithSso()

      await expect(links.reserve(localId, EMAIL, ADMIN)).rejects.toThrow('already linked')
      await links.reserve(TEST_USER_ID, 'x@example.org', ADMIN)
      await auth.api.signUpEmail({
        body: { email: 'b@example.net', password: PASSWORD, name: 'b-user' },
      })
      const other = await userByEmail('b@example.net')
      await expect(links.reserve(other.id, 'x@example.org', ADMIN)).rejects.toThrow(
        'Another user has a reservation'
      )
      // Until the other one expires
      await db
        .update(ssoLinkReservation)
        .set({ expires: new Date(Date.now() - 1000) })
        .where(eq(ssoLinkReservation.userId, TEST_USER_ID))
      await links.reserve(other.id, 'x@example.org', ADMIN)
      expect(await db.select().from(ssoLinkReservation)).toMatchObject([{ userId: other.id }])
    })
  })

  describe('undoing a link', () => {
    it('drops the link, the sessions and the API tokens, and keeps the user', async () => {
      localId = await localUser({ emailVerified: true })
      claims.email_verified = true
      await links.reserve(localId, EMAIL, ADMIN)
      await signInWithSso()
      await db.insert(apiToken).values({ userId: localId, name: 't2', tokenHash: 'h2' })

      expect(await links.unlink(localId, ADMIN)).toBe(true)

      expect(await linkedTo(localId)).toEqual([])
      expect(await db.select().from(session).where(eq(session.userId, localId))).toEqual([])
      expect(await db.select().from(apiToken).where(eq(apiToken.userId, localId))).toEqual([])
      expect((await userByEmail(EMAIL)).id).toBe(localId)
      // The next sign-in links again, by email here (the domain is listed)
      expect((await signInWithSso()).location).toBe(`${SITE}/dashboard`)
      expect(await linkedTo(localId)).toHaveLength(1)
    })
  })

  it.each([
    ['links again by email an address the IdP vouched for', true],
    ['asks for a reservation for an address the IdP did not vouch for', false],
  ])('once the link of a user it created is gone, %s', async (_, vouched) => {
    if (vouched) claims.email_verified = true
    await signInWithSso()
    const created = await userByEmail(EMAIL)
    expect(created.emailVerified).toBe(vouched)
    await new SsoLinkService(db, providers).unlink(created.id, ADMIN)

    claims.email_verified = true
    const { location } = await signInWithSso()

    if (vouched) {
      expect(location).toBe(`${SITE}/dashboard`)
      expect(await linkedTo(created.id)).toHaveLength(1)
    } else {
      expect(new URL(location).searchParams.get('error')).toBe('SSO_LINK_REQUIRED')
    }
  })

  it('audits a user created through SSO', async () => {
    await signInWithSso()
    const created = await userByEmail(EMAIL)

    const audits = await db.select().from(auditLog).where(eq(auditLog.userId, created.id))
    expect(audits.map((a) => a.changes)).toContainEqual(
      expect.objectContaining({ userId: created.id, sso: true, authMethod: 'sso' })
    )
  })
})
