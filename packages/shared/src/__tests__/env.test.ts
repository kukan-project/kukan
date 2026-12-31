import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  envSchema,
  loadEnv,
  databaseUrl,
  postgresSsl,
  timeZoneSchema,
  cspModeSchema,
  trustedOrigins,
} from '../env'

describe('envSchema', () => {
  it('should apply defaults for optional fields', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.NODE_ENV).toBe('development')
    expect(result.data.LOG_LEVEL).toBe('info')
    expect(result.data.POSTGRES_HOST).toBe('localhost')
    expect(result.data.POSTGRES_PORT).toBe(5432)
    expect(result.data.POSTGRES_DB).toBe('kukan')
    expect(result.data.PORT).toBe(3000)
    expect(result.data.SEARCH_TYPE).toBe('opensearch')
    expect(result.data.AI_TYPE).toBe('none')
    expect(result.data.HEALTH_CHECK_ENABLED).toBe(true)
  })

  it('should read BEDROCK_INFERENCE_PROFILES as JSON and refuse anything else', () => {
    const base = { BETTER_AUTH_SECRET: 'a'.repeat(32) }
    const arn = 'arn:aws:bedrock:ap-northeast-1:123456789012:application-inference-profile/abc'
    const read = envSchema.safeParse({
      ...base,
      BEDROCK_INFERENCE_PROFILES: JSON.stringify({ 'jp.anthropic.claude-haiku-5-5': arn }),
    })
    expect(read.success && read.data.BEDROCK_INFERENCE_PROFILES).toEqual({
      'jp.anthropic.claude-haiku-5-5': arn,
    })
    const blank = envSchema.safeParse({ ...base, BEDROCK_INFERENCE_PROFILES: '' })
    expect(blank.success && blank.data.BEDROCK_INFERENCE_PROFILES).toBeUndefined()
    for (const bad of ['model=arn', '{"model":""}', '["arn"]']) {
      expect(envSchema.safeParse({ ...base, BEDROCK_INFERENCE_PROFILES: bad }).success, bad).toBe(
        false
      )
    }
  })

  it('should default TIME_ZONE to Asia/Tokyo and reject a name Intl does not know', () => {
    const base = {
      BETTER_AUTH_SECRET: 'a'.repeat(32),
    }
    const defaulted = envSchema.safeParse(base)
    expect(defaulted.success && defaulted.data.TIME_ZONE).toBe('Asia/Tokyo')
    const utc = envSchema.safeParse({ ...base, TIME_ZONE: 'UTC' })
    expect(utc.success && utc.data.TIME_ZONE).toBe('UTC')
    const blank = envSchema.safeParse({ ...base, TIME_ZONE: '' })
    expect(blank.success && blank.data.TIME_ZONE).toBe('Asia/Tokyo')
    expect(envSchema.safeParse({ ...base, TIME_ZONE: 'Tokyo' }).success).toBe(false)
  })

  it('should default CLIENT_IP_HEADER to x-forwarded-for and take a header name in any case', () => {
    const base = {
      BETTER_AUTH_SECRET: 'a'.repeat(32),
    }
    const defaulted = envSchema.safeParse(base)
    expect(defaulted.success && defaulted.data.CLIENT_IP_HEADER).toBe('x-forwarded-for')
    const edge = envSchema.safeParse({ ...base, CLIENT_IP_HEADER: 'X-Kukan-Client-IP' })
    expect(edge.success && edge.data.CLIENT_IP_HEADER).toBe('x-kukan-client-ip')
    expect(envSchema.safeParse({ ...base, CLIENT_IP_HEADER: 'x-real-ip' }).success).toBe(false)
  })

  it('should take USER_AGENT_URL as an ASCII http(s) URL, and leave it unset when blank', () => {
    const base = {
      BETTER_AUTH_SECRET: 'a'.repeat(32),
    }
    const parse = (USER_AGENT_URL: string) => envSchema.safeParse({ ...base, USER_AGENT_URL })
    const unicode = parse('https://データ.jp/カタログ')
    // A header carries ASCII only; left as typed, every request the worker made would throw
    const normalized = unicode.success ? unicode.data.USER_AGENT_URL : undefined
    expect(normalized).toMatch(/^https:\/\/xn--[a-z0-9-]+\.jp\/%E3/)
    expect(() => new Headers({ 'user-agent': `KUKAN (+${normalized})` })).not.toThrow()
    const blank = parse('')
    expect(blank.success && blank.data.USER_AGENT_URL).toBeUndefined()
    expect(parse('javascript:alert(1)').success).toBe(false)
  })

  it('should reject missing required fields', () => {
    const result = envSchema.safeParse({})

    expect(result.success).toBe(false)
    if (result.success) return
    const paths = result.error.issues.map((i) => i.path[0])
    expect(paths).toContain('BETTER_AUTH_SECRET')
  })

  it('should reject BETTER_AUTH_SECRET shorter than 32 chars', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'short',
    })

    expect(result.success).toBe(false)
  })

  it('should reject the published example BETTER_AUTH_SECRETs in production only', () => {
    const examples = [
      'change-this-to-at-least-32-characters-secret-key',
      'change-this-to-at-least-32-characters-secret',
      'test-secret-that-is-at-least-32-characters-long!',
    ]
    for (const BETTER_AUTH_SECRET of examples) {
      const production = envSchema.safeParse({ NODE_ENV: 'production', BETTER_AUTH_SECRET })
      expect(production.error?.issues).toEqual([
        expect.objectContaining({
          path: ['BETTER_AUTH_SECRET'],
          message: expect.stringContaining('openssl rand -base64 32'),
        }),
      ])
      for (const NODE_ENV of ['development', 'test']) {
        expect(envSchema.safeParse({ NODE_ENV, BETTER_AUTH_SECRET }).success).toBe(true)
      }
    }
    const generated = 'q3J8vXr0LmZ2bT7wYk5nHc1sPdE9uGf4'
    expect(
      envSchema.safeParse({ NODE_ENV: 'production', BETTER_AUTH_SECRET: generated }).success
    ).toBe(true)
  })

  it('should reject the default PostgreSQL and MinIO passwords in production, on another host', () => {
    const env = {
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: 'q3J8vXr0LmZ2bT7wYk5nHc1sPdE9uGf4',
      POSTGRES_HOST: 'postgres',
      S3_ENDPOINT: 'http://minio:9000',
      S3_SECRET_KEY: 'minioadmin',
    }
    const paths = (input: object) =>
      envSchema.safeParse(input).error?.issues.map((issue) => issue.path[0]) ?? []

    // POSTGRES_PASSWORD unset is the default too
    expect(paths(env)).toEqual(['POSTGRES_PASSWORD', 'S3_SECRET_KEY'])
    expect(paths({ ...env, POSTGRES_PASSWORD: 'generated', S3_SECRET_KEY: 'generated' })).toEqual(
      []
    )
    // An IAM role: no key at all
    expect(paths({ ...env, POSTGRES_PASSWORD: 'generated', S3_SECRET_KEY: undefined })).toEqual([])
    // A production build against the development services, as the E2E tests run it
    expect(
      paths({ ...env, POSTGRES_HOST: 'localhost', S3_ENDPOINT: 'http://localhost:9000' })
    ).toEqual([])
    expect(paths({ ...env, NODE_ENV: 'development' })).toEqual([])
  })

  it('should coerce string numbers to numbers', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      POSTGRES_PORT: '5433',
      PORT: '8080',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.POSTGRES_PORT).toBe(5433)
    expect(result.data.PORT).toBe(8080)
  })

  it('should take a non-default POSTGRES_PORT and reject one no URL can hold', () => {
    const parse = (POSTGRES_PORT: string) =>
      envSchema.safeParse({
        BETTER_AUTH_SECRET: 'a'.repeat(32),
        POSTGRES_PORT,
      })

    // A second Postgres beside the first is an ordinary thing to test against
    expect(parse('5433').success).toBe(true)
    expect(parse('65535').success).toBe(true)
    // Out of range says POSTGRES_PORT here, rather than `Invalid URL` further down
    expect(parse('65536').success).toBe(false)
    expect(parse('0').success).toBe(false)
  })

  it('should parse boolean strings correctly', () => {
    const parse = (overrides: Record<string, string>) =>
      envSchema.safeParse({
        BETTER_AUTH_SECRET: 'a'.repeat(32),
        ...overrides,
      })

    const trueResult = parse({ HEALTH_CHECK_ENABLED: '1' })
    expect(trueResult.success).toBe(true)
    if (!trueResult.success) return
    expect(trueResult.data.HEALTH_CHECK_ENABLED).toBe(true)

    const falseResult = parse({ HEALTH_CHECK_ENABLED: '0' })
    expect(falseResult.success).toBe(true)
    if (!falseResult.success) return
    expect(falseResult.data.HEALTH_CHECK_ENABLED).toBe(false)
  })

  it('should reject invalid boolean strings', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      HEALTH_CHECK_ENABLED: 'yes',
    })
    expect(result.success).toBe(false)
  })

  it('should reject invalid SEARCH_TYPE', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      SEARCH_TYPE: 'elasticsearch',
    })

    expect(result.success).toBe(false)
  })

  it('should reject invalid NODE_ENV', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      NODE_ENV: 'staging',
    })

    expect(result.success).toBe(false)
  })

  it('should treat empty AI model vars as unset (compose ${VAR:-} injects empty strings)', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      AI_EMBEDDING_MODEL: '',
      AI_EMBEDDING_DIMENSIONS: '',
      AI_COMPLETION_MODELS: '',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.AI_EMBEDDING_MODEL).toBeUndefined()
    expect(result.data.AI_EMBEDDING_DIMENSIONS).toBeUndefined()
    expect(result.data.AI_COMPLETION_MODELS).toBeUndefined()
  })

  it('should pass through non-empty AI model vars', () => {
    const result = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      AI_COMPLETION_MODELS: 'qwen3:8b,gemma4:e4b',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.AI_COMPLETION_MODELS).toBe('qwen3:8b,gemma4:e4b')
  })

  it('should validate OPENSEARCH_REPLICAS constraints', () => {
    const valid = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      OPENSEARCH_REPLICAS: '2',
    })
    expect(valid.success).toBe(true)

    const invalid = envSchema.safeParse({
      BETTER_AUTH_SECRET: 'a'.repeat(32),
      OPENSEARCH_REPLICAS: '-1',
    })
    expect(invalid.success).toBe(false)
  })
})

