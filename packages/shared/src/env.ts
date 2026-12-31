/**
 * KUKAN Environment Variable Validation
 * Zod-based type-safe environment configuration
 */

import { z } from 'zod'
import { passwordMinScoreSchema } from './password-strength'
import { AI_PROVIDERS } from './ai-usage'
import { CLIENT_IP_HEADERS } from './client-ip'
import { MALWARE_SCANNERS } from './malware-scan'
import { trimTrailing } from './utils'

const booleanString = z.preprocess(
  (v) => (typeof v === 'string' ? v : String(v)),
  z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')
)

/**
 * Emit `<meta name="generator" content="KUKAN">` on every page, so whoever
 * surveys catalogs can tell this is one. The product only, never the release
 * (ADR-070). Exported for the web, which reads this one variable rather than
 * `loadEnv()`: metadata is also rendered by `next build`, where the secrets the
 * full schema demands are unset.
 */
export const generatorMetaEnabledSchema = booleanString.default(true)

/**
 * OPENSEARCH_INDEX_PREFIX when unset. The infra grants a single-site
 * deployment's task roles `<this>-search*` in OpenSearch (ADR-069).
 */
export const DEFAULT_OPENSEARCH_INDEX_PREFIX = 'kukan'

/** Optional value where '' means unset — compose `${VAR:-}` injects empty strings */
const emptyAsUndefined = (v: unknown) => (v === '' ? undefined : v)

/** What draws an Office file's original on its resource page (ADR-065). */
export const OFFICE_PREVIEW_VIEWERS = ['ibis-office', 'office-online'] as const
export type OfficePreviewViewer = (typeof OFFICE_PREVIEW_VIEWERS)[number]

/**
 * `ibis-office` draws it in the viewer's browser, so a private file and a
 * closed network are no obstacle; `office-online` hands the file's URL to
 * Microsoft's viewer. Exported for the web, which reads this one
 * variable rather than `loadEnv()`, as with the generator meta.
 */
export const officePreviewViewerSchema = z.preprocess(
  emptyAsUndefined,
  z.enum(OFFICE_PREVIEW_VIEWERS).default('ibis-office')
)

/** How the pages' Content-Security-Policy is sent (ADR-071). */
export const CSP_MODES = ['report-only', 'enforce'] as const
export type CspMode = (typeof CSP_MODES)[number]
/** What an unset CSP_MODE means, in the web and in infra alike. */
export const DEFAULT_CSP_MODE: CspMode = 'enforce'

/**
 * `report-only` sends the full policy as Content-Security-Policy-Report-Only
 * beside the enforced `frame-src` and directives the pages have no use for, so
 * a violation shows in the browser's console without blocking; `enforce` sends
 * the full policy as Content-Security-Policy. Exported for the web, which reads
 * this one variable rather than `loadEnv()`, as with the Office viewer.
 */
export const cspModeSchema = z.preprocess(
  emptyAsUndefined,
  z.enum(CSP_MODES).default(DEFAULT_CSP_MODE)
)

