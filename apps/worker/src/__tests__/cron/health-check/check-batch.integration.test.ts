/**
 * Which rows a batch reads, against a real table: a row that never reaches a
 * verdict must not keep the others out.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { packageTable, resource, type HealthCheckState } from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import { createLogger } from '@kukan/shared'
import { checkBatch } from '../../../cron/health-check/check-batch'
import { executeHeadCheck } from '../../../cron/health-check/head-request'
import { getTestDb, cleanDatabase, closeTestDb } from '../../test-helpers/test-db'

vi.mock('../../../cron/health-check/head-request', () => ({ executeHeadCheck: vi.fn() }))
vi.mock('@/config', async (original) => ({
  ...(await original<typeof import('@/config')>()),
  HEALTH_CHECK_BATCH_SIZE: 2,
}))

const db = getTestDb()
const log = createLogger({ name: 'test', level: 'silent' })
const queue = { enqueue: vi.fn() } as unknown as JobQueue

let packageId: string

async function seed(host: string, checkedAgo?: string, healthCheckState: HealthCheckState = {}) {
  await db.insert(resource).values({
    packageId,
    url: `https://${host}.example/a.csv`,
    state: 'active',
    healthStatus: checkedAgo ? 'ok' : 'unknown',
    healthCheckedAt: checkedAgo ? sql`NOW() - ${checkedAgo}::interval` : null,
    healthCheckState,
  })
}

/** Runs one batch, and answers the hosts it asked */
async function tick() {
  vi.mocked(executeHeadCheck).mockClear()
  await checkBatch(db, queue, 24, 168, log)
  return vi
    .mocked(executeHeadCheck)
    .mock.calls.map(([res]) => new URL(res.url).hostname.split('.')[0])
    .sort()
}

beforeEach(async () => {
  await cleanDatabase()
  const [pkg] = await db
    .insert(packageTable)
    .values({ name: 'pkg-health', state: 'active' })
    .returning({ id: packageTable.id })
  packageId = pkg.id
  // Hosts named `refused` redirect somewhere the batch's budget will not go
  vi.mocked(executeHeadCheck).mockImplementation(async (res) =>
    res.url.includes('refused')
      ? null
      : {
          httpStatus: 200,
          healthStatus: 'ok',
          etag: '"v1"',
          lastModified: null,
          changed: false,
          framable: true,
          errorMessage: null,
          errorDetail: null,
        }
  )
})
afterAll(async () => {
  await closeTestDb()
})

describe('checkBatch — the rows it reads', () => {
  it('takes turns with rows that never reach a verdict', async () => {
    await seed('refused1')
    await seed('refused2')
    await seed('due1', '30 hours')
    await seed('due2', '29 hours')

    expect(await tick()).toEqual(['refused1', 'refused2'])
    expect(await tick()).toEqual(['due1', 'due2'])
    // Still due, once nothing has waited longer
    expect(await tick()).toEqual(['refused1', 'refused2'])
  })

  it('leaves the verdict as it was when a check comes to none', async () => {
    await seed('refused', '30 hours', { etag: '"v0"' })
    const [before] = await db.select().from(resource)

    await tick()

    const [after] = await db.select().from(resource)
    expect(after).toMatchObject({
      healthStatus: 'ok',
      healthCheckedAt: before.healthCheckedAt,
      healthCheckState: { etag: '"v0"', lastNoVerdictAt: expect.any(Number) },
    })
  })

  it('goes by the later of the last verdict and the last check without one', async () => {
    const hoursAgo = (hours: number) => Date.now() - hours * 3_600_000
    await seed('verdict40', '40 hours')
    await seed('tried35', '50 hours', { lastNoVerdictAt: hoursAgo(35) })
    await seed('verdict30', '30 hours', { lastNoVerdictAt: hoursAgo(60) })

    expect(await tick()).toEqual(['tried35', 'verdict40'])
  })

  it('reads a row never tried ahead of one tried without a verdict', async () => {
    await seed('refused', undefined, { lastNoVerdictAt: Date.now() - 48 * 3_600_000 })
    await seed('new1')
    await seed('new2')

    expect(await tick()).toEqual(['new1', 'new2'])
  })
})
