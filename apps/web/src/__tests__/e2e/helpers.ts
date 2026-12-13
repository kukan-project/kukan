/**
 * E2E test helpers — shared constants, data seeding, and cleanup.
 */

import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { E2E_ENV, postgresUrl } from './e2e-env'

export const BASE_URL = E2E_ENV.BETTER_AUTH_URL
export const DB_URL = postgresUrl(E2E_ENV.POSTGRES_DB)
export const USER_FILE = 'apps/web/src/__tests__/.auth/user.json'
export const ADMIN_FILE = 'apps/web/src/__tests__/.auth/admin.json'
export const TEST_PASSWORD = 'e2e-password-12345678'

/** Create an API request context authenticated as the admin user */
export async function createAdminRequest() {
  return playwrightRequest.newContext({
    baseURL: BASE_URL,
    storageState: ADMIN_FILE,
  })
}

/**
 * Remove all E2E test data (e2e-* prefix) via API.
 * Requires an authenticated admin request context.
 * Order: packages (CASCADE deletes resources) → organizations → users
 */
export async function cleanupE2eData(request: APIRequestContext) {
  // Best-effort cleanup of active e2e data via API.
  // Deleted data that is not listed by the API is handled by individual afterAll hooks.

  // Drafts: DELETE hard-deletes immediately (ADR-039). Placeholder-named
  // drafts are matched by their E2E title instead of the e2e- name prefix.
  const draftRes = await request.get('/api/v1/packages?state=draft&limit=100')
  if (draftRes.ok()) {
    const { items } = await draftRes.json()
    for (const pkg of items) {
      const name = typeof pkg.name === 'string' ? pkg.name : ''
      const title = typeof pkg.title === 'string' ? pkg.title : ''
      if (name.startsWith('e2e-') || title.startsWith('E2E Draft')) {
        await request.delete(`/api/v1/packages/${pkg.id}`).catch(() => {})
      }
    }
  }

  // Packages: purge deleted, then soft-delete active and purge
  for (const state of ['deleted', 'active'] as const) {
    const url = `/api/v1/packages?my_org=true&state=${state}&limit=100`
    const pkgRes = await request.get(url)
    if (!pkgRes.ok()) continue
    const { items } = await pkgRes.json()
    for (const pkg of items) {
      if (typeof pkg.name === 'string' && pkg.name.startsWith('e2e-')) {
        if (state === 'active') {
          await request.delete(`/api/v1/packages/${pkg.name}`).catch(() => {})
        }
        await request.post(`/api/v1/packages/${pkg.name}/purge`).catch(() => {})
      }
    }
  }

  // Organizations: soft-delete then purge
  const orgRes = await request.get('/api/v1/organizations?limit=100')
  if (orgRes.ok()) {
    const { items } = await orgRes.json()
    for (const org of items) {
      if (typeof org.name === 'string' && org.name.startsWith('e2e-')) {
        await request.delete(`/api/v1/organizations/${org.name}`).catch(() => {})
        await request.post(`/api/v1/organizations/${org.name}/purge`).catch(() => {})
      }
    }
  }

  // Users: soft-delete then purge
  const userRes = await request.get('/api/v1/admin/users?q=e2e-&includeDeleted=true&limit=100')
  if (userRes.ok()) {
    const { items } = await userRes.json()
    for (const u of items) {
      if (typeof u.email === 'string' && u.email.startsWith('e2e-')) {
        if (u.state === 'active') {
          await request.delete(`/api/v1/admin/users/${u.id}`).catch(() => {})
        }
        await request.post(`/api/v1/admin/users/${u.id}/purge`).catch(() => {})
      }
    }
  }
}

// --- Data seeding ---

export async function seedOrganization(request: APIRequestContext) {
  const name = `e2e-org-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const res = await request.post('/api/v1/organizations', {
    data: { name, title: `E2E Org` },
  })
  if (!res.ok()) throw new Error(`Failed to create org: ${res.status()}`)
  return (await res.json()) as { id: string; name: string }
}

export async function seedDataset(request: APIRequestContext, orgId: string) {
  const name = `e2e-dataset-${Date.now()}`
  const res = await request.post('/api/v1/packages', {
    data: {
      name,
      title: `E2E Dataset`,
      notes: 'E2E test dataset',
      ownerOrg: orgId,
    },
  })
  if (!res.ok()) throw new Error(`Failed to create dataset: ${res.status()}`)
  return (await res.json()) as { id: string; name: string }
}

export async function seedResource(request: APIRequestContext, packageId: string) {
  const res = await request.post(`/api/v1/packages/${packageId}/resources`, {
    data: {
      url: 'https://example.com/data.csv',
      name: 'E2E test resource',
      format: 'CSV',
    },
  })
  if (!res.ok()) throw new Error(`Failed to create resource: ${res.status()}`)
  return (await res.json()) as { id: string; name: string; packageId: string }
}
