import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.fn()
const connectMock = vi.fn()
const endMock = vi.fn()
const clientConfigs: Array<{ database?: string; user?: string; options?: string }> = []

vi.mock('pg', () => ({
  default: {
    Client: class {
      constructor(config: (typeof clientConfigs)[number]) {
        clientConfigs.push(config)
      }
      connect = connectMock
      query = queryMock
      end = endMock
    },
  },
}))

const getSecretMock = vi.fn()
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    send = getSecretMock
  },
  GetSecretValueCommand: class {
    constructor(input: object) {
      Object.assign(this, input)
    }
  },
}))

const { handler } = await import('../index.js')

const PROPS = {
  MasterSecretArn: 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:master',
  SiteSecretArn: 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:site',
  DbHost: 'db.example.internal',
  DbPort: '5432',
  DbName: 'kukan_citya',
}

function event(requestType: 'Create' | 'Update' | 'Delete', props = PROPS) {
  return { RequestType: requestType, ResourceProperties: props }
}

/** What the handler reads back after making the schema, unless a test says otherwise. */
const SCHEMA_IS_MINE = { rowCount: 1, rows: [{ owner: 'postgres', mine: true }] }

/** `queryMock` answering everything with `result`, and the schema as the master's. */
function answer(result: { rowCount: number; rows: unknown[] }) {
  queryMock.mockImplementation((sql: string) =>
    sql.includes('FROM pg_namespace') ? SCHEMA_IS_MINE : result
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  clientConfigs.length = 0
  getSecretMock.mockImplementation((input: { SecretId: string }) => ({
    SecretString: input.SecretId.endsWith('master')
      ? JSON.stringify({ username: 'postgres', password: 'master-pass' })
      : JSON.stringify({ username: 'kukan_citya', password: "site'pass" }),
  }))
})

/** The site password appears in no statement, as written or as a SQL literal spells it. */
function expectNoPassword(sql: string[]) {
  const all = sql.join('\n')
  expect(all).not.toContain("site'pass")
  expect(all).not.toContain("site''pass")
}

