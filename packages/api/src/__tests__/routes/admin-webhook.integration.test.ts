import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { auditLog, job, webhookEndpoint } from '@kukan/db'
import { PostgresJobQueue } from '@kukan/queue'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import { getTestDb, cleanDatabase, closeTestDb, ensureTestUser } from '../test-helpers/test-db'

const db = getTestDb()
const queue = new PostgresJobQueue({ db })
const app = createTestApp(db, { queue })
const tokenApp = createTestApp(db, { queue, user: { ...defaultTestUser, authMethod: 'token' } })
const nonAdminApp = createTestApp(db, { queue, user: { ...defaultTestUser, sysadmin: false } })

const PATH = '/api/v1/admin/webhooks'
const ENDPOINT = {
  label: 'Chat',
  url: 'https://hooks.example.com/services/path-credential?key=query-credential',
  events: ['dataset.published'],
  enabled: true,
}

function send(target: typeof app, method: string, path = '', body?: object) {
  return target.request(`${PATH}${path}`, {
    method,
    ...(body && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
}

/** Add an endpoint: its id, its secret and the path it is at */
async function add(input: object = ENDPOINT) {
  const res = await send(app, 'POST', '', input)
  expect(res.status).toBe(201)
  const { endpoint, secret } = await res.json()
  return { endpoint, secret, path: `/${endpoint.id}` }
}

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
})

afterAll(async () => {
  await closeTestDb()
})

describe('/api/v1/admin/webhooks', () => {
  it('returns the secret when an endpoint is made, and never again', async () => {
    const { endpoint, secret, path } = await add()
    expect(secret).toMatch(/^whsec_/)
    expect(Buffer.from(secret.slice(6), 'base64')).toHaveLength(32)

    const edited = await (await send(app, 'PUT', path, { ...ENDPOINT, enabled: false })).json()
    expect(edited).toEqual({
      endpoint: {
        id: endpoint.id,
        ...ENDPOINT,
        enabled: false,
        lastSentAt: null,
        lastResult: null,
      },
    })
    expect(await (await send(app, 'GET')).json()).toEqual({ items: [edited.endpoint] })
    const [row] = await db.select().from(webhookEndpoint)
    expect(row!.secret).toBe(secret)
  })

  it('keeps several, each with its own events and secret', async () => {
    const first = await add()
    const second = await add({ ...ENDPOINT, events: ['dataset.unpublished'] })
    expect(second.secret).not.toBe(first.secret)

    const made = await (await send(app, 'POST', `${second.path}/secret`)).json()
    const rows = await db.select().from(webhookEndpoint).orderBy(webhookEndpoint.created)
    expect(rows.map((r) => r.secret)).toEqual([first.secret, made.secret])
    expect(made.secret).not.toBe(second.secret)

    await send(app, 'DELETE', first.path)
    const { items } = await (await send(app, 'GET')).json()
    expect(items).toEqual([second.endpoint])
  })

  it('trims a label, and keeps a blank or missing one as none', async () => {
    const { endpoint, path } = await add({ ...ENDPOINT, label: ' Mail ' })
    expect(endpoint.label).toBe('Mail')
    for (const label of [' ', null, undefined]) {
      const edited = await (await send(app, 'PUT', path, { ...ENDPOINT, label })).json()
      expect(edited.endpoint.label).toBeNull()
    }
    const tooLong = { ...ENDPOINT, label: 'a'.repeat(101) }
    expect((await send(app, 'PUT', path, tooLong)).status).toBe(400)
  })

  it('logs each change with the label and the host alone, and no secret', async () => {
    const { path } = await add()
    await send(app, 'PUT', path, { ...ENDPOINT, url: 'https://hooks.example.com/other' })
    await send(app, 'POST', `${path}/secret`)
    expect((await send(app, 'DELETE', path)).status).toBe(204)

    const rows = await db.select().from(auditLog).orderBy(auditLog.id)
    expect(rows.map((r) => [r.entityType, r.action])).toEqual([
      ['webhook_endpoint', 'create'],
      ['webhook_endpoint', 'update'],
      ['webhook_endpoint', 'regenerate-secret'],
      ['webhook_endpoint', 'delete'],
    ])
    expect(rows[1]!.changes).toMatchObject({
      label: 'Chat',
      host: 'hooks.example.com',
      urlChanged: true,
    })
    expect(JSON.stringify(rows)).not.toMatch(/whsec_|credential/)
  })

  it.each([
    'http://localhost/hook',
    'http://169.254.169.254/latest',
    'ftp://hooks.example.com/',
    'https://user:password@hooks.example.com/',
    'not a url',
  ])('refuses %s', async (url) => {
    expect((await send(app, 'POST', '', { ...ENDPOINT, url })).status).toBe(400)
  })

  it('refuses an endpoint with no event, or one it does not know', async () => {
    for (const events of [[], ['dataset.updated']]) {
      expect((await send(app, 'POST', '', { ...ENDPOINT, events })).status).toBe(400)
    }
  })

  it('takes a sysadmin session only, reads included', async () => {
    const { path } = await add()
    for (const target of [tokenApp, nonAdminApp]) {
      expect((await send(target, 'GET')).status).toBe(403)
      expect((await send(target, 'POST', '', ENDPOINT)).status).toBe(403)
      expect((await send(target, 'PUT', path, ENDPOINT)).status).toBe(403)
      expect((await send(target, 'POST', `${path}/secret`)).status).toBe(403)
      expect((await send(target, 'POST', `${path}/test`)).status).toBe(403)
      expect((await send(target, 'DELETE', path)).status).toBe(403)
    }
  })

  it('answers 404 for one that is not there', async () => {
    const path = '/00000000-0000-4000-8000-000000000000'
    expect((await send(app, 'PUT', path, ENDPOINT)).status).toBe(404)
    expect((await send(app, 'POST', `${path}/secret`)).status).toBe(404)
    expect((await send(app, 'POST', `${path}/test`)).status).toBe(404)
    expect((await send(app, 'DELETE', path)).status).toBe(404)
  })

  it('queues a test to that endpoint alone, even while it is off', async () => {
    await add()
    const { endpoint, path } = await add({ ...ENDPOINT, enabled: false })

    expect((await send(app, 'POST', `${path}/test`)).status).toBe(202)
    const jobs = await db.select().from(job)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'deliver-webhook',
      payload: { endpointId: endpoint.id, event: { type: 'webhook.test' } },
    })
  })
})
