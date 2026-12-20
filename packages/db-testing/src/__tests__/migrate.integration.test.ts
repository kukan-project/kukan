/**
 * Concurrent migration runs.
 *
 * Every Worker task migrates at boot, and a deployment starts more than one —
 * so two runs against the same database at the same time is the normal case,
 * not an edge one. Without the advisory lock the second run raced the first
 * inside `CREATE EXTENSION IF NOT EXISTS` and one of the two tasks died on
 * `duplicate key value violates unique constraint "pg_extension_name_index"`.
 */

import { describe, it, expect, inject, vi, afterEach } from 'vitest'
import { Client } from 'pg'
import { setTimeout as sleep } from 'node:timers/promises'
import { runMigrations, updateExtensions } from '@kukan/db'
import { createEmptyDatabase, testDatabaseName, testDatabaseUrl } from '../index'

// Empty, not a copy of the migrated template: an already-migrated database
// leaves two runners nothing to collide over. The run's teardown drops them.
const NAME = testDatabaseName(inject('testDbPrefix'))
let made = 0

/**
 * A new empty database for each test, never the last one dropped and made
 * again: DROP DATABASE waits on a checkpoint, and mid-run that checkpoint syncs
 * every file the rest of the run has written since the last one — a minute on
 * a slow disk. The digit appended keeps the name one the teardown drops.
 */
async function freshDatabase(): Promise<string> {
  const name = `${NAME}${++made}`
  await createEmptyDatabase(name)
  return testDatabaseUrl(name)
}

async function appliedMigrations(url: string): Promise<number> {
  const client = new Client({ connectionString: url })
  await client.connect()
  try {
    const { rows } = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations'
    )
    return rows[0].n
  } finally {
    await client.end()
  }
}

describe('runMigrations', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('lets two processes migrate the same fresh database at once', async () => {
    const url = await freshDatabase()
    const runs = await Promise.allSettled([runMigrations(url), runMigrations(url)])

    expect(runs.map((r) => (r.status === 'rejected' ? String(r.reason) : 'fulfilled'))).toEqual([
      'fulfilled',
      'fulfilled',
    ])
    expect(await appliedMigrations(url)).toBeGreaterThan(0)
  })

  it('retries after a lock timeout instead of failing the boot', async () => {
    const url = await freshDatabase()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // The table drizzle reads first, made ahead of it and held ACCESS EXCLUSIVE
    // — the stand-in for the old-image Worker that keeps ACCESS SHARE on a
    // table the DDL wants, since an empty database has none of those yet.
    const holder = new Client({ connectionString: url })
    await holder.connect()
    await holder.query('CREATE SCHEMA drizzle')
    await holder.query(
      'CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)'
    )
    await holder.query('BEGIN')
    await holder.query('LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE')

    const run = runMigrations(url, { lockTimeoutMs: 500, retryDelayMs: 1000, attempts: 5 })
    // Past the first attempt's timeout, before the second attempt starts.
    await sleep(1200)
    await holder.query('ROLLBACK')
    await holder.end()

    await expect(run).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Attempt 1/5 timed out'))
    expect(await appliedMigrations(url)).toBeGreaterThan(0)
  })

  it('gives up once the attempts are spent', async () => {
    const url = await freshDatabase()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const holder = new Client({ connectionString: url })
    await holder.connect()
    await holder.query('CREATE SCHEMA drizzle')
    await holder.query(
      'CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)'
    )
    await holder.query('BEGIN')
    await holder.query('LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE')
    try {
      // Drizzle wraps the pg error; the SQLSTATE is on the cause.
      const err = await runMigrations(url, { lockTimeoutMs: 200, retryDelayMs: 100, attempts: 2 })
        .then(() => null)
        .catch((e: unknown) => e as Error & { cause?: { code?: string } })
      expect(err?.cause?.code).toBe('55P03')
    } finally {
      await holder.query('ROLLBACK')
      await holder.end()
    }
  })
})

/**
 * A newer PostgreSQL offers newer extension versions, which a database takes
 * only on ALTER EXTENSION ... UPDATE. pg_trgm stands in for vector: its older
 * versions can be installed, so a database can be put behind.
 */
describe('updateExtensions', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** A fresh database with pg_trgm one version behind, and a client on it. */
  async function behind(): Promise<{ url: string; available: string }> {
    const url = await freshDatabase()
    const admin = new Client({ connectionString: url })
    await admin.connect()
    try {
      const { rows } = await admin.query<{ v: string }>(
        `SELECT max(version) AS v FROM pg_available_extension_versions
          WHERE name = 'pg_trgm' AND version < (SELECT default_version FROM pg_available_extensions WHERE name = 'pg_trgm')`
      )
      await admin.query(`CREATE EXTENSION pg_trgm VERSION '${rows[0].v}'`)
      const available = await admin.query<{ v: string }>(
        `SELECT default_version AS v FROM pg_available_extensions WHERE name = 'pg_trgm'`
      )
      return { url, available: available.rows[0].v }
    } finally {
      await admin.end()
    }
  }

  async function installed(client: Client): Promise<string> {
    const { rows } = await client.query<{ v: string }>(
      `SELECT extversion AS v FROM pg_extension WHERE extname = 'pg_trgm'`
    )
    return rows[0].v
  }

  it('updates an extension it owns, and leaves one already current alone', async () => {
    const { url, available } = await behind()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const client = new Client({ connectionString: url })
    await client.connect()
    try {
      const before = await installed(client)
      await updateExtensions(client)
      expect(await installed(client)).toBe(available)
      expect(log).toHaveBeenCalledWith(`[Migrate] pg_trgm ${before} -> ${available}`)

      const query = vi.spyOn(client, 'query')
      await updateExtensions(client)
      expect(query.mock.calls.some(([sql]) => String(sql).startsWith('ALTER EXTENSION'))).toBe(
        false
      )
    } finally {
      await client.end()
    }
  })

  // A site's role on a multi-site deployment: the master owns its extensions
  it('only warns, without failing, where this role does not own the extension', async () => {
    const { url } = await behind()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const role = `kukan_ext_${process.pid}`
    const admin = new Client({ connectionString: url })
    await admin.connect()
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'ext'`)
    const asRole = new URL(url)
    asRole.username = role
    asRole.password = 'ext'
    const client = new Client({ connectionString: asRole.toString() })
    try {
      await client.connect()
      const before = await installed(client)
      await expect(updateExtensions(client)).resolves.toBeUndefined()
      expect(await installed(client)).toBe(before)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('this role does not own it'))
    } finally {
      await client.end()
      await admin.query(`DROP ROLE ${role}`)
      await admin.end()
    }
  })
})