describe('timeZoneSchema', () => {
  // The web parses TIME_ZONE through this schema alone, without the rest of
  // envSchema, so the empty-means-default rule has to live here.
  it('should default an unset or empty value and reject an unknown name', () => {
    expect(timeZoneSchema.parse(undefined)).toBe('Asia/Tokyo')
    expect(timeZoneSchema.parse('')).toBe('Asia/Tokyo')
    expect(timeZoneSchema.parse('UTC')).toBe('UTC')
    expect(() => timeZoneSchema.parse('Tokyo')).toThrow()
  })
})

describe('cspModeSchema', () => {
  // Read by the web's proxy on its own, like timeZoneSchema
  it('should default an unset or empty value to enforce and reject anything else', () => {
    expect(cspModeSchema.parse(undefined)).toBe('enforce')
    expect(cspModeSchema.parse('')).toBe('enforce')
    expect(cspModeSchema.parse('report-only')).toBe('report-only')
    expect(() => cspModeSchema.parse('on')).toThrow()
  })
})

describe('loadEnv', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      BETTER_AUTH_SECRET: 'a'.repeat(32),
    }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('should construct DATABASE_URL from POSTGRES_* vars', () => {
    const env = loadEnv()

    expect(env.DATABASE_URL).toBe('postgresql://kukan:kukan@localhost:5432/kukan')
  })

  it('should construct DATABASE_URL with custom POSTGRES vars', () => {
    process.env.POSTGRES_HOST = 'db.example.com'
    process.env.POSTGRES_PORT = '5433'
    process.env.POSTGRES_DB = 'mydb'
    process.env.POSTGRES_USER = 'myuser'
    process.env.POSTGRES_PASSWORD = 'mypass'

    const env = loadEnv()

    expect(env.DATABASE_URL).toBe('postgresql://myuser:mypass@db.example.com:5433/mydb')
  })

  it('wakes the local worker by default in development only', () => {
    delete process.env.WORKER_WAKE_URL
    process.env.NODE_ENV = 'development'
    expect(loadEnv().WORKER_WAKE_URL).toBe('http://localhost:8080/wake')

    process.env.WORKER_WAKE_URL = 'http://worker:8080/wake'
    expect(loadEnv().WORKER_WAKE_URL).toBe('http://worker:8080/wake')

    delete process.env.WORKER_WAKE_URL
    for (const nodeEnv of ['test', 'production']) {
      process.env.NODE_ENV = nodeEnv
      expect(loadEnv().WORKER_WAKE_URL).toBeUndefined()
    }
  })

  it('databaseUrl matches what loadEnv builds', () => {
    process.env.POSTGRES_HOST = 'db.example.com'
    process.env.POSTGRES_PORT = '5433'

    expect(databaseUrl()).toBe(loadEnv().DATABASE_URL)
  })

  it('databaseUrl answers without the rest of the environment', () => {
    // The test bootstrap and drizzle-kit have no auth secret, and
    // asking them for one only breaks the migrations over an unrelated gap
    delete process.env.BETTER_AUTH_SECRET
    process.env.POSTGRES_HOST = 'db.example.com'

    expect(() => loadEnv()).toThrow()
    expect(databaseUrl()).toBe('postgresql://kukan:kukan@db.example.com:5432/kukan')
  })

  it('encodes a user and password the URL would misread, as pg decodes them', () => {
    process.env.POSTGRES_HOST = 'db.example.com'
    process.env.POSTGRES_USER = 'kukan@site'
    process.env.POSTGRES_PASSWORD = 'p#ss:w@rd/?% ='

    const url = new URL(databaseUrl())
    expect(url.hostname).toBe('db.example.com')
    expect(url.pathname).toBe('/kukan')
    expect(decodeURIComponent(url.username)).toBe('kukan@site')
    expect(decodeURIComponent(url.password)).toBe('p#ss:w@rd/?% =')
  })

  it('should throw on invalid environment', () => {
    delete process.env.BETTER_AUTH_SECRET

    expect(() => loadEnv()).toThrow()
  })
})

