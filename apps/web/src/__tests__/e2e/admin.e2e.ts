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
    await page.goto('/dashboard/admin/audit-log')
    await expect(page).toHaveURL(/\/admin\/audit-log\/sign-in$/)

    // The setup signed in as the sysadmin, then as a regular user
    const nameLink = (name: string) =>
      page.getByRole('main').getByRole('link', { name, exact: true })
    await expect(nameLink('e2e-user').first()).toBeVisible({ timeout: 10_000 })
    await nameLink('e2e-admin').first().click()

    await expect(page).toHaveURL(/\?user=e2e-admin$/)
    await expect(nameLink('e2e-user')).toHaveCount(0)
    await expect(nameLink('e2e-admin').first()).toBeVisible()
  })

  test('the audit log shows an edit, and narrows to its target', async ({ page }) => {
    const name = `e2e-audit-${Date.now()}`
    const other = `${name}-other`
    for (const n of [name, other]) {
      const created = await page.request.post('/api/v1/groups', { data: { name: n, title: n } })
      expect(created.status()).toBe(201)
    }

    await page.goto('/dashboard/admin/audit-log')
    await expect(page).toHaveURL(/\/audit-log\/sign-in$/)
    await page.getByRole('link', { name: /^(操作|Changes)$/ }).click()
    await expect(page).toHaveURL(/\/audit-log\/changes$/)
    const link = (n: string) => page.getByRole('main').getByRole('link', { name: n, exact: true })
    await expect(link(other)).toBeVisible()
    await link(name).click()

    await expect(page).toHaveURL(/\?target=[0-9a-f-]{36}$/)
    await expect(link(other)).toHaveCount(0)
    await expect(link(name)).toHaveCount(1)
    await expect(page.getByRole('row').nth(1)).toContainText('e2e-admin')
  })
})
