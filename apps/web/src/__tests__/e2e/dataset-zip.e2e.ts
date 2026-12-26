/**
 * E2E: a dataset's files as one ZIP (ADR-080), from the page's link through the
 * server and object storage to a file that opens.
 */

import { test, expect, type APIRequestContext } from '@playwright/test'
import yauzl from 'yauzl'
import { createAdminRequest, seedOrganization } from './helpers'

const name = `e2e-zip-${Date.now()}`
let adminRequest: APIRequestContext

test.beforeAll(async () => {
  adminRequest = await createAdminRequest()
  const org = await seedOrganization(adminRequest)
  const pkg = await (
    await adminRequest.post('/api/v1/packages', {
      data: { name, title: '月次報告', ownerOrg: org.id },
    })
  ).json()
  for (const [filename, section] of [
    ['4月.csv', '令和8年度'],
    ['5月.csv', '令和8年度'],
    ['目次.csv', null],
  ]) {
    const created = await adminRequest.post(`/api/v1/packages/${pkg.id}/resources`, {
      data: { name: filename, format: 'CSV', section },
    })
    expect(created.ok()).toBeTruthy()
    const { id } = await created.json()
    const uploaded = await adminRequest.post(`/api/v1/resources/${id}/upload`, {
      multipart: {
        file: { name: filename!, mimeType: 'text/csv', buffer: Buffer.from(`file\n${filename}\n`) },
      },
    })
    expect(uploaded.ok()).toBeTruthy()
  }
  const linked = await adminRequest.post(`/api/v1/packages/${pkg.id}/resources`, {
    data: { name: '外部.csv', format: 'CSV', url: 'https://example.com/external.csv' },
  })
  expect(linked.ok()).toBeTruthy()
})

test.afterAll(async () => {
  await adminRequest.delete(`/api/v1/packages/${name}`)
  await adminRequest.dispose()
})

test('a reader downloads all the files, a section, and the ones they choose', async ({ page }) => {
  await page.goto(`/dataset/${name}`)

  const download = async (click: () => Promise<void>) => {
    const [file] = await Promise.all([page.waitForEvent('download'), click()])
    expect(file.suggestedFilename()).toBe('月次報告.zip')
    const zip = await yauzl.openPromise(await file.path())
    const names: string[] = []
    for await (const entry of zip.eachEntry()) names.push(entry.fileName)
    return names
  }

  const menu = page.getByRole('button', {
    name: /^(Download files as a ZIP|ファイルを ZIP でダウンロード)$/,
  })
  await menu.click()
  if (process.env.ZIP_SHOT) await page.screenshot({ path: `${process.env.ZIP_SHOT}.menu.png` })
  expect(
    await download(() =>
      page.getByRole('menuitem', { name: /^(Download as a ZIP|ZIP でダウンロード)/ }).click()
    )
  ).toEqual(['datapackage.json', '令和8年度/4月.csv', '令和8年度/5月.csv', '目次.csv'])

  await page.getByRole('button', { name: /[「“]令和8年度[」”]/ }).click()
  expect(
    await download(() =>
      page.getByRole('menuitem', { name: /^(Download as a ZIP|ZIP でダウンロード)/ }).click()
    )
  ).toEqual(['datapackage.json', '令和8年度/4月.csv', '令和8年度/5月.csv'])

  await menu.click()
  await page.getByRole('menuitem', { name: /^(Choose files|選んでダウンロード)$/ }).click()
  await page.getByRole('checkbox', { name: /5月\.csv/ }).click()
  await page.getByRole('checkbox', { name: /目次\.csv/ }).click()
  // In the ZIP by its URL alone, so the names below do not have it
  await page.getByRole('checkbox', { name: /外部\.csv/ }).click()
  if (process.env.ZIP_SHOT) await page.screenshot({ path: process.env.ZIP_SHOT, fullPage: true })
  expect(
    await download(() =>
      page.getByRole('link', { name: /^(Download selected|選択した 3 件)/ }).click()
    )
  ).toEqual(['datapackage.json', '令和8年度/5月.csv', '目次.csv'])
})