describe('postgresSsl', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.POSTGRES_SSLMODE
    delete process.env.POSTGRES_SSLROOTCERT
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('defaults to a plain connection', () => {
    expect(postgresSsl()).toEqual({ mode: 'disable', rootCertPath: undefined })
  })

  it('reads the bundle, an empty one as unset', () => {
    process.env.POSTGRES_SSLMODE = 'verify-full'
    process.env.POSTGRES_SSLROOTCERT = '/etc/ssl/rds-ca.crt'
    expect(postgresSsl()).toEqual({ mode: 'verify-full', rootCertPath: '/etc/ssl/rds-ca.crt' })

    process.env.POSTGRES_SSLROOTCERT = ''
    expect(postgresSsl()).toEqual({ mode: 'verify-full', rootCertPath: undefined })
  })

  it('refuses a mode it does not know', () => {
    process.env.POSTGRES_SSLMODE = 'verify-ca'
    expect(() => postgresSsl()).toThrow()
  })
})

describe('trustedOrigins', () => {
  it('reads the list as the site origin is read: trimmed, no trailing slash, no blanks', () => {
    expect(trustedOrigins(' https://a.example, https://b.example/ ,,')).toEqual([
      'https://a.example',
      'https://b.example',
    ])
  })

  it('is empty when unset', () => {
    expect(trustedOrigins(undefined)).toEqual([])
    expect(trustedOrigins('')).toEqual([])
  })
})

