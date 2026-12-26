/**
 * E2E: a deleted resource, back from the trash with its file, then purged
 * (ADR-082) — through the server, the worker and object storage.
 */

import { test, expect, type APIRequestContext } from '@playwright/test'
import { createAdminRequest, seedDataset, seedOrganization, ADMIN_FILE } from './helpers'

test.use({ storageState: ADMIN_FILE })

const CONTENT = 'city,count\nKyoto,1\n'
let adminRequest: APIRequestContext
let dataset: { id: string; name: string }
let resourceId: string

test.beforeAll(async () => {
  adminRequest = await createAdminRequest()
  const org = await seedOrganization(adminRequest)
  dataset = await seedDataset(adminRequest, org.id)
  const created = await adminRequest.post(`/api/v1/packages/${dataset.id}/resources`, {
    data: { name: 'trash.csv', format: 'CSV' },
  })
  resourceId = (await created.json()).id
  const uploaded = await adminRequest.post(`/api/v1/resources/${resourceId}/upload`, {
    multipart: {
      file: { name: 'trash.csv', mimeType: 'text/csv', buffer: Buffer.from(CONTENT) },
    },
  })
  expect(uploaded.ok()).toBeTruthy()
})

test.afterAll(async () => {
  await adminRequest.delete(`/api/v1/packages/${dataset.id}`)
  await adminRequest.dispose()
})

const status = async () => (await adminRequest.get(`/api/v1/resources/${resourceId}`)).status()
const pipelineSettled = () =>
  expect
    .poll(
      async () => {
        const res = await adminRequest.get(`/api/v1/resources/${resourceId}/pipeline-status`)
        return res.ok() ? (await res.json()).pipeline_status : res.status()
      },
      { timeout: 30_000 }
    )
    .toBe('complete')

test('delete, restore and purge a resource from the dashboard', async ({ page }) => {
  await pipelineSettled()

  const remove = async () => {
    await page.goto(`/dashboard/datasets/${dataset.id}/resources/${resourceId}`)
    await page.getByRole('button', { name: /^(このリソースを削除|Delete This Resource)$/ }).click()
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^(削除|Delete)$/ })
      .click()
    await expect(page.getByText(/^(削除済のリソース|Deleted Resources)$/)).toBeVisible()
    expect(await status()).toBe(404)
  }

  await remove()
  await page.getByRole('button', { name: /^(復活|Restore)$/ }).click()
  await expect(page.getByText(/^(削除済のリソース|Deleted Resources)$/)).toBeHidden()
  expect(await status()).toBe(200)
  await pipelineSettled()
  const file = await adminRequest.get(`/api/v1/resources/${resourceId}/download`)
  expect(await file.text()).toBe(CONTENT)

  await remove()
  await page.getByRole('button', { name: /^(今すぐ完全削除|Purge Now)$/ }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^(今すぐ完全削除|Purge Now)$/ })
    .click()
  await expect(page.getByText(/^(削除済のリソース|Deleted Resources)$/)).toBeHidden()
  const restored = await adminRequest.post(`/api/v1/resources/${resourceId}/restore`)
  expect(restored.status()).toBe(404)
})