const parseJsonOr = (v: string): unknown => {
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

/** What an unset TRASH_RETENTION_DAYS means */
export const DEFAULT_TRASH_RETENTION_DAYS = 30

/** What an unset SIGN_IN_LOG_RETENTION_DAYS means */
export const DEFAULT_SIGN_IN_LOG_RETENTION_DAYS = 365

/** What an unset AUDIT_LOG_RETENTION_DAYS means: three years */
export const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 1095

/** Days, where 0 is "for good". Bounded so a date can hold it. */
const retentionDays = (fallback: number) =>
  z.preprocess(emptyAsUndefined, z.coerce.number().int().min(0).max(36_500).default(fallback))

/** Shared with infra, which refuses a bad value at synth */
export const trashRetentionDaysSchema = retentionDays(DEFAULT_TRASH_RETENTION_DAYS)
export const signInLogRetentionDaysSchema = retentionDays(DEFAULT_SIGN_IN_LOG_RETENTION_DAYS)
export const auditLogRetentionDaysSchema = retentionDays(DEFAULT_AUDIT_LOG_RETENTION_DAYS)

/** A number with a default, where '' (compose `${VAR:-}`) means unset rather than 0 */
const numberOr = (fallback: number) =>
  z.preprocess(emptyAsUndefined, z.coerce.number().default(fallback))

/** Where Postgres is. Its own schema so that {@link databaseUrl} can answer
 *  without the rest of the environment having to be present. */
const postgresSchema = z.object({
  POSTGRES_HOST: z.string().default('localhost'),
  // Bounded, so that a port no URL can hold is refused by name here rather than
  // surfacing further down as `Invalid URL` against the whole string.
  POSTGRES_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  POSTGRES_DB: z.string().default('kukan'),
  POSTGRES_USER: z.string().default('kukan'),
  POSTGRES_PASSWORD: z.string().default('kukan'),
  // libpq's names: `require` encrypts without checking who answers, `verify-full`
  // checks the certificate chain and the host name
  POSTGRES_SSLMODE: z.enum(['disable', 'require', 'verify-full']).default('disable'),
  // CA bundle for `verify-full`; unset → Node's own trust store
  POSTGRES_SSLROOTCERT: z.preprocess(emptyAsUndefined, z.string().optional()),
})

/**
 * `a@example.jp` or `Name <a@example.jp>`, read into its parts here: left to a
 * mail library, a comma in the name would make two senders of it. Shared with
 * infra, which refuses a bad one at synth and allows sending as this address
 * alone: the domain is lowercased because IAM compares case.
 */
export const mailboxSchema = z.string().transform((value, ctx) => {
  const named = value.match(/^([^<>\r\n]*)<([^<>]*)>\s*$/)
  const address = z.email().safeParse((named?.[2] ?? value).trim())
  if (!address.success) {
    ctx.addIssue({ code: 'custom', message: 'must be `address` or `Name <address>`' })
    return z.NEVER
  }
  const name = (named?.[1] ?? '').trim().replace(/^"(.*)"$/, '$1')
  const at = address.data.lastIndexOf('@')
  return { name, address: address.data.slice(0, at) + address.data.slice(at).toLowerCase() }
})

const optionalMailbox = z.preprocess(emptyAsUndefined, mailboxSchema.optional())

/** True for a name Intl resolves, e.g. `Asia/Tokyo` or `UTC`. */
export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

export const DEFAULT_TIME_ZONE = 'Asia/Tokyo'

/**
 * The zone the web prerenders times in. The browser reformats them in the
 * viewer's zone once it runs; this one is what viewers see first, and what a
 * crawler reads. Exported on its own because the web reads TIME_ZONE without
 * the rest of the schema, and CDK validates the value at synth.
 */
export const timeZoneSchema = z.preprocess(
  // Empty means unset, as with the AI vars below: `TIME_ZONE=` is the default.
  emptyAsUndefined,
  z.string().refine(isTimeZone, 'must be an IANA time zone name').default(DEFAULT_TIME_ZONE)
)

/**
 * Auth secrets that have appeared in this repository as examples or test
 * fixtures. Each is long enough for `min(32)`, so a copied `.env` would boot a
 * production server that signs sessions with a value anyone can read.
 */
const PLACEHOLDER_AUTH_SECRETS: ReadonlySet<string> = new Set([
  'change-this-to-at-least-32-characters-secret-key',
  'change-this-to-at-least-32-characters-secret',
  'test-secret-that-is-at-least-32-characters-long!',
])

const envObject = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  ...postgresSchema.shape,
  // DB Connection Pool — Web
  WEB_DB_POOL_MAX: numberOr(5),
  WEB_DB_POOL_IDLE_TIMEOUT_MS: numberOr(30_000),
  WEB_DB_POOL_CONNECTION_TIMEOUT_MS: numberOr(3_000),
  // DB Connection Pool — Worker
  WORKER_DB_POOL_MAX: numberOr(5),
  WORKER_DB_POOL_IDLE_TIMEOUT_MS: numberOr(10_000),
  WORKER_DB_POOL_CONNECTION_TIMEOUT_MS: numberOr(30_000),
  // Jobs one worker runs at once; unset, derived from WORKER_DB_POOL_MAX (ADR-058 §7)
  WORKER_CONCURRENCY: z.preprocess(emptyAsUndefined, z.coerce.number().int().min(1).optional()),
  PORT: z.coerce.number().default(3000),

  // Storage (S3-compatible: AWS S3 or MinIO, determined by S3_ENDPOINT)
  S3_BUCKET: z.string().default('kukan-dev'),
  S3_REGION: z.string().default('ap-northeast-1'),
  S3_ENDPOINT: z.string().optional(), // MinIO: http://localhost:9000, S3: omit (use default)
  S3_ACCESS_KEY: z.string().optional(), // MinIO: required, S3: use IAM role
  S3_SECRET_KEY: z.string().optional(), // MinIO: required, S3: use IAM role

  // Search (opensearch recommended; postgres fallback for cost savings)
  SEARCH_TYPE: z.enum(['opensearch', 'postgres']).default('opensearch'),
  OPENSEARCH_URL: z.string().default('http://localhost:9200'),
  OPENSEARCH_REPLICAS: z.coerce.number().int().min(0).default(0),
  // Index name prefix (`<prefix>-search`). Per-site isolation on a shared
  // OpenSearch domain (ADR-041)
  OPENSEARCH_INDEX_PREFIX: z.string().default(DEFAULT_OPENSEARCH_INDEX_PREFIX),
  // Sign requests with SigV4 for this region, as the task's IAM role (Amazon
  // OpenSearch Service). Unset → unsigned, for a self-hosted cluster
  OPENSEARCH_AWS_REGION: z.preprocess(emptyAsUndefined, z.string().optional()),
  // Minimum cosine similarity for vector-search hits. Omit → the embedding
  // model's measured recommendation (EmbeddingInfo.recommendedMinSimilarity),
  // falling back to 0.45 for unmeasured models
  SEARCH_VECTOR_MIN_SIMILARITY: z.coerce.number().min(-1).max(1).optional(),

  // Queue (ADR-058). The jobs are in the database; this is where the web tells
  // the worker to look. Unset → no signal, and a job waits for the worker's
  // next start or hourly sweep — except in development (`loadEnv`).
  WORKER_WAKE_URL: z.preprocess(emptyAsUndefined, z.string().url().optional()),
  // The site the worker reports its waiting jobs for, as a CloudWatch metric
  // to scale on (ADR-058 §4). Set by the AWS deployment where the worker
  // scales; unset → nothing is reported.
  WORKER_METRIC_SITE: z.preprocess(emptyAsUndefined, z.string().optional()),

  // Health Check
  HEALTH_CHECK_ENABLED: booleanString.default(true),
  // Refuse resource URLs on private networks (10/8, 172.16/12, 192.168/16,
  // 100.64/10, fc00::/7) as well as loopback and link-local. Off by default:
  // an intranet deployment keeps its resources there. The CDK stack turns it
  // on, where the worker has no route to anyone's intranet.
  FETCH_DENY_PRIVATE_NETWORKS: booleanString.default(false),
  // More hosts a resource URL may not name, comma-separated: internal services
  // the worker does not itself talk to but can reach (Compose: the dashboards).
  // The worker's own services are refused without being listed.
  FETCH_DENY_HOSTS: z.preprocess(emptyAsUndefined, z.string().optional()),
  HEALTH_CHECK_CRON: z.string().default('*/5 * * * *'),
  HEALTH_CHECK_STALENESS_HOURS: z.coerce.number().default(24),
  HEALTH_CHECK_FULL_FETCH_INTERVAL_HOURS: z.coerce.number().default(168),

  // AI
  AI_TYPE: z.enum([...AI_PROVIDERS, 'none']).default('none'),
  AI_EMBEDDING_MODEL: z.preprocess(emptyAsUndefined, z.string().optional()), // adapter defaults: Cohere Embed v4 / bge-m3 / text-embedding-3-small
  AI_EMBEDDING_DIMENSIONS: z.preprocess(
    emptyAsUndefined,
    z.coerce.number().int().positive().optional()
  ),
  AI_COMPLETION_MODELS: z.preprocess(emptyAsUndefined, z.string().optional()), // comma-separated allow-list = picker options, first = default; omit → built-in default
  // Automatic resource abstracts (ADR-053): the model to write them with, and
  // by its absence the switch that turns them off.
  //
  // One setting rather than a flag and a model, because they are one decision —
  // what this deployment will spend on abstracts — and it belongs to whoever
  // pays for the inference rather than to the administrator who would flip a
  // toggle. Choosing between models is a threefold difference in the bill and,
  // measured, the difference between reading a scan and inventing one, so it is
  // not a thing to leave to whatever happens to be first in the allow-list.
  //
  // Unset writes nothing and costs nothing; a site that sets it later builds
  // the abstracts by reprocessing. Must name a model from AI_COMPLETION_MODELS.
  // The generation language stays a runtime setting: language is free, the
  // model is money.
  AI_SUMMARY_MODEL: z.preprocess(emptyAsUndefined, z.string().optional()),
  BEDROCK_REGION: z.string().default('ap-northeast-1'),
  // JSON of model ID → the site's application inference profile ARN, called in
  // place of the model ID so the bill carries the site's cost allocation tags.
  // Set by the CDK stack; unset → the model IDs are called.
  BEDROCK_INFERENCE_PROFILES: z.preprocess(
    // Malformed JSON stays a string, for the record check to refuse
    (v) => (v === '' ? undefined : typeof v === 'string' ? parseJsonOr(v) : v),
    z.record(z.string(), z.string().min(1)).optional()
  ),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  // Default matches the compose-mapped host port (11435 — avoids colliding
  // with a natively installed Ollama). Native install: set to :11434.
  OLLAMA_URL: z.string().default('http://localhost:11435'),

  // Mail (ADR-083). `none` sends nothing, and the features that need it stay off
  MAIL_TRANSPORT: z.preprocess(emptyAsUndefined, z.enum(['none', 'smtp', 'ses']).default('none')),
  MAIL_FROM: optionalMailbox,
  MAIL_REPLY_TO: optionalMailbox,
  SMTP_HOST: z.preprocess(emptyAsUndefined, z.string().optional()),
  SMTP_PORT: z.preprocess(emptyAsUndefined, z.coerce.number().int().min(1).max(65535).default(587)),
  // STARTTLS required, TLS from the start, or no encryption
  SMTP_TLS: z.preprocess(emptyAsUndefined, z.enum(['starttls', 'tls', 'none']).default('starttls')),
  SMTP_USER: z.preprocess(emptyAsUndefined, z.string().optional()),
  SMTP_PASSWORD: z.preprocess(emptyAsUndefined, z.string().optional()),
  SES_REGION: z.preprocess(emptyAsUndefined, z.string().default('ap-northeast-1')),

  // Scanning registered files for malware (ADR-088); read by the web, which
  // holds an upload back, and the worker, which scans it
  MALWARE_SCAN: z.preprocess(emptyAsUndefined, booleanString.default(false)),
  // Set by the deployment, not by who runs it
  MALWARE_SCANNER: z.preprocess(emptyAsUndefined, z.enum(MALWARE_SCANNERS).default('clamav')),
  CLAMAV_HOST: z.preprocess(emptyAsUndefined, z.string().default('localhost')),
  CLAMAV_PORT: z.preprocess(
    emptyAsUndefined,
    z.coerce.number().int().min(1).max(65535).default(3310)
  ),

  // Auth
  BETTER_AUTH_SECRET: z.string().min(32),
  PASSWORD_MIN_SCORE: passwordMinScoreSchema,
  BETTER_AUTH_URL: z
    .url()
    .default(
      process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000'
    ),

  // The header the sign-in rate limits and the per-caller query limits read the
  // client's IP from (client-ip.ts)
  // Lowercased: a header name is case-insensitive, and Better Auth looks it up as given
  CLIENT_IP_HEADER: z.preprocess(
    (v) => (typeof v === 'string' ? v.toLowerCase() : v),
    z.enum(CLIENT_IP_HEADERS).default('x-forwarded-for')
  ),

  TIME_ZONE: timeZoneSchema,

  // Days a deleted dataset or resource stays in the trash before it is purged;
  // 0 keeps it for good (ADR-082). The worker purges and the web says when, so
  // both take it
  TRASH_RETENTION_DAYS: trashRetentionDaysSchema,

  // Days the record of sign-ins is kept; 0 keeps it for good (ADR-084). Read by
  // the worker, which deletes
  SIGN_IN_LOG_RETENTION_DAYS: signInLogRetentionDaysSchema,
  /** Days an audit_log row is kept; 0 keeps it for good (ADR-085). Read by the worker. */
  AUDIT_LOG_RETENTION_DAYS: auditLogRetentionDaysSchema,

  /**
   * The site the worker names in its User-Agent, so the operator of a server it
   * fetches from can reach whoever runs this catalog. Unset, it names only
   * itself: whether the site is public is not something the worker can tell
   * from its own address, so a closed site's URL is never sent unless asked.
   */
  // Normalized: a header carries ASCII only, so a Unicode host becomes punycode
  // here instead of failing every request the worker makes
  USER_AGENT_URL: z.preprocess(
    emptyAsUndefined,
    z
      .url({ protocol: /^https?$/ })
      .transform((url) => new URL(url).href)
      .optional()
  ),

  GENERATOR_META_ENABLED: generatorMetaEnabledSchema,
  OFFICE_PREVIEW_VIEWER: officePreviewViewerSchema,
  CSP_MODE: cspModeSchema,

  // GA4 Analytics (optional — dashboard disabled when not set)
  GA4_PROPERTY_ID: z.string().optional(),
  GA4_CLIENT_EMAIL: z.string().optional(),
  GA4_PRIVATE_KEY: z.string().optional(),
})

