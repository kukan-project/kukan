import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { signInLog, user } from '@kukan/db'
import { createTestApp, defaultTestUser } from '../test-helpers/test-app'
import { getTestDb, cleanDatabase, cleanUsers, closeTestDb } from '../test-helpers/test-db'
import { pagedField } from '../test-helpers/paging'

const db = getTestDb()
const app = createTestApp(db)
const PATH = '/api/v1/admin/sign-in-log'

const at = (day: number) => new Date(Date.UTC(2026, 11, day))

beforeEach(async () => {
  await cleanDatabase()
  await cleanUsers()
  await db.insert(user).values([
    { id: 'u-taro', name: 'taro', email: 'taro@example.com' },
    { id: 'u-taro2', name: 'taro2', email: 'jiro@example.org' },
  ])
  await db.insert(signInLog).values([
    {
      event: 'sign-in-failed',
      method: 'password',
      reason: 'wrong-password',
      userId: 'u-taro',
      ipAddress: '198.51.100.7',
      userAgent: 'TestBrowser/1.0',
      createdAt: at(1),
    },
    { event: 'sign-in', method: 'password', userId: 'u-taro', createdAt: at(2) },
    { event: 'sign-in', method: 'sso', userId: 'u-taro2', createdAt: at(3) },
    { event: 'sign-in-failed', method: 'password', reason: 'unknown-user', createdAt: at(4) },
    { event: 'sign-out', userId: 'u-taro', createdAt: at(4) },
  ])
})

afterAll(async () => {
  await closeTestDb()
})

interface Page {
  total: number
  items: { event: string; userName: string | null; [key: string]: unknown }[]
}
async function get(query = ''): Promise<Page> {
  const res = await app.request(`${PATH}${query}`)
  expect(res.status).toBe(200)
  return (await res.json()) as Page
}
const shown = ({ items }: Page) => items.map((i) => `${i.event} ${i.userName}`)

describe('GET /api/v1/admin/sign-in-log', () => {
  it('lists newest first, with the user and where from', async () => {
    const page = await get()
    expect(page.total).toBe(5)
    expect(shown(page)).toEqual([
      'sign-out taro',
      'sign-in-failed null',
      'sign-in taro2',
      'sign-in taro',
      'sign-in-failed taro',
    ])
    expect(page.items[4]).toEqual({
      id: expect.any(Number),
      event: 'sign-in-failed',
      method: 'password',
      reason: 'wrong-password',
      userId: 'u-taro',
      userName: 'taro',
      userEmail: 'taro@example.com',
      ipAddress: '198.51.100.7',
      userAgent: 'TestBrowser/1.0',
      createdAt: at(1).toISOString(),
    })
  })

  it('pages through entries of the same instant once each', async () => {
    await db
      .insert(signInLog)
      .values(Array.from({ length: 5 }, () => ({ event: 'sign-out' as const, createdAt: at(9) })))
    const ids = await pagedField(app, PATH, 'id', 2)
    expect(ids).toHaveLength(10)
    expect(new Set(ids).size).toBe(10)
  })

  it('narrows to one user by exact name, or by part of the name or email', async () => {
    const one = await get('?user=taro')
    expect(one.total).toBe(3)
    expect(new Set(one.items.map((i) => i.userName))).toEqual(new Set(['taro']))

    expect((await get('?q=TARO')).total).toBe(4)
    expect(shown(await get('?q=example.org'))).toEqual(['sign-in taro2'])
    expect((await get('?user=nobody')).total).toBe(0)
  })

  it('narrows by event and by period, the end left out', async () => {
    expect(shown(await get('?event=sign-in-failed&user=taro'))).toEqual(['sign-in-failed taro'])
    // The same instants in another offset
    const from = encodeURIComponent('2026-12-02T09:00:00+09:00')
    const to = encodeURIComponent('2026-12-04T09:00:00+09:00')
    const page = await get(`?from=${from}&to=${to}`)
    expect(shown(page)).toEqual(['sign-in taro2', 'sign-in taro'])
    expect(page.total).toBe(2)
  })

  it('refuses an unknown event and a time with no offset', async () => {
    expect((await app.request(`${PATH}?event=nope`)).status).toBe(400)
    expect((await app.request(`${PATH}?from=2026-12-01`)).status).toBe(400)
  })

  it('is for a sysadmin signed in on the screen only', async () => {
    const as = (user: Parameters<typeof createTestApp>[1]) => createTestApp(db, user).request(PATH)
    expect((await as({ user: null })).status).toBe(401)
    expect((await as({ user: { ...defaultTestUser, sysadmin: false } })).status).toBe(403)
    expect((await as({ user: { ...defaultTestUser, authMethod: 'token' } })).status).toBe(403)
  })
})
