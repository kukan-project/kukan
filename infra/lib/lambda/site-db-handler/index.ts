/**
 * Custom Resource handler: per-site PostgreSQL database + role (ADR-041).
 *
 * Create/Update converge to the desired state (idempotent — a rolled-back
 * create can safely run again). Delete is a deliberate no-op: the database may
 * hold site data and a failed first deploy triggers a rollback-delete; purge is
 * a documented manual step instead.
 */

import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager'
import pg from 'pg'
import { scramSha256Verifier } from './scram.js'

interface SiteDbProperties {
  MasterSecretArn: string
  SiteSecretArn: string
  DbHost: string
  DbPort: string
  /** `kukan_<site>` — database name AND role name (one concept). */
  DbName: string
  /** Unused by the handler; changing it makes CloudFormation send an Update. */
  Revision?: string
  /** Unused by the handler; new on every synth, so every deploy sends an Update. */
  DeployNonce?: string
}

interface CustomResourceEvent {
  RequestType: 'Create' | 'Update' | 'Delete'
  PhysicalResourceId?: string
  ResourceProperties: SiteDbProperties & { ServiceToken?: string }
}

const secrets = new SecretsManagerClient({})

/** The extensions created in every site database, kept at the version PostgreSQL offers. */
const EXTENSIONS = ['pg_trgm', 'vector'] as const
/** Holds the extensions: the master's own, so the site role can use it but not write to it. */
const EXTENSIONS_SCHEMA = 'extensions'

/** An extension's installed version and the one this PostgreSQL offers. */
async function extensionVersions(
  client: pg.Client,
  name: string
): Promise<{ installed?: string; available?: string }> {
  const { rows } = await client.query<{ installed: string; available: string }>(
    `SELECT e.extversion AS installed, a.default_version AS available
       FROM pg_extension e JOIN pg_available_extensions a ON a.name = e.extname
      WHERE e.extname = $1`,
    [name]
  )
  return rows[0] ?? {}
}

/**
 * Put the extensions in a schema only the master writes to. An extension's
 * update script runs with more rights than the site role has and with the
 * extension's schema on its search path, so in `public`, which the site role
 * writes to, that role could have the script call functions of its own.
 *
 * One transaction with the role's search_path, which the application relies on
 * to name `vector` and the operators unqualified. The setting is the
 * database's, not the application's, so any version of it works after the
 * move, a rolled-back one too. A connection opened before the move does not
 * find them until it is replaced.
 */