/** Whether a host is this machine: the development services, as a local production build uses them. */
function isLocalHost(host: string | undefined): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

/** Refuse at startup what would otherwise fail one message at a time. */
function checkMail(env: z.infer<typeof envObject>, ctx: z.RefinementCtx): void {
  const refuse = (name: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [name], message: `${name} ${message}` })
  if (env.MAIL_TRANSPORT === 'none') return
  if (!env.MAIL_FROM) refuse('MAIL_FROM', `is required when MAIL_TRANSPORT=${env.MAIL_TRANSPORT}`)
  if (env.MAIL_TRANSPORT !== 'smtp') return
  if (!env.SMTP_HOST) refuse('SMTP_HOST', 'is required when MAIL_TRANSPORT=smtp')
  if (env.SMTP_USER && !env.SMTP_PASSWORD) refuse('SMTP_PASSWORD', 'is required with SMTP_USER')
  if (env.SMTP_PASSWORD && !env.SMTP_USER) refuse('SMTP_USER', 'is required with SMTP_PASSWORD')
  if (env.SMTP_TLS === 'none' && env.SMTP_PASSWORD) {
    refuse('SMTP_TLS', 'must not be none with SMTP_PASSWORD, which would be sent in the clear')
  }
}

export const envSchema = envObject.superRefine((env, ctx) => {
  checkMail(env, ctx)
  // Production only: development and the tests keep using the examples
  if (env.NODE_ENV === 'production' && PLACEHOLDER_AUTH_SECRETS.has(env.BETTER_AUTH_SECRET)) {
    ctx.addIssue({
      code: 'custom',
      path: ['BETTER_AUTH_SECRET'],
      message:
        'BETTER_AUTH_SECRET is a published example value; generate one with `openssl rand -base64 32`',
    })
  }
  if (env.NODE_ENV !== 'production') return
  // What compose.yml gives PostgreSQL and MinIO when no password is set
  if (env.POSTGRES_PASSWORD === 'kukan' && !isLocalHost(env.POSTGRES_HOST)) {
    ctx.addIssue({
      code: 'custom',
      path: ['POSTGRES_PASSWORD'],
      message:
        'POSTGRES_PASSWORD is the published default; generate one with `openssl rand -hex 24`, ' +
        'and change it in an existing database first (\\password in psql)',
    })
  }
  if (
    env.S3_SECRET_KEY === 'minioadmin' &&
    !isLocalHost(URL.parse(env.S3_ENDPOINT ?? '')?.hostname)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['S3_SECRET_KEY'],
      message:
        'S3_SECRET_KEY is the published default; with Compose, set MINIO_ROOT_PASSWORD ' +
        '(generate it with `openssl rand -hex 24`) and leave S3_SECRET_KEY empty',
    })
  }
})

