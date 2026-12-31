/**
 * Test app factory for integration tests.
 *
 * Creates a Hono app with real DB but bypasses Better Auth and adapter initialization.
 * Routes are mounted manually so each test file can pick which routes to test.
 */
import { inject } from 'vitest'
import { testDatabaseName, testDatabaseUrl } from '@kukan/db-testing'
import { vi } from 'vitest'
import { Hono } from 'hono'
import { Request as NextLikeRequest } from 'undici'
import type { Readable } from 'node:stream'
import type { Database } from '@kukan/db'
import { NoOpAIAdapter, meterAI, type AIAdapter } from '@kukan/ai-adapter'
import { PostgresSearchAdapter, type SearchAdapter } from '@kukan/search-adapter'
import type { JobQueue } from '@kukan/queue'
import type { StorageAdapter } from '@kukan/storage-adapter'
import type { AnalyticsService } from '../../services/analytics-service'
import { SystemSettingService } from '../../services/system-setting'
import { SsoProviderService } from '../../services/sso-provider-service'
import { errorHandler } from '../../middleware/error-handler'
import { releaseUnreadBody } from '../../middleware/unread-body'
import { retireConnection } from '../../middleware/retire-connection'
import { limitBody } from '../../middleware/body-limit'
import { createLogger, type Env, type Logger } from '@kukan/shared'
import type { Auth } from '../../auth/auth'

import { packagesRouter } from '../../routes/packages'
import { organizationsRouter } from '../../routes/organizations'
import { groupsRouter } from '../../routes/groups'
import { tagsRouter } from '../../routes/tags'
import { resourcesRouter } from '../../routes/resources'
import { adminRouter } from '../../routes/admin'
import { usersRouter } from '../../routes/users'
import { apiTokensRouter } from '../../routes/api-tokens'
import { ckanCompatRouter } from '../../routes/ckan-compat'
import { sitemapRouter } from '../../routes/sitemap'
import { announcementsRouter } from '../../routes/announcements'
import { siteRouter } from '../../routes/site'
import { passagesRouter } from '../../routes/passages'
import { mcpRouter } from '../../routes/mcp'
import { odataRouter } from '../../routes/odata'
import { ODATA_BASE_PATH, SITEMAP_BASE_PATH } from '@kukan/shared'

// Minimal mock adapters (search/storage are no-ops for route tests)
export const mockSearch: SearchAdapter = {
  search: async () => ({ items: [], total: 0, offset: 0, limit: 20 }),
  deletePackage: async () => {},
  bulkIndexPackages: async () => {},
  deleteAllPackages: async () => {},
  deleteResources: vi.fn(async () => {}),
  bulkIndexResources: vi.fn(async () => {}),
  deleteAllResources: async () => {},
  sumResourceCount: async () => 0,
  indexedContentResources: async () => [],
  countIndexedContentResources: async () => 0,
  indexedDocumentIds: async () => [],
  pendingRepair: async () => null,
  markRepaired: async () => {},
  analysisStale: async () => false,
  reanalyseIndex: async () => null,
  getIndexStats: async () => null,
  indexContent: async () => {},
  deleteContent: vi.fn(async () => {}),
  deleteAllContents: async () => {},
  getDocument: async () => null,
  browseDocuments: async () => null,
  getContentChunks: async () => [],
  browseContentsByResource: async () => ({ items: [], total: 0, offset: 0, limit: 20 }),
  fetchContentHighlights: async () => ({}),
}

/**
 * A search that ranks `ids` whatever it is asked, paging through them — an
 * index that has yet to hear of a write, such as a dataset made private, for
 * checking that the database has the last word on what is served.
 */
export function rankingSearch(ids: string[]): SearchAdapter {
  return {
    ...mockSearch,
    search: async ({ offset = 0, limit = 20 }) => ({
      items: ids.slice(offset, offset + limit).map((id) => ({ id, name: '' })),
      total: ids.length,
      offset,
      limit,
    }),
  }
}

