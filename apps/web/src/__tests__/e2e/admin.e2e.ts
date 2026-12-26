/**
 * E2E: Admin panel
 */

import { test, expect } from '@playwright/test'
import { ADMIN_FILE } from './helpers'

test.use({ storageState: ADMIN_FILE })

test.describe('Admin', () => {
  test('search admin page loads with index stats', async ({ page }) => {
    await page.goto('/dashboard/admin/search')

    await expect(page.locator('main')).toContainText(/packages|パッケージ/i, {
      timeout: 10_000,
    })
  })

  test('reindex metadata executes successfully', async ({ page }) => {
    await page.goto('/dashboard/admin/search')

    const reindexButton = page.getByRole('button', {
      name: /rebuild|再構築/i,
    })
    await reindexButton.click()

    await expect(page.locator('main')).toContainText(/queued|indexed|インデックス/i, {
      timeout: 30_000,
    })
  })

  test('background job status page loads', async ({ page }) => {
    await page.goto('/dashboard/admin/queue')

    await expect(
      page.getByRole('heading', {
        level: 1,
        name: /バックグラウンド処理状況|Background Job Status/,
      })
    ).toBeVisible({ timeout: 10_000 })
  })

  test('the sign-in log shows the sysadmin signing in, and narrows to them', async ({ page }) => {
    await page.goto('/dashboard/admin/users')
    await page
      .getByRole('link', { name: /ログインの記録|Sign-in log/ })
      .last()
      .click()
    await expect(page).toHaveURL(/\/admin\/users\/sign-in-log$/)

    // The setup signed in as the sysadmin, then as a regular user
    const nameLink = (name: string) =>
      page.getByRole('main').getByRole('link', { name, exact: true })
    await expect(nameLink('e2e-user').first()).toBeVisible({ timeout: 10_000 })
    await nameLink('e2e-admin').first().click()

    await expect(page).toHaveURL(/\?user=e2e-admin$/)
    await expect(nameLink('e2e-user')).toHaveCount(0)
    await expect(nameLink('e2e-admin').first()).toBeVisible()
  })
})
