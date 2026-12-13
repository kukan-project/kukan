/**
 * Where the E2E run lives: a server of its own on its own port, with its own
 * database, search indices and bucket, so a run never touches the development
 * server's data or settings (an SSO test rewrites the site's IdP, for one).
 */

import { readFileSync } from 'node:fs'
import { parse } from 'dotenv'

export const E2E_PORT = 3100
/** The worker's health and wake endpoints */
export const E2E_WORKER_PORT = 3101

/** Overrides the root `.env`, which the app loads without overriding what is set */
export const E2E_ENV = {
  PORT: String(E2E_PORT),
  BETTER_AUTH_URL: `http://localhost:${E2E_PORT}`,
  POSTGRES_DB: 'kukan_e2e',
  S3_BUCKET: 'kukan-e2e',
  OPENSEARCH_INDEX_PREFIX: 'kukan-e2e',
  HEALTH_PORT: String(E2E_WORKER_PORT),
  WORKER_WAKE_URL: `http://localhost:${E2E_WORKER_PORT}/wake`,
}

/**
 * A URL for `database` on the server the app uses: POSTGRES_* from the shell,
 * then the root `.env`, as the app reads them. Never DATABASE_URL, which the
 * app does not read and which may point at the development database.
 */
export function postgresUrl(database: string): string {
  const env = { ...rootDotenv(), ...process.env }
  const user = encodeURIComponent(env.POSTGRES_USER ?? 'kukan')
  const password = encodeURIComponent(env.POSTGRES_PASSWORD ?? 'kukan')
  return `postgresql://${user}:${password}@${env.POSTGRES_HOST ?? 'localhost'}:${env.POSTGRES_PORT ?? '5432'}/${database}`
}

function rootDotenv(): Record<string, string> {
  try {
    return parse(readFileSync(new URL('../../../../../.env', import.meta.url)))
  } catch {
    return {}
  }
}
