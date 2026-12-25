/**
 * E2E: Authentication flow
 */

import { test, expect } from '@playwright/test'
import { TEST_PASSWORD } from './helpers'

test.use({ storageState: { cookies: [], origins: [] } })

test.describe('Authentication', () => {
  test('sign-up is closed once the site has a user', async ({ page, request }) => {
    await page.goto('/auth/sign-up')
    // The header links to sign-in too, so wait for the page's own link
    await expect(page.locator('main a[href="/auth/sign-in"]')).toBeVisible()
    await expect(page.locator('#email')).toHaveCount(0)

    const res = await request.post('/api/auth/sign-up/email', {
      data: { name: 'e2e-late', email: 'e2e-late@test.local', password: TEST_PASSWORD },
    })
    expect(res.status()).toBe(403)
  })

  test('sign in with existing account', async ({ page }) => {
    await page.goto('/auth/sign-in')
    await page.locator('#email').fill('e2e-user@test.local')
    await page.locator('#password').fill(TEST_PASSWORD)
    await page.locator('button[type="submit"]').click()

    await expect(page).toHaveURL('/dashboard', { timeout: 15_000 })
  })

  test('unauthenticated user is redirected from dashboard', async ({ page }) => {
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/auth\/sign-in/, { timeout: 10_000 })
  })
})
