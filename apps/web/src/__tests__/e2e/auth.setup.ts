/**
 * Playwright setup project — create test users and save storageState.
 *
 * Runs before all other E2E tests. Creates two users:
 * - e2e-admin@test.local → .auth/admin.json: the first to sign up, which makes
 *   them the sysadmin and closes sign-up (ADR-038, ADR-079)
 * - e2e-user@test.local (regular user, created by the admin) → .auth/user.json
 */

import { test as setup, expect, type Page } from '@playwright/test'
import { USER_FILE, ADMIN_FILE, TEST_PASSWORD, createAdminRequest } from './helpers'

/** Try sign-in; returns true on dashboard redirect, false on timeout */
async function trySignIn(page: Page, email: string, password: string) {
  await page.goto('/auth/sign-in')
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.locator('button[type="submit"]').click()
  try {
    await page.waitForURL('/dashboard', { timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

async function doSignUp(page: Page, name: string, email: string, password: string) {
  await page.goto('/auth/sign-up')
  await page.locator('#name').fill(name)
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL('/dashboard', { timeout: 15_000 })
}

setup('create admin user', async ({ page }) => {
  // A server left running from an earlier run has its users already
  if (!(await trySignIn(page, 'e2e-admin@test.local', TEST_PASSWORD))) {
    await doSignUp(page, 'e2e-admin', 'e2e-admin@test.local', TEST_PASSWORD)
  }
  await expect(page).toHaveURL('/dashboard')
  await page.context().storageState({ path: ADMIN_FILE })
})

setup('create regular user', async ({ page }) => {
  if (!(await trySignIn(page, 'e2e-user@test.local', TEST_PASSWORD))) {
    const admin = await createAdminRequest()
    const res = await admin.post('/api/v1/admin/users', {
      data: { name: 'e2e-user', email: 'e2e-user@test.local', password: TEST_PASSWORD },
    })
    expect(res.status()).toBe(201)
    await admin.dispose()
    expect(await trySignIn(page, 'e2e-user@test.local', TEST_PASSWORD)).toBe(true)
  }
  await page.context().storageState({ path: USER_FILE })
})
