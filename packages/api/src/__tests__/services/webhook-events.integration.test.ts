import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { auditLog, job, webhookEndpoint } from '@kukan/db'
import { PostgresJobQueue } from '@kukan/queue'
import { deliverWebhookJobSchema, type DatasetWebhookEvent } from '@kukan/shared'
import { WebhookService } from '../../services/webhook-service'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import { getTestDb, cleanDatabase, closeTestDb, ensureTestUser } from '../test-helpers/test-db'

const db = getTestDb()
const queue = new PostgresJobQueue({ db })
const app = createTestApp(db, { queue })
const tokenApp = createTestApp(db, { queue, user: { ...defaultTestUser, authMethod: 'token' } })

async function call(method: string, path: string, body?: object, target = app) {
  const res = await target.request(`/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  expect(res.status, await res.clone().text()).toBeLessThan(300)
  return res.json()
}

/** The events queued since the last look, in the order they were */
async function events(): Promise<DatasetWebhookEvent[]> {
  const rows = await db
    .select()
    .from(job)
    .where(eq(job.type, 'deliver-webhook'))
    .orderBy(job.created)
  await db.delete(job)
  return rows.map((row) => deliverWebhookJobSchema.parse(row.payload).event as DatasetWebhookEvent)
}

let endpointId: string
let org: { id: string; name: string }
let dataset: { name: string; title: string; ownerOrg: string; licenseId: string; private: boolean }

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  org = await call('POST', '/organizations', { name: 'statistics', title: '統計課' })
  dataset = {
    name: 'population',
    title: '人口統計',
    ownerOrg: org.id,
    licenseId: 'cc-by',
    private: false,
  }
  const [endpoint] = await db
    .insert(webhookEndpoint)
    .values({
      url: 'https://hooks.example.com/',
      secret: 'whsec_c2VjcmV0',
      events: ['dataset.published', 'dataset.unpublished'],
      enabled: true,
    })
    .returning()
  endpointId = endpoint!.id
  await db.delete(job)
})

afterAll(async () => {
  await closeTestDb()
})

describe('dataset events', () => {
  it('tells of a dataset made public, with all a receiver is given', async () => {
    const pkg = await call('POST', '/packages', dataset, tokenApp)

    const [event, ...rest] = await events()
    expect(rest).toEqual([])
    expect(event).toEqual({
      type: 'dataset.published',
      timestamp: expect.any(String),
      data: {
        trigger: 'create',
        via: 'token',
        dataset: {
          id: pkg.id,
          name: 'population',
          title: '人口統計',
          url: `http://localhost:3000/dataset/${pkg.id}`,
        },
        organization: { id: org.id, name: 'statistics', title: '統計課' },
      },
    })
  })

  it('tells once of each way in and out of public', async () => {
    const seen = async () => (await events()).map((e) => [e.type, e.data.trigger, e.data.via])
    const draft = await call('POST', '/packages/drafts', dataset)
    expect(await seen()).toEqual([])

    const path = `/packages/${draft.id}`
    await call('POST', `${path}/publish`)
    expect(await seen()).toEqual([['dataset.published', 'publish', 'session']])
    // The way a failed search sync is retried
    await call('POST', `${path}/publish`)
    await call('POST', `${path}/restore`)
    await call('PUT', path, { ...dataset, title: '人口統計 2026' })
    expect(await seen()).toEqual([])

    await call('PUT', path, { ...dataset, private: true })
    expect(await seen()).toEqual([['dataset.unpublished', 'update', 'session']])
    await call('PUT', path, dataset)
    expect(await seen()).toEqual([['dataset.published', 'update', 'session']])

    await call('DELETE', path)
    expect(await seen()).toEqual([['dataset.unpublished', 'delete', 'session']])
    await call('POST', `${path}/restore`)
    expect(await seen()).toEqual([['dataset.published', 'restore', 'session']])
  })

  it('says nothing of a dataset that stays private', async () => {
    const draft = await call('POST', '/packages/drafts', { ...dataset, private: true })
    const path = `/packages/${draft.id}`
    await call('POST', `${path}/publish`)
    await call('DELETE', path)
    await call('POST', `${path}/restore`)
    await call('POST', '/packages', { ...dataset, name: 'inside', private: true })

    expect(await events()).toEqual([])
  })

  it('gives a withdrawn dataset as it was, not what changed with it', async () => {
    const pkg = await call('POST', '/packages', dataset)
    await events()
    await call('PUT', `/packages/${pkg.id}`, {
      ...dataset,
      name: 'renamed',
      title: '公開前の題名',
      private: true,
    })

    const [event] = await events()
    expect(event!.data.dataset).toMatchObject({ name: 'population', title: '人口統計' })
  })

  it('queues nothing while there is no endpoint for it', async () => {
    await db.update(webhookEndpoint).set({ events: ['dataset.unpublished'] })
    await call('POST', '/packages', dataset)
    await db.update(webhookEndpoint).set({ events: ['dataset.published'], enabled: false })
    await call('POST', '/packages', { ...dataset, name: 'second' })
    await db.delete(webhookEndpoint)
    await call('POST', '/packages', { ...dataset, name: 'third' })

    expect(await events()).toEqual([])
    expect(await db.select().from(auditLog).where(eq(auditLog.entityType, 'package'))).toHaveLength(
      3
    )
  })

  it('queues a job for each endpoint that takes the event', async () => {
    const secret = 'whsec_c2VjcmV0'
    const url = 'https://other.example.com/'
    const [other] = await db
      .insert(webhookEndpoint)
      .values([
        { url, secret, events: ['dataset.published'], enabled: true },
        { url, secret, events: ['dataset.unpublished'], enabled: true },
        { url, secret, events: ['dataset.published'], enabled: false },
      ])
      .returning()
    await call('POST', '/packages', dataset)

    const jobs = await db.select().from(job).where(eq(job.type, 'deliver-webhook'))
    const deliveries = jobs.map((row) => deliverWebhookJobSchema.parse(row.payload))
    expect(deliveries.map((d) => d.endpointId).sort()).toEqual([endpointId, other!.id].sort())
    expect(deliveries[0]!.event).toEqual(deliveries[1]!.event)
  })

  it('knows when an event no longer holds', async () => {
    const webhooks = new WebhookService(db)
    const pkg = await call('POST', '/packages', dataset)
    const [published] = await events()
    expect(await webhooks.stillHolds(published!)).toBe(true)

    await call('DELETE', `/packages/${pkg.id}`)
    const [unpublished] = await events()
    expect(await webhooks.stillHolds(published!)).toBe(false)
    expect(await webhooks.stillHolds(unpublished!)).toBe(true)

    // Gone altogether, it is not public either
    await call('POST', `/packages/${pkg.id}/purge`)
    expect(await webhooks.stillHolds(unpublished!)).toBe(true)
  })
})