export type Env = z.infer<typeof envSchema> & {
  DATABASE_URL: string
}

/**
 * How long a version-pinned OData page may be held (seconds), by anything that
 * holds it — the origin says it in `Cache-Control`, CloudFront caps its
 * behaviour at it.
 *
 * The bound is not staleness but withdrawal. Three things take a published page
 * away — purging the version being served (which moves serving to an older one),
 * making the dataset private, and deleting the resource — and in all three the
 * origin refuses from that moment while a copy already in a cache does not.
 * Purging an *older* version is not among them: the feed never served it.
 *
 * A purge is a deletion in what the catalogue promises (ADR-026, ADR-055), so
 * the window is minutes rather than the day the bytes' immutability would
 * justify. One number, because the TTL that matters is the longest anyone
 * applies.
 */
export const PINNED_PAGE_MAX_AGE_S = 600

/**
 * The origin this deployment answers on, without a trailing slash.
 *
 * `BETTER_AUTH_URL` is where it is configured — CDK sets it per site to the
 * custom domain or the distribution's own name — and it is read for more than
 * auth: the web app's metadata base and the OData feed's context and next links
 * are both statements about the same origin, and a link built from the request
 * instead would carry the load balancer's name (ADR-055).
 *
 * TODO: a dedicated SITE_URL would say what this is for; until then, one
 * function so the reading is in one place rather than spelled out per caller.
 */