async function placeExtensions(client: pg.Client, dbName: string, roleName: string) {
  await client.query('BEGIN')
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${EXTENSIONS_SCHEMA}`)
    // The site role owns the database, so it could have made the schema first
    const { rows } = await client.query<{ owner: string; mine: boolean }>(
      `SELECT pg_get_userbyid(nspowner) AS owner, pg_get_userbyid(nspowner) = current_user AS mine
         FROM pg_namespace WHERE nspname = $1`,
      [EXTENSIONS_SCHEMA]
    )
    if (!rows[0]?.mine) {
      throw new Error(`schema ${EXTENSIONS_SCHEMA} belongs to ${rows[0]?.owner}, not the master`)
    }
    // For a schema already there, which may have been opened by hand
    await client.query(`REVOKE CREATE ON SCHEMA ${EXTENSIONS_SCHEMA} FROM PUBLIC, ${roleName}`)
    await client.query(`GRANT USAGE ON SCHEMA ${EXTENSIONS_SCHEMA} TO ${roleName}`)
    for (const extension of EXTENSIONS) {
      // A no-op where the extension exists, in whichever schema; the move is
      // a no-op where it is already in place
      await client.query(`CREATE EXTENSION IF NOT EXISTS ${extension} SCHEMA ${EXTENSIONS_SCHEMA}`)
      await client.query(`ALTER EXTENSION ${extension} SET SCHEMA ${EXTENSIONS_SCHEMA}`)
    }
    await client.query(
      `ALTER ROLE ${roleName} IN DATABASE ${dbName} ` +
        `SET search_path = "$user", public, ${EXTENSIONS_SCHEMA}`
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  }
}

/**
 * Databases every cluster has that PUBLIC may connect to (template0 refuses
 * connections): PostgreSQL's own two, and `kukan`, the default database the
 * cluster is created with, which no site uses.
 */
const SHARED_DATABASES = ['postgres', 'template1', 'kukan']
/** Advisory lock key serializing the handlers' writes to the shared databases' ACLs. */
const SHARED_DATABASES_LOCK = 0x6b756b61

async function getSecret(arn: string): Promise<Record<string, string>> {
  const res = await secrets.send(new GetSecretValueCommand({ SecretId: arn }))
  if (!res.SecretString) throw new Error(`Secret ${arn} has no SecretString`)
  return JSON.parse(res.SecretString) as Record<string, string>
}

/** PostgreSQL identifiers come from the validated site name (^[a-z][a-z0-9]{1,15}$),
 *  but re-check here — this code runs with master credentials. */
function assertIdentifier(name: string): string {
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new Error(`Unsafe PostgreSQL identifier: ${name}`)
  }
  return name
}

/** Single-quoted SQL literal (for the SCRAM verifier — identifiers are allowlisted). */
function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export async function handler(event: CustomResourceEvent): Promise<{
  PhysicalResourceId: string
}> {
  const props = event.ResourceProperties
  const physicalId = `${props.DbHost}/${props.DbName}`

  if (event.RequestType === 'Delete') {
    console.log(
      `Retaining database ${props.DbName} and its role. Manual purge (as master): ` +
        `GRANT ${props.DbName} TO CURRENT_USER; DROP DATABASE ${props.DbName}; DROP ROLE ${props.DbName};`
    )
    return { PhysicalResourceId: event.PhysicalResourceId ?? physicalId }
  }

  const dbName = assertIdentifier(props.DbName)
  const roleName = dbName
  const [master, site] = await Promise.all([
    getSecret(props.MasterSecretArn),
    getSecret(props.SiteSecretArn),
  ])
  if (!site.password) throw new Error('Site secret has no password field')

  const client = new pg.Client({
    host: props.DbHost,
    port: Number(props.DbPort),
    database: 'postgres',
    user: master.username,
    password: master.password,
    // Verifies the server and its hostname, as the web and worker do
    // (verify-full): the RDS CAs come from NODE_EXTRA_CA_CERTS (site-database.ts)
    ssl: true,
    connectionTimeoutMillis: 15_000,
  })
  await client.connect()
  try {
    const role = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName])
    // An existing role's password is converged, so recreating the site secret stays consistent
    const verb = role.rowCount === 0 ? 'CREATE' : 'ALTER'
    await client.query(
      `${verb} ROLE ${roleName} WITH LOGIN PASSWORD ${literal(scramSha256Verifier(site.password))}`
    )

    // PostgreSQL 16 lets the master name the role as OWNER only with SET on it,
    // and CREATE ROLE gives the master no membership (Aurora enforces this; RDS
    // does not). Dropping the database needs it on both, so grant on every run
    await client.query(`GRANT ${roleName} TO CURRENT_USER WITH SET TRUE`)

    const db = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName])
    if (db.rowCount === 0) {
      // CREATE DATABASE cannot run inside a transaction; pg.Client sends
      // single statements unwrapped, so this is fine
      await client.query(`CREATE DATABASE ${dbName} OWNER ${roleName}`)
    }

    // Credential-level isolation: only the site role may connect to its database
    await client.query(`REVOKE CONNECT ON DATABASE ${dbName} FROM PUBLIC`)
    await client.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${roleName}`)

    // PUBLIC may connect to the cluster's default databases too, and a PUBLIC
    // privilege cannot be withheld from one role. The master keeps CONNECT as
    // their owner; any other role needs an explicit GRANT
    // Every site's handler writes these same pg_database rows, and sites deploy
    // in parallel: two GRANT/REVOKEs on one row fail "tuple concurrently updated"
    await client.query('SELECT pg_advisory_lock($1)', [SHARED_DATABASES_LOCK])
    for (const shared of SHARED_DATABASES) {
      try {
        await client.query(`REVOKE CONNECT ON DATABASE ${shared} FROM PUBLIC`)
      } catch (err) {
        console.warn(`REVOKE CONNECT ON DATABASE ${shared} FROM PUBLIC failed: ${String(err)}`)
      }
    }
    // A non-owner's REVOKE warns or fails and changes nothing. Warn rather than
    // throw: a failed Update would run this same code again on rollback
    const open = await client.query<{ datname: string }>(
      `SELECT datname FROM pg_database WHERE datname = ANY($1) AND has_database_privilege($2, datname, 'CONNECT')`,
      [SHARED_DATABASES, roleName]
    )
    if (open.rowCount) {
      console.warn(
        `${roleName} can still connect to ${open.rows.map((r) => r.datname).join(', ')}: ` +
          `the master does not own them, so REVOKE CONNECT ... FROM PUBLIC had no effect`
      )
    }
  } finally {
    await client.end()
  }

  // Extensions live inside the site database and need privileges the site role
  // lacks (rds_superuser). Create them here as master so the worker's startup
  // migration (CREATE EXTENSION IF NOT EXISTS pg_trgm / vector) becomes a no-op
  // instead of failing and tripping the ECS circuit breaker (ADR-041).
  const siteClient = new pg.Client({
    host: props.DbHost,
    port: Number(props.DbPort),
    database: dbName,
    user: master.username,
    password: master.password,
    ssl: true,
    connectionTimeoutMillis: 15_000,
    // The site role owns this database and could set its default search_path,
    // changing what the master's statements refer to; a connection option
    // outranks it
    options: '-c search_path=pg_catalog,pg_temp',
  })
  await siteClient.connect()
  try {
    try {
      await placeExtensions(siteClient, dbName, roleName)
    } catch (err) {
      if (event.RequestType === 'Create') throw err
      // An existing site works with its extensions where they are, and a failed
      // Update would run this same code again on rollback. But no update there:
      // its script would run on a schema the site role may write to
      console.warn(
        `[site-db] ${dbName} extensions not moved to ${EXTENSIONS_SCHEMA}, ` +
          `so not updated either: ${String(err)}`
      )
      return { PhysicalResourceId: physicalId }
    }
    // A new PostgreSQL (an upgrade, or the automatic minor one) offers newer
    // extension versions, which a database takes only on ALTER EXTENSION ...
    // UPDATE — and only the master may run it. Warn rather than throw: this
    // runs on every deploy and on rollback, and the old version still works
    for (const extension of EXTENSIONS) {
      const before = await extensionVersions(siteClient, extension)
      if (before.installed === before.available) {
        console.log(`[site-db] ${dbName} ${extension} ${before.installed} up to date`)
        continue
      }
      try {
        await siteClient.query(`ALTER EXTENSION ${extension} UPDATE`)
      } catch (err) {
        console.warn(
          `[site-db] ${dbName} ALTER EXTENSION ${extension} UPDATE failed, ` +
            `staying on ${before.installed}: ${String(err)}`
        )
        continue
      }
      const after = await extensionVersions(siteClient, extension)
      console.log(`[site-db] ${dbName} ${extension} ${before.installed} -> ${after.installed}`)
    }
  } finally {
    await siteClient.end()
  }

  return { PhysicalResourceId: physicalId }
}
