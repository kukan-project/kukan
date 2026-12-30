/**
 * Start every E2E run from nothing: build the workspace packages, recreate the
 * database and migrate it, drop the search indices, make sure the bucket
 * exists, and build the app.
 * Run by the Playwright web server command before the server starts, so
 * nothing holds the database open. Needs the Docker Compose services up.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { config } from 'dotenv'
import pg from 'pg'
import { E2E_ENV, postgresUrl } from './e2e-env'

config({ path: new URL('../../../../../.env', import.meta.url).pathname, quiet: true })

const env: NodeJS.ProcessEnv = { ...process.env, ...E2E_ENV }

// The migration and the worker load the packages' built output, missing
// after a fresh install; turbo skips what is already built
execFileSync(
  'pnpm',
  ['turbo', 'run', 'build', '--filter=@kukan/web^...', '--filter=@kukan/worker^...'],
  { stdio: 'inherit' }
)

const client = new pg.Client({ connectionString: postgresUrl('postgres') })
await client.connect()
try {
  await client.query(`DROP DATABASE IF EXISTS ${E2E_ENV.POSTGRES_DB} WITH (FORCE)`)
  await client.query(`CREATE DATABASE ${E2E_ENV.POSTGRES_DB}`)
} finally {
  await client.end()
}
execFileSync('pnpm', ['--filter', '@kukan/db', 'db:migrate'], { env, stdio: 'inherit' })

// The app creates the indices it needs on first use
const opensearch = env.OPENSEARCH_URL ?? 'http://localhost:9200'
const res = await fetch(
  `${opensearch}/_cat/indices/${E2E_ENV.OPENSEARCH_INDEX_PREFIX}*?format=json`,
  { signal: AbortSignal.timeout(5_000) }
).catch((err: unknown) => {
  throw new Error(`OpenSearch is not reachable at ${opensearch}: start the Compose services`, {
    cause: err,
  })
})
if (res.ok) {
  for (const { index } of (await res.json()) as { index: string }[]) {
    await fetch(`${opensearch}/${index}`, { method: 'DELETE' })
  }
}

// Not `docker compose run minio-init`: from a worktree without its
// compose.override.yml, that recreates the running MinIO with no port
execFileSync('pnpm', ['--filter', '@kukan/storage-adapter', 'create-bucket'], {
  env,
  stdio: 'inherit',
})

// A build rewrites next-env.d.ts for its own output; the one checked in is the
// development server's, which is still running beside this one
const nextEnv = new URL('../../../next-env.d.ts', import.meta.url)
const checkedIn = readFileSync(nextEnv, 'utf8')
// Without the `.env`'s NODE_ENV=development, which `next build` refuses
const buildEnv = Object.fromEntries(
  Object.entries(env).filter(([name]) => name !== 'NODE_ENV')
) as NodeJS.ProcessEnv
try {
  execFileSync('pnpm', ['--filter', '@kukan/web', 'build'], { env: buildEnv, stdio: 'inherit' })
} finally {
  writeFileSync(nextEnv, checkedIn)
}
