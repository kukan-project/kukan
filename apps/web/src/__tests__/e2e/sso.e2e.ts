/**
 * E2E: SSO sign-in through Keycloak (ADR-076). Needs the local IdP up
 * (`docker compose --profile sso up -d keycloak`, realm in docker/keycloak);
 * skipped without it. Each sign-in runs in a fresh browser context, so neither
 * KUKAN nor Keycloak remembers the last one.
 */

import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { BASE_URL, TEST_PASSWORD, createAdminRequest } from './helpers'

const ISSUER = 'http://localhost:8180/realms/kukan'
/** The password of every user in the realm */
const IDP_PASSWORD = 'e2e-password'

const provider = {
  issuer: ISSUER,
  clientId: 'kukan',
  clientSecret: 'kukan-local-secret',
  label: 'Keycloak',
  enabled: true,
  linkDomains: ['example.org'],
}

let admin: APIRequestContext

test.use({ storageState: { cookies: [], origins: [] } })

test.beforeAll(async () => {
  const up = await fetch(`${ISSUER}/.well-known/openid-configuration`).then(
    (res) => res.ok,
    () => false
  )
  test.skip(!up, 'Keycloak is not running: docker compose --profile sso up -d keycloak')
  admin = await createAdminRequest()
  await saveProvider({})
})

test.afterAll(async () => {
  if (!admin) return
  await admin.delete('/api/v1/admin/sso', { data: { currentPassword: TEST_PASSWORD } })
  await admin.dispose()
})

async function saveProvider(changes: object) {
  const res = await admin.put('/api/v1/admin/sso', {
    data: { ...provider, ...changes, currentPassword: TEST_PASSWORD },
  })
  expect(res.ok(), await res.text()).toBe(true)
}

/** A user a sysadmin created, as one who used a password before SSO */
async function createUser(name: string, email: string): Promise<string> {
  const res = await admin.post('/api/v1/admin/users', {
    data: { name, email, password: TEST_PASSWORD },
  })
  expect(res.status(), await res.text()).toBe(201)
  return (await res.json()).id
}

let clientCount = 0

/** Sign in through the IdP as `username`; the page is left where KUKAN sends it back */
async function signInWithSso(browser: Browser, username: string) {
  // One address per browser, so the auth rate limit (counted per IP) does not
  // turn the later sign-ins of this file away
  const context = await browser.newContext({
    extraHTTPHeaders: { 'x-forwarded-for': `192.0.2.${++clientCount}` },
  })
  const page = await context.newPage()
  await page.goto(`${BASE_URL}/auth/sign-in`)
  await page.getByRole('button', { name: /Keycloak/ }).click()
  await page.waitForURL(/localhost:8180/)
  await page.locator('#username').fill(username)
  await page.locator('#password').fill(IDP_PASSWORD)
  await page.locator('#kc-login').click()
  await page.waitForURL(new RegExp(`^${BASE_URL}/`))
  return { page, context }
}

/** Who the signed-in browser is */
async function signedInAs(page: Page): Promise<string> {
  await page.waitForURL(`${BASE_URL}/dashboard`)
  const res = await page.request.get('/api/v1/users/me')
  expect(res.ok()).toBe(true)
  return (await res.json()).id
}

test.describe('SSO sign-in', () => {
  test.describe.configure({ mode: 'serial' })

  test('creates a user at the first sign-in', async ({ browser }) => {
    const { page, context } = await signInWithSso(browser, 'e2e-alice')
    await signedInAs(page)

    const res = await admin.get('/api/v1/admin/users?q=e2e-alice@example.org')
    const { items } = await res.json()
    expect(items).toMatchObject([{ email: 'e2e-alice@example.org' }])
    await context.close()
  })

  test('links by email to a user a sysadmin created', async ({ browser }) => {
    const localId = await createUser('e2e-carol-local', 'e2e-carol@example.org')

    const { page, context } = await signInWithSso(browser, 'e2e-carol')

    expect(await signedInAs(page)).toBe(localId)
    await context.close()
  })

  test('refuses an address the IdP has not verified, and says why', async ({ browser }) => {
    const localId = await createUser('e2e-bob-local', 'e2e-bob@example.org')

    const { page, context } = await signInWithSso(browser, 'e2e-bob')

    await expect(page).toHaveURL(/\/auth\/sign-in\?error=SSO_LINK_REQUIRED/)
    await expect(page.locator('[data-slot="alert"]')).toContainText(/link it to SSO|SSO に紐づけ/)
    // The sysadmin sees why in the user's link dialog
    await expect
      .poll(
        async () =>
          (await (await admin.get(`/api/v1/admin/sso/links/${localId}`)).json()).lastRefusal?.reason
      )
      .toBe('idp-unverified')
    await context.close()
  })

  test("links by reservation a user whose own address differs from the IdP's", async ({
    browser,
  }) => {
    const localId = await createUser('e2e-dave-local', 'e2e-dave@example.net')
    const reserved = await admin.put(`/api/v1/admin/sso/reservations/${localId}`, {
      data: { email: 'e2e-dave@example.org' },
    })
    expect(reserved.status()).toBe(204)

    const { page, context } = await signInWithSso(browser, 'e2e-dave')

    expect(await signedInAs(page)).toBe(localId)
    await context.close()
  })

  test('limits password sign-in to sysadmins when asked to', async ({ playwright }) => {
    await saveProvider({ passwordSysadminOnly: true })
    try {
      const signIn = async (email: string) => {
        const request = await playwright.request.newContext({ baseURL: BASE_URL })
        const res = await request.post('/api/auth/sign-in/email', {
          data: { email, password: TEST_PASSWORD },
        })
        await request.dispose()
        return res.status()
      }
      expect(await signIn('e2e-user@test.local')).toBe(401)
      expect(await signIn('e2e-admin@test.local')).toBe(200)
    } finally {
      await saveProvider({ passwordSysadminOnly: false })
    }
  })
})
