/**
 * A connection the server ends, as a restart or a failover does. An `error`
 * event nobody listens to would end the process, the worker with every job it
 * is running; vitest reports one as an unhandled error.
 */

import { afterEach, describe, expect, inject, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { Client } from 'pg'
import { setTimeout as sleep } from 'node:timers/promises'
import { closePool, createDb } from '@kukan/db'
import { createEmptyDatabase, testDatabaseName, testDatabaseUrl } from '../index'

const NAME = `${testDatabaseName(inject('testDbPrefix'))}1`

async function endConnection(pid: number) {
  const admin = new Client({ connectionString: testDatabaseUrl(NAME) })
  await admin.connect()
  await admin.query('SELECT pg_terminate_backend($1)', [pid])
  await admin.end()
  // For the client to read that its connection is gone
  await sleep(100)
}

const PID = sql`SELECT pg_backend_pid() AS pid`

afterEach(closePool)

describe('a connection the server ends', () => {
  it('is replaced, whether idle or inside a transaction', async () => {
    await createEmptyDatabase(NAME)
    const db = createDb(testDatabaseUrl(NAME), { max: 1 })

    const idle = (await db.execute<{ pid: number }>(PID)).rows[0]!.pid
    await endConnection(idle)
    const next = (await db.execute<{ pid: number }>(PID)).rows[0]!.pid
    expect(next).not.toBe(idle)

    await expect(
      db.transaction(async (tx) => {
        await endConnection(next)
        await tx.execute(PID)
      })
    ).rejects.toThrow()
    expect((await db.execute<{ pid: number }>(PID)).rows[0]!.pid).not.toBe(next)
  })
})