export function publicOrigin(env: Pick<Env, 'BETTER_AUTH_URL'>): string {
  return trimTrailing(env.BETTER_AUTH_URL, '/')
}

/**
 * The other origins the site is reached under (TRUSTED_ORIGINS, comma-separated),
 * spelled as `publicOrigin` spells the site's own. One reading for the three
 * that trust them — sign-in, CORS and the pages' CSP — so a stray space or a
 * trailing slash cannot have one trust a name the others refuse.
 */
export function trustedOrigins(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((origin) => trimTrailing(origin.trim(), '/'))
    .filter(Boolean)
}

/**
 * Load and validate environment variables.
 * DATABASE_URL is always constructed from POSTGRES_* variables.
 * @returns Validated environment configuration
 * @throws {z.ZodError} if validation fails
 */
export function loadEnv(): Env {
  const parsed = envSchema.parse(process.env)
  return {
    ...parsed,
    DATABASE_URL: urlFrom(parsed),
    WORKER_WAKE_URL: parsed.WORKER_WAKE_URL ?? devWakeUrl(parsed.NODE_ENV),
  }
}

/**
 * Where `pnpm dev` runs the worker, so a `.env` from before ADR-058 still
 * wakes it. Development only: production deployments set it, and under test
 * it would signal whatever dev worker happens to be running.
 */