export const mockStorage: StorageAdapter = {
  // Drained like the real adapter would: a streamed upload's parser waits on
  // the consumer, and one that never reads would hold the request open.
  upload: async (_key: string, body: Buffer | Readable) => {
    if (!Buffer.isBuffer(body)) for await (const _chunk of body) void _chunk
  },
  download: async () => {
    const err = new Error('The specified key does not exist.')
    err.name = 'NoSuchKey'
    throw err
  },
  // No object behind it: the suites that read one give their own adapter
  readUrl: (key: string) => `s3://test-bucket/${key}`,
  downloadRange: async () => {
    const err = new Error('The specified key does not exist.')
    err.name = 'NoSuchKey'
    throw err
  },
  delete: async () => {},
  copy: async () => {},
  list: async () => ({ objects: [] }),
  deleteByPrefix: async () => 0,
  getSignedUrl: async () => 'file:///test',
  getSignedUploadUrl: async () => 'https://minio.test/upload?signed=true',
  head: async () => ({ size: 1024 }),
  tags: async () => ({}),
  removeTag: async () => {},
  deleteMany: async (keys: string[]) => keys,
}

/**
 * A queue mock's `transaction`: the real transaction on the handle given,
 * without the wake — the queue's own suite covers that.
 */
export function mockTransaction() {
  // Cast: a mock does not keep the method's type parameter
  return vi.fn<JobQueue['transaction']>((db, fn) =>
    db.transaction(fn)
  ) as unknown as JobQueue['transaction']
}

export const mockQueue: JobQueue = {
  enqueue: vi.fn().mockResolvedValue('mock-job-id'),
  enqueueMany: vi.fn().mockResolvedValue([]),
  transaction: mockTransaction(),
  countJobs: vi.fn(),
  listJobs: vi.fn(),
  retryDead: vi.fn(),
  reviveDead: vi.fn(),
  deleteDead: vi.fn(),
  pruneDead: vi.fn(),
  process: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
}

/** Completion-capable AI stub for AI-suggest tests (ADR-040) */
export function mockCompletionAi(complete: AIAdapter['complete'] = async () => '{}') {
  return {
    getEmbeddingInfo: () => null,
    getCompletionInfo: () => ({
      provider: 'ollama',
      defaultModel: 'gemma4:e4b',
      allowlist: ['gemma4:e4b', 'qwen3:8b'],
    }),
    listCompletionModels: async () => ['gemma4:e4b', 'qwen3:8b'],
    complete,
    // What Bedrock takes, which is what the abstract paths are written against
    // (ADR-053). PPT is deliberately absent: no provider reads it.
    getDocumentInfo: () => ({
      documentFormats: ['csv', 'doc', 'docx', 'html', 'md', 'pdf', 'txt', 'xls', 'xlsx'],
      imageFormats: ['gif', 'jpeg', 'png', 'webp'],
      maxImageBytes: 5 * 1024 * 1024,
    }),
  } as unknown as AIAdapter
}

const mockAuth = {
  api: {
    createUser: vi
      .fn()
      .mockResolvedValue({ id: 'new-user-id', name: 'created', email: 'created@example.com' }),
  },
} as unknown as Auth

export const testEnv = {
  NODE_ENV: 'test',
  PORT: 3000,
  DATABASE_URL: testDatabaseUrl(testDatabaseName(inject('testDbPrefix'))),
  SEARCH_TYPE: 'postgres',
  OPENSEARCH_URL: 'http://localhost:9200',
  AI_TYPE: 'none',
  TIME_ZONE: 'Asia/Tokyo',
  BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long!',
  BETTER_AUTH_URL: 'http://localhost:3000',
  CLIENT_IP_HEADER: 'x-forwarded-for',
} as unknown as Env

/** Default sysadmin user for tests. Set `user: null` to test unauthenticated access. */
export const defaultTestUser = {
  id: '00000000-0000-0000-0000-000000000001',
  email: 'test-admin@example.com',
  name: 'test-admin',
  displayName: null,
  sysadmin: true,
  sessionId: 'test-session',
}

interface TestAppOverrides {
  search?: SearchAdapter
  /** Override the AI adapter (e.g. an embedding-capable stub for hybrid-search tests).
   *  Metered to nowhere, so the stub sees the calls as a provider would. */
  ai?: AIAdapter
  /** Override the storage adapter (e.g. to return actual file content in preview tests). */
  storage?: StorageAdapter
  /** Override the authenticated user. Pass `null` for unauthenticated. */
  user?: {
    id: string
    email: string
    name: string
    displayName?: string | null
    sysadmin: boolean
    authMethod?: 'session' | 'token'
    sessionId?: string
  } | null
  /** Override the auth instance (for testing admin user creation). */
  auth?: Auth
  /** Override the analytics service. Pass `null` to simulate unconfigured GA4. */
  analytics?: AnalyticsService | null
  /** Environment overrides, for the flags routes gate on (e.g. AI_SUMMARY_MODEL) */
  env?: Partial<Env>
  /** Override the queue (e.g. a real one, where the job table has to answer). */
  queue?: JobQueue
  /** Override the silent logger, to watch what is logged. */
  logger?: Logger
}

