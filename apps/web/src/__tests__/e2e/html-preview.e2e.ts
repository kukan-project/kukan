/**
 * E2E: an uploaded HTML file drawn on its resource page. What keeps the file in
 * is the browser's own (the frame's sandbox and policy), so only a browser says
 * whether it holds.
 */

import { test, expect, type APIRequestContext } from '@playwright/test'
import { createAdminRequest, seedOrganization, seedDataset, seedResource } from './helpers'

const OUTSIDE = 'https://outside.example'
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

const FILE = `<html><head>
<link rel="preconnect" href="${OUTSIDE}">
<link rel="stylesheet" href="${OUTSIDE}/a.css">
<meta http-equiv="refresh" content="1;url=${OUTSIDE}/refresh">
<style>h1 { color: rgb(1, 2, 3); background: url(${OUTSIDE}/bg.png) } @import url(${OUTSIDE}/b.css);</style>
</head><body>
<h1>Drawn page</h1>
<p id="written">as sent</p>
<script>document.getElementById('written').textContent = 'script ran'</script>
<img src="x" onerror="document.getElementById('written').textContent = 'handler ran'">
<img id="outside" src="${OUTSIDE}/a.png"><img id="own" src="${PIXEL}">
<iframe src="${OUTSIDE}/frame"></iframe>
<form action="${OUTSIDE}/form"><button>Send</button></form>
<a href="#end">To the end</a> <a href="${OUTSIDE}/page">Outside</a> <a href="next.html">Next</a>
<div style="height: 3000px"></div><p id="end">The end</p>
</body></html>`

let adminRequest: APIRequestContext
let orgId: string
let datasetName: string
let resourceId: string

test.beforeAll(async () => {
  test.setTimeout(120_000)
  adminRequest = await createAdminRequest()
  orgId = (await seedOrganization(adminRequest)).id
  const dataset = await seedDataset(adminRequest, orgId)
  datasetName = dataset.name
  resourceId = (await seedResource(adminRequest, dataset.id)).id
  const upload = await adminRequest.post(`/api/v1/resources/${resourceId}/upload`, {
    multipart: {
      file: { name: 'e2e-page.html', mimeType: 'text/html', buffer: Buffer.from(FILE) },
    },
  })
  expect(upload.ok()).toBe(true)
  await expect
    .poll(
      async () =>
        (await (await adminRequest.get(`/api/v1/resources/${resourceId}/pipeline-status`)).json())
          .pipeline_status,
      { timeout: 90_000, intervals: [1_000] }
    )
    .toBe('complete')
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

test('an uploaded HTML file is drawn, and nothing in it runs or gets out', async ({
  page,
  context,
}) => {
  // Requests alone: a bare connection (a preconnect) is not seen here, and is
  // left to html-frame's own tests
  const outside: string[] = []
  await context.route(`${OUTSIDE}/**`, (route) => {
    outside.push(route.request().url())
    return route.fulfill({ contentType: 'text/html', body: 'outside' })
  })
  const address = `/dataset/${datasetName}/resource/${resourceId}`
  await page.goto(address)
  const frame = page.frameLocator('iframe[srcdoc]')

  // Drawn with its own style and image
  await expect(frame.getByRole('heading', { name: 'Drawn page' })).toHaveCSS(
    'color',
    'rgb(1, 2, 3)'
  )
  await expect(frame.locator('#own')).toHaveJSProperty('naturalWidth', 1)
  await expect(frame.locator('#outside')).toHaveJSProperty('naturalWidth', 0)

  await expect(page.getByText('this file’s scripts do not run')).toBeVisible()

  // A form goes nowhere, nor does a relative link
  await frame.getByRole('button', { name: 'Send' }).click()
  await expect(frame.getByRole('link', { name: 'Next' })).toHaveCount(0)
  // Past the refresh the file asks for
  await page.waitForTimeout(1_500)
  await expect(frame.locator('#written')).toHaveText('as sent')
  expect(outside).toEqual([])

  // A fragment moves within the file
  await frame.getByRole('link', { name: 'To the end' }).click()
  // Asked of the frame: its own foot may be below the window's
  await expect
    .poll(() =>
      frame.locator('#end').evaluate((el) => el.getBoundingClientRect().top < window.innerHeight)
    )
    .toBe(true)
  expect(page.url()).toContain(address)

  // Going out is the reader's click, in a tab of its own that knows nothing of this page
  const opened = context.waitForEvent('page')
  await frame.getByRole('link', { name: 'Outside' }).click()
  const tab = await opened
  await tab.waitForLoadState()
  expect(tab.url()).toBe(`${OUTSIDE}/page`)
  expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, ''])
  expect(outside).toEqual([`${OUTSIDE}/page`])
  await expect(frame.getByRole('heading', { name: 'Drawn page' })).toBeAttached()
})