describe('mail settings', () => {
  const parse = (vars: Record<string, string>) =>
    envSchema.safeParse({ BETTER_AUTH_SECRET: 'x'.repeat(32), ...vars })
  const refused = (vars: Record<string, string>) =>
    parse(vars).error?.issues.map((issue) => issue.path.join('.')) ?? []
  const SMTP = { MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'noreply@example.jp', SMTP_HOST: 'relay' }

  it('sends nothing by default, empty values included', () => {
    expect(parse({}).data?.MAIL_TRANSPORT).toBe('none')
    expect(
      parse({ MAIL_TRANSPORT: '', MAIL_FROM: '', SMTP_PORT: '', SMTP_TLS: '' }).data
    ).toMatchObject({ MAIL_TRANSPORT: 'none', SMTP_PORT: 587, SMTP_TLS: 'starttls' })
  })

  it('reads a sender with or without a name', () => {
    const from = (MAIL_FROM: string) => parse({ ...SMTP, MAIL_FROM }).data?.MAIL_FROM
    expect(from('noreply@example.jp')).toEqual({ name: '', address: 'noreply@example.jp' })
    expect(from('Data, City <noreply@example.jp>')).toEqual({
      name: 'Data, City',
      address: 'noreply@example.jp',
    })
    expect(from('"公開データ" <noreply@example.jp>')?.name).toBe('公開データ')
    expect(from('A.b@Example.JP')?.address).toBe('A.b@example.jp')
    expect(refused({ ...SMTP, MAIL_FROM: 'City <not-an-address>' })).toEqual(['MAIL_FROM'])
    expect(refused({ ...SMTP, MAIL_FROM: 'a@example.jp, b@example.jp' })).toEqual(['MAIL_FROM'])
  })

  it('refuses a transport that lacks what it needs', () => {
    expect(refused({ MAIL_TRANSPORT: 'smtp' })).toEqual(['MAIL_FROM', 'SMTP_HOST'])
    expect(refused({ MAIL_TRANSPORT: 'ses' })).toEqual(['MAIL_FROM'])
    expect(refused({ MAIL_TRANSPORT: 'ses', MAIL_FROM: 'noreply@example.jp' })).toEqual([])
    expect(refused({ ...SMTP, SMTP_USER: 'u' })).toEqual(['SMTP_PASSWORD'])
    expect(refused({ ...SMTP, SMTP_PASSWORD: 'p' })).toEqual(['SMTP_USER'])
  })

  it('refuses to send credentials in the clear', () => {
    const auth = { SMTP_USER: 'u', SMTP_PASSWORD: 'p' }
    expect(refused({ ...SMTP, ...auth })).toEqual([])
    expect(refused({ ...SMTP, ...auth, SMTP_TLS: 'none' })).toEqual(['SMTP_TLS'])
    expect(refused({ ...SMTP, SMTP_TLS: 'none' })).toEqual([])
  })
})

describe('the malware scan settings', () => {
  it.each([
    [{}, false],
    [{ MALWARE_SCAN: '' }, false],
    [{ MALWARE_SCAN: 'false' }, false],
    [{ MALWARE_SCAN: 'true' }, true],
  ])('reads %o as %s, with ClamAV unless the deployment names another', (vars, on) => {
    expect(envSchema.parse({ BETTER_AUTH_SECRET: 'x'.repeat(32), ...vars })).toMatchObject({
      MALWARE_SCAN: on,
      MALWARE_SCANNER: 'clamav',
    })
  })
})