describe('site-db-handler', () => {
  it('creates role and database when neither exists', async () => {
    answer({ rowCount: 0, rows: [] })

    const result = await handler(event('Create'))

    expect(result.PhysicalResourceId).toBe('db.example.internal/kukan_citya')
    const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
    // The verifier, never the password: a failed statement is logged whole
    expect(sql).toContainEqual(
      expect.stringMatching(/^CREATE ROLE kukan_citya WITH LOGIN PASSWORD 'SCRAM-SHA-256\$4096:/)
    )
    expectNoPassword(sql)
    expect(sql).toContain('CREATE DATABASE kukan_citya OWNER kukan_citya')
    expect(sql).toContain('REVOKE CONNECT ON DATABASE kukan_citya FROM PUBLIC')
    expect(sql).toContain('GRANT CONNECT ON DATABASE kukan_citya TO kukan_citya')
    expect(endMock).toHaveBeenCalled()
  })

  it('grants the master SET on the site role before creating the database', async () => {
    answer({ rowCount: 0, rows: [] })

    await handler(event('Create'))

    const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
    const grant = sql.indexOf('GRANT kukan_citya TO CURRENT_USER WITH SET TRUE')
    expect(grant).toBeGreaterThan(-1)
    expect(grant).toBeLessThan(sql.indexOf('CREATE DATABASE kukan_citya OWNER kukan_citya'))
  })

  it('puts the extensions in a schema of the master, with the search_path to find them', async () => {
    for (const requestType of ['Create', 'Update'] as const) {
      queryMock.mockReset()
      clientConfigs.length = 0
      answer({ rowCount: requestType === 'Create' ? 0 : 1, rows: [] })

      await handler(event(requestType))

      const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
      // One transaction: moved without the search_path, the application finds none
      expect(sql.slice(sql.indexOf('BEGIN'), sql.indexOf('COMMIT') + 1)).toEqual([
        'BEGIN',
        'CREATE SCHEMA IF NOT EXISTS extensions',
        expect.stringContaining('FROM pg_namespace'),
        'REVOKE CREATE ON SCHEMA extensions FROM PUBLIC, kukan_citya',
        'GRANT USAGE ON SCHEMA extensions TO kukan_citya',
        'CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA extensions',
        'ALTER EXTENSION pg_trgm SET SCHEMA extensions',
        'CREATE EXTENSION IF NOT EXISTS vector SCHEMA extensions',
        'ALTER EXTENSION vector SET SCHEMA extensions',
        'ALTER ROLE kukan_citya IN DATABASE kukan_citya SET search_path = "$user", public, extensions',
        'COMMIT',
      ])
      // Bootstrap runs against the `postgres` db; extensions against the site db.
      expect(clientConfigs.map((c) => c.database)).toEqual(['postgres', 'kukan_citya'])
    }
  })

  it('leaves the extensions alone when the site role made the schema first', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    queryMock.mockImplementation((sql: string) =>
      sql.includes('FROM pg_namespace')
        ? { rowCount: 1, rows: [{ owner: 'kukan_citya', mine: false }] }
        : { rowCount: 1, rows: [] }
    )

    await expect(handler(event('Update'))).resolves.toBeDefined()

    const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
    expect(sql).toContain('ROLLBACK')
    // Neither moved there nor updated where the site role may write
    expect(sql.some((s) => /EXTENSION/.test(s))).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('belongs to kukan_citya'))
    expect(endMock).toHaveBeenCalledTimes(2)

    // A new site would start without its extensions, so there it fails
    await expect(handler(event('Create'))).rejects.toThrow(/belongs to kukan_citya/)
    warn.mockRestore()
  })

  it("does not take the search_path of the site's database for the master's session", async () => {
    answer({ rowCount: 0, rows: [] })

    await handler(event('Create'))

    expect(clientConfigs[1]).toMatchObject({
      database: 'kukan_citya',
      options: '-c search_path=pg_catalog,pg_temp',
    })
  })

  it('updates an extension that is behind after creating them, in the site database as master', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const requestType of ['Create', 'Update'] as const) {
      queryMock.mockReset()
      clientConfigs.length = 0
      // vector moves from 0.8.1 to 0.8.6 on its ALTER; pg_trgm is current
      let vectorUpdated = false
      queryMock.mockImplementation((sql: string, params?: unknown[]) => {
        if (sql === 'ALTER EXTENSION vector UPDATE') vectorUpdated = true
        if (sql.includes('FROM pg_namespace')) return SCHEMA_IS_MINE
        if (sql.includes('FROM pg_extension')) {
          const rows =
            params?.[0] === 'vector'
              ? [{ installed: vectorUpdated ? '0.8.6' : '0.8.1', available: '0.8.6' }]
              : [{ installed: '1.6', available: '1.6' }]
          return { rowCount: 1, rows }
        }
        return { rowCount: requestType === 'Create' ? 0 : 1, rows: [] }
      })

      await handler(event(requestType))

      const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
      // After the move, off the schema the site role writes to
      expect(sql.indexOf('ALTER EXTENSION vector UPDATE')).toBeGreaterThan(sql.indexOf('COMMIT'))
      expect(sql).not.toContain('ALTER EXTENSION pg_trgm UPDATE')
      // On the second connection: the site database, with the master's credentials
      expect(clientConfigs.map((c) => c.database)).toEqual(['postgres', 'kukan_citya'])
      expect(clientConfigs[1].user).toBe('postgres')
      expect(log).toHaveBeenCalledWith('[site-db] kukan_citya vector 0.8.1 -> 0.8.6')
      expect(log).toHaveBeenCalledWith('[site-db] kukan_citya pg_trgm 1.6 up to date')
    }
    log.mockRestore()
  })

  it('warns instead of failing when an extension cannot be updated', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    queryMock.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql === 'ALTER EXTENSION vector UPDATE') throw new Error('no update path')
      if (sql.includes('FROM pg_namespace')) return SCHEMA_IS_MINE
      if (sql.includes('FROM pg_extension')) {
        const rows =
          params?.[0] === 'vector'
            ? [{ installed: '0.8.1', available: '0.8.6' }]
            : [{ installed: '1.6', available: '1.6' }]
        return { rowCount: 1, rows }
      }
      return { rowCount: 1, rows: [] }
    })

    const result = await handler(event('Update'))

    expect(result.PhysicalResourceId).toBe('db.example.internal/kukan_citya')

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[site-db\] kukan_citya ALTER EXTENSION vector UPDATE failed, staying on 0\.8\.1: /
      )
    )
    warn.mockRestore()
    log.mockRestore()
  })

  it('converges an existing role/database instead of failing (idempotent re-create)', async () => {
    queryMock.mockImplementation((sql: string) => ({
      rowCount: sql.includes('has_database_privilege') ? 0 : 1,
      rows: [],
    }))

    await handler(event('Update'))

    const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
    expect(sql).toContainEqual(
      expect.stringMatching(/^ALTER ROLE kukan_citya WITH LOGIN PASSWORD 'SCRAM-SHA-256\$4096:/)
    )
    expectNoPassword(sql)
    expect(sql.some((s) => s.startsWith('CREATE DATABASE'))).toBe(false)
    // Sites created before the grant existed get it here, so a manual purge works
    expect(sql).toContain('GRANT kukan_citya TO CURRENT_USER WITH SET TRUE')
    expect(sql).toContain('GRANT CONNECT ON DATABASE kukan_citya TO kukan_citya')
  })

  it('takes CONNECT on the default databases away from PUBLIC, on create and on update', async () => {
    for (const requestType of ['Create', 'Update'] as const) {
      queryMock.mockReset()
      answer({ rowCount: requestType === 'Create' ? 0 : 1, rows: [] })

      await handler(event(requestType))

      const sql = queryMock.mock.calls.map((c: unknown[]) => c[0] as string)
      expect(sql).toContain('REVOKE CONNECT ON DATABASE postgres FROM PUBLIC')
      expect(sql).toContain('REVOKE CONNECT ON DATABASE template1 FROM PUBLIC')
      expect(sql).toContain('REVOKE CONNECT ON DATABASE kukan FROM PUBLIC')
      // Serialized with the other sites' handlers, which write the same rows
      const lock = sql.findIndex((q) => q.startsWith('SELECT pg_advisory_lock'))
      expect(lock).toBeGreaterThanOrEqual(0)
      expect(lock).toBeLessThan(sql.indexOf('REVOKE CONNECT ON DATABASE postgres FROM PUBLIC'))
    }
  })

  it('warns, without failing, when a REVOKE on a default database errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    queryMock.mockImplementation((sql: string) => {
      if (sql.startsWith('REVOKE CONNECT ON DATABASE template1')) {
        throw new Error('permission denied for database template1')
      }
      return { rowCount: 1, rows: [] }
    })

    await expect(handler(event('Update'))).resolves.toBeDefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('template1 FROM PUBLIC failed'))
    warn.mockRestore()
  })

  it('warns, without failing, when the site role can still connect to a default database', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    queryMock.mockImplementation((sql: string) =>
      sql.includes('has_database_privilege')
        ? { rowCount: 1, rows: [{ datname: 'postgres' }] }
        : { rowCount: 1, rows: [] }
    )

    await expect(handler(event('Update'))).resolves.toBeDefined()

    const check = queryMock.mock.calls.find((c: unknown[]) =>
      (c[0] as string).includes('has_database_privilege')
    )
    expect(check?.[1]).toEqual([['postgres', 'template1', 'kukan'], 'kukan_citya'])
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('kukan_citya can still connect to postgres')
    )
    warn.mockRestore()
  })

  it('retains the database on Delete (no SQL at all)', async () => {
    const result = await handler({
      ...event('Delete'),
      PhysicalResourceId: 'db.example.internal/kukan_citya',
    })

    expect(result.PhysicalResourceId).toBe('db.example.internal/kukan_citya')
    expect(connectMock).not.toHaveBeenCalled()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('rejects unsafe identifiers before touching the database', async () => {
    await expect(
      handler(event('Create', { ...PROPS, DbName: 'kukan_citya; DROP TABLE x' }))
    ).rejects.toThrow(/Unsafe PostgreSQL identifier/)
    expect(connectMock).not.toHaveBeenCalled()
  })

  it('closes the connection even when a statement fails', async () => {
    queryMock.mockRejectedValue(new Error('boom'))

    await expect(handler(event('Create'))).rejects.toThrow('boom')
    expect(endMock).toHaveBeenCalled()
  })
})
