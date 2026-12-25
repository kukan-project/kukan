/**
 * KUKAN Database Client
 * Drizzle ORM client factory
 */

import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { createLogger } from '@kukan/shared'
import * as schema from './schema'
import { pgSsl } from './ssl'

export interface DbPoolOptions {
  max?: number
  idleTimeoutMillis?: number
  connectionTimeoutMillis?: number
}

const globalForPool = globalThis as unknown as { __kukanPool?: Pool }

export function createDb(connectionString: string, poolOptions?: DbPoolOptions) {
  // In development, reuse the pool across HMR to prevent connection leaks
  if (process.env.NODE_ENV !== 'production' && globalForPool.__kukanPool) {
    return drizzle(globalForPool.__kukanPool, { schema })
  }

  const ssl = pgSsl()
  const pool = new Pool({ connectionString, ...poolOptions, ...(ssl && { ssl }) })
  surviveLostConnections(pool)
  globalForPool.__kukanPool = pool
  return drizzle(pool, { schema })
}

/**
 * Log a connection the server ended (a restart, a failover) rather than let it
 * end the process, as an `error` event nobody listens to does. The pool drops
 * the connection and opens another; a query it was running fails on its own.
 * Listened for on each client: the pool reports only the idle ones, leaving a
 * transaction between two statements without a listener.
 */
function surviveLostConnections(pool: Pool): void {
  const log = createLogger({ name: 'db' })
  pool.on('connect', (client) => {
    client.on('error', (err) => log.warn({ err }, 'Lost a database connection'))
  })
  // The idle ones again, already logged above
  pool.on('error', () => {})
}

/** Close the cached pool (for graceful shutdown) */
export async function closePool(): Promise<void> {
  if (globalForPool.__kukanPool) {
    await globalForPool.__kukanPool.end()
    globalForPool.__kukanPool = undefined
  }
}

export type Database = ReturnType<typeof createDb>

/** The handle a `db.transaction(...)` callback receives. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