/**
 * A request as Next.js hands it to the API's route: a Request of another class
 * than the global one (npm's undici standing in), with a body stream on every
 * method but GET and HEAD, empty where nothing was sent.
 */
function asNextRequest(req: Request): Request {
  const sendsBody = req.method !== 'GET' && req.method !== 'HEAD'
  return new NextLikeRequest(req.url, {
    method: req.method,
    headers: [...req.headers],
    body: sendsBody ? (req.body ?? new ReadableStream({ start: (c) => c.close() })) : undefined,
    duplex: 'half',
    signal: req.signal,
  }) as unknown as Request
}

export function createTestApp(db: Database, overrides?: TestAppOverrides) {
  const app = new Hono()
  // app.request() goes through app.fetch, so every suite reaches the API the
  // way the web app does rather than with a Request the runtime made itself
  const fetch = app.fetch
  app.fetch = (req, ...rest) => fetch(asNextRequest(req), ...rest)

  const testUser = overrides?.user === null ? undefined : (overrides?.user ?? defaultTestUser)

  const testLogger = overrides?.logger ?? createLogger({ name: 'test', level: 'silent' })

  // Fresh instance per app so the read cache never leaks across test files
  const settings = new SystemSettingService(db)
  const ssoProviders = new SsoProviderService(db)

  // Outermost, as in the real app
  app.use('*', releaseUnreadBody)

  // Inject context
  app.use('*', async (c, next) => {
    c.set('db', db)
    c.set('search', overrides?.search ?? mockSearch)
    c.set('dbSearch', new PostgresSearchAdapter(db))
    c.set('storage', overrides?.storage ?? mockStorage)
    c.set('queue', overrides?.queue ?? mockQueue)
    c.set(
      'ai',
      meterAI(overrides?.ai ?? new NoOpAIAdapter(), () => {})
    )
    c.set('auth', overrides?.auth ?? mockAuth)
    c.set('env', overrides?.env ? { ...testEnv, ...overrides.env } : testEnv)
    c.set('logger', testLogger)
    c.set('analytics', overrides?.analytics ?? null)
    c.set('settings', settings)
    c.set('ssoProviders', ssoProviders)
    c.set('requestId', 'test-request-id')
    if (testUser) c.set('user', { displayName: null, authMethod: 'session', ...testUser })
    await next()
  })

  app.onError(errorHandler)
  // Global in the real app, and route behaviour depends on them: a refused
  // upload has to say the connection is closing, and no body is unbounded.
  app.use('*', retireConnection)
  app.use('/api/*', limitBody)

  // Health check
  app.get('/api/health', (c) => {
    return c.json({ status: 'ok', timestamp: new Date().toISOString() })
  })

  // Mount API v1 routes
  const apiV1 = new Hono()
  apiV1.route('/organizations', organizationsRouter)
  apiV1.route('/packages', packagesRouter)
  apiV1.route('/resources', resourcesRouter)
  apiV1.route('/groups', groupsRouter)
  apiV1.route('/tags', tagsRouter)
  apiV1.route('/admin', adminRouter)
  apiV1.route('/users', usersRouter)
  apiV1.route('/api-tokens', apiTokensRouter)
  apiV1.route('/announcements', announcementsRouter)
  apiV1.route('/passages', passagesRouter)
  apiV1.route('/site', siteRouter)
  app.route('/api/v1', apiV1)

  // MCP server
  app.route('/api/mcp', mcpRouter)

  // CKAN compat
  app.route('/api/3/action', ckanCompatRouter)
  app.route('/api/action', ckanCompatRouter)

  // OData feed (ADR-055)
  app.route(ODATA_BASE_PATH, odataRouter)
  app.route(SITEMAP_BASE_PATH, sitemapRouter)

  // 404 handler
  app.notFound((c) => {
    return c.json(
      {
        type: 'about:blank',
        title: 'NOT_FOUND',
        status: 404,
        detail: 'The requested resource was not found',
      },
      404
    )
  })

  return app
}
