/**
 * Sign-in through the site's OIDC IdP (ADR-076), against a test IdP that issues
 * whatever claims each case needs. The IdP is saved as the admin screens save
 * it, so these pin that the plugin signs in with a row KUKAN wrote. The flow
 * runs as a browser would: start the sign-in, follow the IdP's redirect, and
 * come back to the callback with the cookies the start set.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { OAuth2Server } from 'oauth2-mock-server'
import { account, auditLog, ssoProvider, user } from '@kukan/db'
import {
  getTestDb,
  cleanDatabase,
  cleanUsers,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { createAuth, type Auth } from '../../auth/auth'
import { SsoProviderService, type SsoProviderInput } from '../../services/sso-provider-service'
import { isRegistrationAllowed, resetBootstrapCache } from '../../services/bootstrap'
import { REGISTRATION_ENABLED_KEY, SystemSettingService } from '../../services/system-setting'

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
  providers = new SsoProviderService(db)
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
    expect(new URL(location).searchParams.get('error')).toBe('account not linked')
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

  function signInEmail(email: string) {
    return auth.handler(
      new Request(`${SITE}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE },
        body: JSON.stringify({ email, password: PASSWORD }),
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

  it('closes self-registration', async () => {
    const settings = new SystemSettingService(db)
    await settings.setSetting(REGISTRATION_ENABLED_KEY, true, ADMIN)

    expect(await isRegistrationAllowed(db, settings, providers)).toBe(false)
  })

  it('lets everyone back in once SSO is turned off', async () => {
    await providers.save(
      input({ clientSecret: undefined, enabled: false, passwordSysadminOnly: true }),
      ADMIN
    )

    expect((await signInEmail('hanako@example.org')).status).toBe(200)
  })
})
