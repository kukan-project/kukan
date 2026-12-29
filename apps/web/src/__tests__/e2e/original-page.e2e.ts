/**
 * E2E: the page an external HTML resource links to, shown in a frame (ADR-086).
 * That a page of ours may frame it while the site's own policy lets no other
 * host in is the browser's to say.
 */

import pg from 'pg'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { createAdminRequest, seedOrganization, seedDataset, DB_URL } from './helpers'

const OUTSIDE = 'https://outside.example'

const PAGE = `<h1>Their page</h1><p id="ran">before</p>
<script>document.getElementById('ran').textContent = 'their script ran'
try { top.location = '${OUTSIDE}/taken' } catch {}</script>
<a href="/next">Next</a>`

let adminRequest: APIRequestContext
let orgId: string
let datasetName: string
let resourceId: string

test.beforeAll(async () => {
  adminRequest = await createAdminRequest()
  orgId = (await seedOrganization(adminRequest)).id
  const dataset = await seedDataset(adminRequest, orgId)
  datasetName = dataset.name
  const created = await adminRequest.post(`/api/v1/packages/${dataset.id}/resources`, {
    data: { url: `${OUTSIDE}/a.html`, name: 'E2E linked page', format: 'HTML' },
  })
  resourceId = (await created.json()).id
  // What the worker records of a site that allows it: the host is made up, and
  // only the browser's requests to it are answered here
  const client = new pg.Client({ connectionString: DB_URL })
  await client.connect()
  await client.query(
    `UPDATE resource SET health_check_state = '{"framable": true}'::jsonb WHERE id = $1`,
    [resourceId]
  )
  await client.end()
})

test.afterAll(async () => {
  if (!adminRequest) return
  if (datasetName) {
    await adminRequest.delete(`/api/v1/packages/${datasetName}`).catch(() => {})
    await adminRequest.post(`/api/v1/packages/${datasetName}/purge`).catch(() => {})
  }
  if (orgId) {
    await adminRequest.delete(`/api/v1/organizations/${orgId}`).catch(() => {})
    await adminRequest.post(`/api/v1/organizations/${orgId}/purge`).catch(() => {})
  }
  await adminRequest.dispose()
})

test('an external page loads from its own site, once scrolled to, and keeps to its frame', async ({
  page,
  context,
}) => {
  const outside: { url: string; referer?: string }[] = []
  await context.route(`${OUTSIDE}/**`, (route) => {
    const request = route.request()
    outside.push({ url: request.url(), referer: request.headers().referer })
    const body = request.url().endsWith('/next') ? '<h1>Their next page</h1>' : PAGE
    return route.fulfill({ contentType: 'text/html', body })
  })
  const address = `/dataset/${datasetName}/resource/${resourceId}`
  // Too short for the preview to be in sight
  await page.setViewportSize({ width: 1280, height: 200 })
  await page.goto(address)
  const web = page.getByRole('button', { name: 'Web view', pressed: true })
  await expect(web).toBeAttached()
  expect(outside).toEqual([])

  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByText('external site (').scrollIntoViewIfNeeded()
  const theirs = page.frameLocator('iframe[src$="/original-page"]').frameLocator('iframe')
  await expect(theirs.getByRole('heading', { name: 'Their page' })).toBeVisible()
  await expect(theirs.locator('#ran')).toHaveText('their script ran')
  expect(outside).toEqual([{ url: `${OUTSIDE}/a.html`, referer: undefined }])

  await theirs.getByRole('link', { name: 'Next' }).click()
  await expect(theirs.getByRole('heading', { name: 'Their next page' })).toBeVisible()
  expect(page.url()).toContain(address)

  // The site's own policy still lets no other host be framed: neither directly, nor
  // by a sandboxed frame that takes itself to the page, as a hijacked Office viewer
  // could, which is sent on to the other site instead
  const before = outside.length
  const violated = (attributes: Record<string, string>) =>
    page.evaluate(
      (given) =>
        new Promise<string>((resolve) => {
          document.addEventListener('securitypolicyviolation', (e) => resolve(e.violatedDirective))
          const frame = document.createElement('iframe')
          for (const [name, value] of Object.entries(given)) frame.setAttribute(name, value)
          document.body.append(frame)
          setTimeout(() => resolve('framed'), 3_000)
        }),
      attributes
    )
  expect(await violated({ src: `${OUTSIDE}/direct` })).toBe('frame-src')
  const relay = `${new URL(page.url()).origin}/api/v1/resources/${resourceId}/original-page`
  expect(
    await violated({
      sandbox: 'allow-scripts',
      srcdoc: `<script>location.href = '${relay}'</script>`,
    })
  ).toBe('frame-src')
  expect(outside).toHaveLength(before)
})