function devWakeUrl(nodeEnv: Env['NODE_ENV']): string | undefined {
  return nodeEnv === 'development' ? 'http://localhost:8080/wake' : undefined
}

function urlFrom(p: z.infer<typeof postgresSchema>): string {
  // Encoded, or a `#`, `@` or `/` in a password moves where the URL says the
  // host is; pg decodes both back
  const user = encodeURIComponent(p.POSTGRES_USER)
  const password = encodeURIComponent(p.POSTGRES_PASSWORD)
  return `postgresql://${user}:${password}@${p.POSTGRES_HOST}:${p.POSTGRES_PORT}/${p.POSTGRES_DB}`
}

/**
 * The same DATABASE_URL {@link loadEnv} builds, for callers that need the
 * database and nothing else.
 *
 * The test bootstrap and drizzle-kit are not services: demanding an auth secret
 * of them, as the full schema does, only means an unrelated gap in `.env` stops
 * the migrations or the suite. They still must not invent their
 * own reading of POSTGRES_* — that is how the tests came to sit on localhost
 * while the project pointed elsewhere.
 */
export function databaseUrl(): string {
  return urlFrom(postgresSchema.parse(process.env))
}

/** POSTGRES_SSLMODE and its CA bundle, read as {@link databaseUrl} reads the rest. */
export function postgresSsl(): {
  mode: z.infer<typeof postgresSchema>['POSTGRES_SSLMODE']
  rootCertPath?: string
} {
  const p = postgresSchema.parse(process.env)
  return { mode: p.POSTGRES_SSLMODE, rootCertPath: p.POSTGRES_SSLROOTCERT }
}
