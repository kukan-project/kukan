/**
 * KUKAN Admin REST API Routes
 * /api/v1/admin endpoints (sysadmin only)
 */

import { Hono, type Context } from 'hono'
import { zValidator, offsetParam, limitParam } from '../middleware/validator'
import { sessionOnly } from '../middleware/auth'
import { z } from 'zod'
import { eq, ne, and, count, exists, inArray, isNotNull, isNull, or, sql, desc } from 'drizzle-orm'
import { packageTable, resource, resourcePipeline, tag, packageTag, type Database } from '@kukan/db'
import { embeddingKey } from '@kukan/ai-adapter'
import { leasePassed } from '../services/concurrency/lease'
import {
  EMBED_NOTICE_GRACE_MS,
  markAllResourceEmbeddings,
  requestResourceEmbeds,
} from '../services/search/resource-embedding'
import { DEFAULT_VECTOR_MIN_SIMILARITY } from '@kukan/search-adapter'
import {
  UnauthorizedError,
  ConflictError,
  REINDEX_JOB_TYPE,
  SUMMARIZE_ALL_JOB_TYPE,
  BACKFILL_VERSIONS_JOB_TYPE,
  CONVERT_SET_ASIDE_JOB_TYPE,
  RESOURCE_PREFIX,
  PREVIEW_PREFIX,
  generationKey,
  generateSummariesSchema,
  enqueueAllSchema,
  userNameSchema,
  userEmailSchema,
  userRoleSchema,
  passwordLengthSchema,
  REANALYSE_INDEX_JOB_TYPE,
  PIPELINE_JOB_TYPE,
  PIPELINE_REPROCESS_ALL_KIND,
  PIPELINE_INDEX_ONLY_KIND,
  MAX_CONTENT_CHUNK_SIZE,
  RECORD_ROW_GROUPS_JOB_TYPE,
  REFRESH_VOCABULARY_JOB_TYPE,
  JOB_STATUSES,
  SysadminRequiredError,
  NotFoundError,
  ServiceUnavailableError,
  KukanError,
  ValidationError,
  ForbiddenError,
} from '@kukan/shared'
import type { JobKind } from '@kukan/queue'
import { PipelineService, reprocessAllPending } from '../services/pipeline/pipeline-service'
import { countPreviewsWithoutRowGroups } from '../services/odata/row-group-backfill'
import { summaryEstimate } from '../services/ai/summary-estimate'
import { AI_USAGE_GRANULARITIES } from '@kukan/shared'
import { aiUsageReport } from '../services/ai/ai-usage-report'
import { getSummaryModel } from '../services/suggest/availability'

import { AI_SUMMARY_LOCALE_KEY } from '../services/system-setting'
import { markContentUnindexed } from '../services/search/content-index-record'
import { pgSearchEnabled } from '../services/search/pg-content-units'
import { searchTablesStatus, startSearchRebuild } from '../services/search/pg-search-rebuild'
import { LAKE_DATA_PREFIX, LAKE_METADATA_SCHEMA } from '@kukan/lake'
import { ResourceVersionService } from '../services/resource-version-service'
import {
  UserService,
  userEmailTaken,
  userNameTaken,
  type UserUpdates,
} from '../services/user-service'
import { deleteAllCatalogData } from '../services/catalog-wipe'
import {
  VECTOR_SIMILARITY_NOTCHES_KEY,
  SEMANTIC_SEARCH_ENABLED_KEY,
  AI_SUGGEST_MODEL_KEY,
  AI_SUGGEST_ENABLED_KEY,
  SETTING_KEYS,
  REGISTRATION_ENABLED_KEY,
  VOCABULARY_PACKS_KEY,
  isSettingKey,
  parseSettingValue,
} from '../services/system-setting'
import {
  VECTOR_SIMILARITY_STEP,
  VECTOR_SIMILARITY_MAX_NOTCHES,
  AI_SUGGEST_TEST_TIMEOUT_MS,
} from '../config'
import { classifyCompletionError } from '../services/suggest/diagnose'
import { resolveEffectiveModel } from '../services/suggest/availability'
import type { AppContext } from '../context'
import { ssoAdminRouter } from './admin-sso'

export const adminRouter = new Hono<{ Variables: AppContext }>()

/** A catalog-wide button's job, and what it fans out: nobody waits for it (ADR-058 §6) */
const BULK = { priority: 'low' } as const

/** A second reprocess of every resource would empty the content index under the first */
async function refuseWhileReprocessing(db: Database) {
  if (await reprocessAllPending(db)) {
    throw new ConflictError('A reprocess of every resource is already on its way')
  }
}

// All admin endpoints require sysadmin role — enforced at the router level
adminRouter.use('*', async (c, next) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()
  if (!user.sysadmin) throw new SysadminRequiredError('Sysadmin role required')
  await next()
})

// The site's IdP (ADR-076): its own file, behind the sysadmin check above
adminRouter.route('/sso', ssoAdminRouter)

const DEFAULT_PAGE_LIMIT = 20
const MAX_PAGE_LIMIT = 100

/**
 * Parse offset / limit / status query params shared by paginated admin endpoints.
 * Offset paging needs an ORDER BY that ends on a unique column (the id), or rows
 * tying on the rest repeat or vanish between pages.
 */
function parsePaginatedQuery(c: { req: { query: (k: string) => string | undefined } }) {
  const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0)
  const limit = Math.min(
    MAX_PAGE_LIMIT,
    Math.max(1, Number(c.req.query('limit') ?? DEFAULT_PAGE_LIMIT) || DEFAULT_PAGE_LIMIT)
  )
  const statusParam = c.req.query('status')
  const statusList = statusParam ? statusParam.split(',').filter(Boolean) : undefined
  return { offset, limit, statusList }
}

/** Build standard paginated response from rows containing a `total` window column */
function toPaginatedResponse<T extends { total: number }>(
  rows: T[],
  offset: number,
  limit: number
) {
  return {
    items: rows.map(({ total: _, ...rest }) => rest),
    total: rows[0]?.total ?? 0,
    offset,
    limit,
  }
}

/** WHERE conditions for external-URL resources (urlType IS NULL, active, url IS NOT NULL) */
const externalUrlConditions = [
  isNull(resource.urlType),
  eq(resource.state, 'active'),
  sql`${resource.url} IS NOT NULL`,
]

// GET /api/v1/admin/search/stats — Index statistics (OpenSearch + DB counts)
adminRouter.get('/search/stats', async (c) => {
  const db = c.get('db')

  const [stats, packages, [resources]] = await Promise.all([
    c.get('search').getIndexStats(),
    db.$count(packageTable, eq(packageTable.state, 'active')),
    // Resources under draft packages are excluded to match what the search
    // index holds (ADR-039)
    db
      .select({ count: count() })
      .from(resource)
      .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
      .where(and(eq(resource.state, 'active'), eq(packageTable.state, 'active'))),
  ])

  return c.json({
    enabled: stats !== null,
    stats,
    db: { packages, resources: resources.count },
  })
})

// GET /api/v1/admin/search/doc/:index/:id — Get a single document from OpenSearch
adminRouter.get('/search/doc/:index/:id', async (c) => {
  const index = c.req.param('index')
  if (index !== 'packages' && index !== 'resources' && index !== 'contents') {
    throw new ValidationError('Invalid index')
  }

  const doc = await c.get('search').getDocument(index, c.req.param('id'))
  if (!doc) throw new NotFoundError('Document')
  return c.json(doc)
})

// GET /api/v1/admin/search/chunks/:resourceId — List content chunks for a resource
adminRouter.get('/search/chunks/:resourceId', async (c) => {
  const resourceId = c.req.param('resourceId')
  const search = c.get('search')

  const chunks = await search.getContentChunks(resourceId)
  return c.json({ items: chunks })
})

// GET /api/v1/admin/search/browse/:index — Browse/search documents in an index
adminRouter.get('/search/browse/:index', async (c) => {
  const index = c.req.param('index')
  if (index !== 'packages' && index !== 'resources' && index !== 'contents') {
    throw new ValidationError('Invalid index')
  }

  const q = c.req.query('q') ?? ''
  const offset = parseInt(c.req.query('offset') ?? '0', 10)
  const limit = parseInt(c.req.query('limit') ?? '20', 10)

  const search = c.get('search')

  // Contents tab uses a dedicated grouped-by-resource response
  if (index === 'contents') {
    const result = await search.browseContentsByResource({ q, offset, limit })
    if (!result) throw new KukanError('OpenSearch not enabled', 'NOT_FOUND', 404)
    return c.json(result)
  }

  const result = await search.browseDocuments(index, { q, offset, limit })
  if (!result) throw new KukanError('OpenSearch not enabled', 'NOT_FOUND', 404)
  return c.json(result)
})

// ---------------------------------------------------------------------------
// Runtime System Settings (ADR-036)
// Generic value API driven by the registry in services/system-setting.ts —
// adding a setting needs no new route. Only the context GETs (vector-search /
// ai-suggest) are bespoke: they fuse adapter capabilities with settings.
// ---------------------------------------------------------------------------

/** Round away float artifacts from base + notches × step */
const roundSimilarity = (value: number) => Math.round(value * 1000) / 1000

async function buildVectorSearchSettings(c: Context<{ Variables: AppContext }>) {
  const env = c.get('env')
  const settings = c.get('settings')
  const info = c.get('ai').getEmbeddingInfo()
  const [notches, semanticEnabled] = await Promise.all([
    settings.getSetting(VECTOR_SIMILARITY_NOTCHES_KEY),
    settings.getSetting(SEMANTIC_SEARCH_ENABLED_KEY),
  ])
  const recommended = info?.recommendedMinSimilarity
  // Mirrors the floor precedence baked into the adapter (see adapters.ts)
  const base = env.SEARCH_VECTOR_MIN_SIMILARITY ?? recommended ?? DEFAULT_VECTOR_MIN_SIMILARITY
  return {
    enabled: info !== null && typeof c.get('dbSearch').searchByVector === 'function',
    model: info ? embeddingKey(info) : null,
    semanticEnabled,
    baseMinSimilarity: base,
    baseSource:
      env.SEARCH_VECTOR_MIN_SIMILARITY != null
        ? ('env' as const)
        : recommended != null
          ? ('model' as const)
          : ('default' as const),
    notches,
    step: VECTOR_SIMILARITY_STEP,
    maxNotches: VECTOR_SIMILARITY_MAX_NOTCHES,
    effectiveMinSimilarity: roundSimilarity(
      Math.min(1, Math.max(0, base + notches * VECTOR_SIMILARITY_STEP))
    ),
  }
}

// GET /api/v1/admin/settings/vector-search — Vector-search context (read-only)
adminRouter.get('/settings/vector-search', async (c) => {
  return c.json(await buildVectorSearchSettings(c))
})

async function buildAiSuggestSettings(c: Context<{ Variables: AppContext }>) {
  const settings = c.get('settings')
  const ai = c.get('ai')
  const info = ai.getCompletionInfo()
  const [model, suggestEnabled, availableModels] = await Promise.all([
    settings.getSetting(AI_SUGGEST_MODEL_KEY),
    settings.getSetting(AI_SUGGEST_ENABLED_KEY),
    // Best-effort model list for the picker; empty falls back to free-text
    info ? ai.listCompletionModels().catch(() => []) : Promise.resolve([]),
  ])
  return {
    enabled: info !== null,
    provider: info?.provider ?? null,
    defaultModel: info?.defaultModel ?? null,
    model,
    effectiveModel: info ? resolveEffectiveModel(info, model) : null,
    suggestEnabled,
    availableModels,
  }
}

// GET /api/v1/admin/settings/ai-suggest — AI-suggest context (read-only)
adminRouter.get('/settings/ai-suggest', async (c) => {
  return c.json(await buildAiSuggestSettings(c))
})

// POST /api/v1/admin/settings/ai-suggest/test — Try one tiny completion so an
// unpulled / unentitled model ID surfaces here instead of on first user click.
// Failures are 200 + ok:false so the admin UI can render the message inline.
adminRouter.post('/settings/ai-suggest/test', async (c) => {
  const context = await buildAiSuggestSettings(c)
  if (!context.enabled || !context.effectiveModel) {
    throw new ValidationError('AI completion is not available (AI_TYPE=none)')
  }

  const startedAt = Date.now()
  try {
    const raw = await c.get('ai').complete('Reply with {"ok": true}.', {
      usage: { purpose: 'connection-test' },
      model: context.effectiveModel,
      maxTokens: 100,
      timeoutMs: AI_SUGGEST_TEST_TIMEOUT_MS,
      jsonSchema: {
        name: 'connection_test',
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
      },
    })
    // The completion resolving is not enough: an endpoint that ignores the JSON
    // schema returns prose/empty/malformed output that the real suggestion flow
    // would reject with a 503. Verify it actually produced the expected JSON.
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(
        'The model did not return valid JSON — the endpoint may be ignoring the JSON schema (structured output).'
      )
    }
    if ((parsed as { ok?: unknown } | null)?.ok !== true) {
      throw new Error('The model response did not match the expected JSON ({"ok": true}).')
    }
    return c.json({ ok: true, model: context.effectiveModel, latencyMs: Date.now() - startedAt })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return c.json({
      ok: false,
      model: context.effectiveModel,
      latencyMs: Date.now() - startedAt,
      error: message,
      // Actionable setup hint for known provider errors (null → raw message only)
      code: classifyCompletionError(context.provider, message),
    })
  }
})

// GET /api/v1/admin/settings — Current value of every registered setting
adminRouter.get('/settings', async (c) => {
  const settings = c.get('settings')
  const entries = await Promise.all(
    SETTING_KEYS.map(async (key) => [key, await settings.getSetting(key)])
  )
  return c.json(Object.fromEntries(entries))
})

// PUT /api/v1/admin/settings/:key — Set one setting, validated by its registry schema
adminRouter.put(
  '/settings/:key',
  zValidator('json', z.object({ value: z.unknown() })),
  async (c) => {
    const key = c.req.param('key')
    if (!isSettingKey(key)) {
      throw new KukanError(`Unknown setting: ${key}`, 'NOT_FOUND', 404)
    }
    // Opening registration would let a leaked token make accounts that outlive it
    if (key === REGISTRATION_ENABLED_KEY && c.get('user')?.authMethod === 'token') {
      throw new ForbiddenError('This operation is available only from a signed-in session')
    }

    const parsed = parseSettingValue(key, c.req.valid('json').value)
    if (!parsed.success) {
      // Issue messages only — the raw ZodError JSON is unreadable in the admin UI
      const detail = parsed.error.issues.map((issue) => issue.message).join('; ')
      throw new ValidationError(detail)
    }

    await c.get('settings').setSetting(key, parsed.data, c.get('user')!)
    // The tables read under the packs before read again under these (ADR-073 §決定 4)
    if (key === VOCABULARY_PACKS_KEY) {
      await c.get('queue').enqueue(REFRESH_VOCABULARY_JOB_TYPE, {}, { unlessWaiting: true })
    }

    return c.json({ key, value: parsed.data })
  }
)

// GET /api/v1/admin/search/analysis-status — Whether the live search index was
// created under an analysis the code no longer defines. Drives the one-time
// re-analysis notice on the dashboard, so it stays a single cheap call.
adminRouter.get('/search/analysis-status', async (c) => {
  // A notice that cannot be checked says nothing. The job that acts on it does
  // not get this leniency — there, not knowing must not pass for "current".
  const stale = await c
    .get('search')
    .analysisStale()
    .catch(() => false)
  return c.json({ stale })
})

// POST /api/v1/admin/search/reanalyse — Rebuild the index under the analysis
// the code now defines. Separate from the rebuild below because that one
// re-sends documents to an index whose analysis was fixed when it was created:
// a kuromoji change reaches a running deployment only this way.
adminRouter.post('/search/reanalyse', async (c) => {
  // The same predicate the metadata rebuild uses for "there is no index here".
  // A cluster too busy to answer throws instead, and that is not a reason to
  // refuse — the worker checks again, and refuses there.
  const stats = await c
    .get('search')
    .getIndexStats()
    .catch(() => ({}) as const)
  if (!stats) {
    throw new ValidationError('OpenSearch not enabled')
  }
  await c.get('queue').enqueue(REANALYSE_INDEX_JOB_TYPE, {}, BULK)
  return c.json({ queued: true })
})

// GET /api/v1/admin/search/chunk-status — Resources whose content was cut under
// a larger chunk size than the one in force. Drives the one-time notice after
// an upgrade that lowers it: nothing else rewrites content whose bytes have
// not changed.
adminRouter.get('/search/chunk-status', async (c) => {
  // As the analysis status: a notice that cannot be checked says nothing
  const resources = await c
    .get('search')
    .countIndexedContentResources({ chunkedAbove: MAX_CONTENT_CHUNK_SIZE })
    .catch(() => 0)
  return c.json({ resources })
})

// GET /api/v1/admin/search/pg-status — Keyword search's tables on PostgreSQL,
// written beside OpenSearch on a site that asks (ADR-061 stage 1, spec §6.3):
// how full they are, and the last rebuild. Nothing to show elsewhere.
adminRouter.get('/search/pg-status', async (c) => {
  if (!pgSearchEnabled()) return c.json({ enabled: false })
  return c.json({ enabled: true, ...(await searchTablesStatus(c.get('db'), c.get('queue'))) })
})

// POST /api/v1/admin/search/pg-rebuild — Write those tables again from the
// metadata and what each resource's interpretation left; OpenSearch untouched
adminRouter.post('/search/pg-rebuild', async (c) => {
  if (!pgSearchEnabled()) {
    throw new ValidationError('PostgreSQL search tables are not written on this site')
  }
  const rebuildId = await startSearchRebuild(c.get('db'), c.get('queue'))
  return c.json({ queued: true, rebuildId })
})

// POST /api/v1/admin/reindex-metadata — Enqueue metadata rebuild job to Worker
adminRouter.post(
  '/reindex-metadata',
  zValidator(
    'json',
    z
      .object({
        // Every resource's pipeline again, the content index emptied first
        includeContent: z.boolean().optional(),
        // Every resource's content indexed again from its interpretation (ADR-021)
        reindexContent: z.boolean().optional(),
      })
      .refine((b) => !(b.includeContent && b.reindexContent), {
        message: 'includeContent already indexes the content again',
      })
      .default({})
  ),
  async (c) => {
    const search = c.get('search')
    const stats = await search.getIndexStats()
    if (!stats) {
      throw new ValidationError('OpenSearch not enabled')
    }

    const { includeContent, reindexContent } = c.req.valid('json')
    const queue = c.get('queue')
    if (includeContent) await refuseWhileReprocessing(c.get('db'))
    await queue.enqueue(REINDEX_JOB_TYPE, { includeContent, reindexContent }, BULK)
    return c.json({ queued: true })
  }
)

// GET /api/v1/admin/summary-estimate — What a full generation would cover and
// cost, shown before the button is pressed (ADR-053 §11.2).
//
// A range rather than a number, because the one input nobody can see from here
// is a PDF's page count — and a PDF's tokens follow its pages, not its bytes.
// The bounds are one page and the page limit, which is an honest span to put in
// front of someone about to spend money.
adminRouter.get('/summary-estimate', async (c) => {
  const model = getSummaryModel(c.get('env'), c.get('ai'))
  const locale = await c.get('settings').getSetting(AI_SUMMARY_LOCALE_KEY)
  const estimate = await summaryEstimate(
    c.get('db'),
    c.get('ai').getDocumentInfo(),
    // The same string the step writes, so "written some other way" means the
    // same thing on both sides
    generationKey(model ?? '', locale),
    model,
    locale
  )
  return c.json(estimate)
})

// GET /api/v1/admin/ai-usage — What AI calls consumed and cost, per hour, day
// or month in the site's time zone, with this month's projection
const aiUsageQuery = z.object({ granularity: z.enum(AI_USAGE_GRANULARITIES).default('day') })
adminRouter.get('/ai-usage', zValidator('query', aiUsageQuery), async (c) => {
  const { granularity } = c.req.valid('query')
  return c.json(await aiUsageReport(c.get('db'), { granularity, timeZone: c.get('env').TIME_ZONE }))
})

// POST /api/v1/admin/generate-summaries — Write every abstract the catalog is
// missing, and rebuild the embeddings that depend on them (ADR-053 §11).
//
// `refresh` also rewrites the ones another model, prompt version or language
// produced. That is the explicit way to bring a catalog up to date after a
// prompt change, and it compares rather than ignores — so pressing it twice
// costs nothing the second time.
adminRouter.post('/generate-summaries', zValidator('json', generateSummariesSchema), async (c) => {
  if (!getSummaryModel(c.get('env'), c.get('ai'))) {
    throw new ValidationError('Resource abstracts are not enabled for this site')
  }
  const refresh = c.req.valid('json')?.refresh ?? false
  await c.get('queue').enqueue(SUMMARIZE_ALL_JOB_TYPE, { refresh }, BULK)
  return c.json({ queued: true, refresh })
})

// POST /api/v1/admin/reindex-embeddings — Mark every searchable resource's
// vector stale, and ask for them to be built. Its own entry, not a reindex
// flag: turning embedding on, or changing the model, is a question about
// vectors, and the search rebuild answers it only by way of OpenSearch — which
// embedding does not use. A resource whose text and model are unchanged costs
// the job a row read, not a provider call.
adminRouter.post('/reindex-embeddings', async (c) => {
  const ai = c.get('ai')
  if (!ai.getEmbeddingInfo()) {
    throw new ValidationError('Embedding is not configured')
  }

  await markAllResourceEmbeddings(c.get('db'))
  await requestResourceEmbeds(c.get('queue'), ai, { delaySeconds: 0 })
  return c.json({ queued: true })
})

// GET /api/v1/admin/embedding-status — Resources semantic search cannot reach.
//
// Drives the one-time prompt after 0.30.0, where the vector moved from the
// package to the resource (ADR-054) and the package columns were dropped: the
// vectors are gone, nothing rebuilds them on its own, and a search that finds
// nothing looks exactly like a search that found nothing.
//
// `missing` counts resources without a vector of the current model, leaving
// out those marked within the grace period, so the ordinary gap between an
// edit and its delayed job is not reported as work an administrator has to do.
// A model switch is counted too — that also leaves the catalogue
// half-reachable, and the same button fixes it. `outstanding` is the work left
// once regeneration is asked for: those, the marked ones among them, and every
// resource still marked whatever its model — regenerating marks every
// resource, and one whose vector is current is still waiting on its job.
adminRouter.get('/embedding-status', async (c) => {
  const info = c.get('ai').getEmbeddingInfo()
  if (!info) return c.json({ missing: 0, outstanding: 0 })
  const db = c.get('db')
  const stale = or(isNull(resource.embeddingModel), ne(resource.embeddingModel, embeddingKey(info)))
  const [counts] = await db
    .select({
      missing: sql<number>`count(*) filter (where ${stale} and ${leasePassed(
        resource.embeddingDueAt,
        EMBED_NOTICE_GRACE_MS
      )})`.mapWith(Number),
      outstanding: count(),
    })
    .from(resource)
    .where(
      and(
        eq(resource.state, 'active'),
        or(stale, isNotNull(resource.embeddingDueAt)),
        // Mirrors the emptiness test in buildResourceEmbeddingText: the worker
        // embeds the package's title and tags together with the resource's own
        // words, and a resource with none of either produces no text to embed.
        // It is skipped as a matter of course rather than as a failure, so
        // counting it would leave a prompt nobody can ever clear — pressing
        // "regenerate" reaches the same resource and skips it again.
        or(
          sql`${resource.section} <> ''`,
          sql`${resource.name} <> ''`,
          sql`${resource.description} <> ''`,
          // A hidden abstract is off the page and out of the vector (ADR-053 §4.1)
          sql`(${resource.summary} <> '' AND coalesce((${resource.summaryMeta}->>'hidden')::boolean, false) IS NOT TRUE)`,
          exists(
            db
              .select({})
              .from(packageTable)
              .where(and(eq(packageTable.id, resource.packageId), sql`${packageTable.title} <> ''`))
          ),
          // Joined to `tag`, not merely counted: a tag name is a plain string and
          // the empty one is accepted, and the worker joins the names before
          // testing what it has — a lone empty tag contributes nothing, exactly
          // as no tag at all does.
          exists(
            db
              .select({})
              .from(packageTag)
              .innerJoin(tag, eq(tag.id, packageTag.tagId))
              .where(and(eq(packageTag.packageId, resource.packageId), sql`${tag.name} <> ''`))
          )
        ),
        exists(
          db
            .select({})
            .from(packageTable)
            .where(and(eq(packageTable.id, resource.packageId), eq(packageTable.state, 'active')))
        )
      )
    )
  return c.json(counts)
})

// GET /api/v1/admin/version-backfill-status — Migration work still outstanding.
// Drives the one-time "backfill versions" control (ADR-043): the UI shows the
// action while any count is above zero. `unversionedCount` is layer 1
// (resources with no version at all), `pendingLakeIngestCount` is layer 2
// (resources with a tabular version not yet in their own catalog),
// `unconvertedRevertCount` is resources still holding versions an old-style
// revert set aside (ADR-044 §4).
adminRouter.get('/version-backfill-status', async (c) => {
  const service = new ResourceVersionService(c.get('db'))
  const [unversionedCount, pendingLakeIngestCount, unconvertedRevertCount] = await Promise.all([
    service.countUnversioned(),
    service.countPendingLakeIngest(),
    service.countUnconvertedReverts(),
  ])
  return c.json({ unversionedCount, pendingLakeIngestCount, unconvertedRevertCount })
})

// POST /api/v1/admin/backfill-versions — Enqueue the one-time migrations.
// Snapshots each unversioned resource's live file as v1, loads current tabular
// versions into DuckLake (no re-fetch/re-index), and converts the versions an
// old-style revert set aside.
//
// One control for all of them: they are the same thing to whoever presses it —
// migration work the install has left — and each is a no-op once its own count
// is zero, so pressing it with only one outstanding costs the scans of the
// others.
adminRouter.post('/backfill-versions', async (c) => {
  const queue = c.get('queue')
  await Promise.all([
    queue.enqueue(BACKFILL_VERSIONS_JOB_TYPE, {}, BULK),
    queue.enqueue(CONVERT_SET_ASIDE_JOB_TYPE, {}, BULK),
  ])
  return c.json({ queued: true })
})

// GET /api/v1/admin/row-group-status — Previews that never recorded what their
// row groups hold (ADR-055 §6). Drives the one-time control, which the UI shows
// while the count is above zero: without the figure a feed serves such a table
// at half the row width it could manage.
//
// Two numbers, because they cost differently: recording is a footer read, and
// the few that a smaller group would let through are re-interpreted from stored
// content. Whoever presses the button is owed both before they press it.
adminRouter.get('/row-group-status', async (c) => {
  return c.json(await countPreviewsWithoutRowGroups(c.get('db')))
})

// POST /api/v1/admin/record-row-groups — Enqueue the one-time recording. Reads
// each preview's footer; no re-fetch, no re-interpretation.
adminRouter.post('/record-row-groups', async (c) => {
  await c.get('queue').enqueue(RECORD_ROW_GROUPS_JOB_TYPE, {}, BULK)
  return c.json({ queued: true })
})

// POST /api/v1/admin/jobs/enqueue-all — Enqueue pipeline for all active resources.
//
// With `formats`, only the resources of those formats, rebuilt from the object
// each holds: a format whose reading changed is the same bytes read anew, and
// fetching again would ask publishers for what is stored and could make a
// version of whatever changed upstream. The content index is left as it is —
// emptying it is the whole catalog's preparation, and each run replaces its
// own resource's documents.
adminRouter.post('/jobs/enqueue-all', zValidator('json', enqueueAllSchema), async (c) => {
  const db = c.get('db')
  await refuseWhileReprocessing(db)
  const search = c.get('search')
  const pipelineService = new PipelineService(db, c.get('queue'))

  const formats = c.req.valid('json')?.formats
  if (formats) {
    return c.json(await pipelineService.enqueueAll({ formats, rebuildOnly: true }))
  }

  // Clear stale content (deleted resources, format changes) before re-processing.
  // Per-resource content is also cleaned in the pipeline Index step.
  //
  // The rows have to stop claiming their content is indexed, or the runs
  // enqueued below are the ones that skip and the index stays empty.
  await search.deleteAllContents()
  await markContentUnindexed(db, 'all')
  const result = await pipelineService.enqueueAll()

  return c.json(result)
})

const RECENT_ERROR_LIMIT = 10

// GET /api/v1/admin/jobs/stats — Pipeline job statistics
adminRouter.get('/jobs/stats', async (c) => {
  const db = c.get('db')

  // The job queue's own counts are on its page (/queue/counts): they span every
  // job type, and set beside these per-resource ones they read as a mismatch
  const [statusCounts, recentErrors, reprocessPending, formats] = await Promise.all([
    db
      .select({
        status: resourcePipeline.status,
        count: count(),
      })
      .from(resourcePipeline)
      .groupBy(resourcePipeline.status),
    db
      .select({
        resourceId: resourcePipeline.resourceId,
        resourceName: resource.name,
        error: resourcePipeline.error,
        updated: resourcePipeline.updated,
      })
      .from(resourcePipeline)
      .innerJoin(resource, eq(resourcePipeline.resourceId, resource.id))
      .where(eq(resourcePipeline.status, 'error'))
      .orderBy(sql`${resourcePipeline.updated} desc`)
      .limit(RECENT_ERROR_LIMIT),
    reprocessAllPending(db),
    new PipelineService(db).formatCounts(),
  ])

  const statusMap: Record<string, number> = {}
  for (const row of statusCounts) {
    statusMap[row.status] = row.count
  }

  return c.json({
    jobs: statusMap,
    recentErrors,
    // Whether "Reprocess all" would be refused: the button waits on it
    reprocessPending,
    // What a reprocess can be narrowed to (`enqueue-all` with `formats`)
    formats,
  })
})

// GET /api/v1/admin/jobs — Paginated pipeline job list
adminRouter.get('/jobs', async (c) => {
  const db = c.get('db')
  const { offset, limit, statusList } = parsePaginatedQuery(c)

  const statusOrder = sql`CASE ${resourcePipeline.status}
    WHEN 'processing' THEN 0
    WHEN 'queued' THEN 1
    WHEN 'pending' THEN 2
    WHEN 'complete' THEN 3
    ELSE 4
  END`

  const whereClause = statusList?.length ? inArray(resourcePipeline.status, statusList) : undefined

  const rows = await db
    .select({
      id: resourcePipeline.id,
      resourceId: resourcePipeline.resourceId,
      status: resourcePipeline.status,
      error: resourcePipeline.error,
      created: resourcePipeline.created,
      updated: resourcePipeline.updated,
      resourceName: resource.name,
      // The current version's; a run fetching a URL shows the previous one until its version lands
      resourceSize: resource.size,
      packageId: resource.packageId,
      packageName: packageTable.name,
      packageTitle: packageTable.title,
      total: sql<number>`COUNT(*) OVER()::int`.as('total'),
    })
    .from(resourcePipeline)
    .innerJoin(resource, eq(resourcePipeline.resourceId, resource.id))
    .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
    .where(whereClause)
    .orderBy(statusOrder, desc(resourcePipeline.updated), desc(resourcePipeline.id))
    .limit(limit)
    .offset(offset)

  return c.json(toPaginatedResponse(rows, offset, limit))
})

// --- Job queue (ADR-058): the job table itself, of every type ---

const jobIdParam = z.object({ id: z.string().uuid() })
const jobListQuery = z.object({
  status: z.enum(JOB_STATUSES).optional(),
  type: z.string().max(100).optional(),
})

/** The pipeline runs a button fanned out, counted and listed apart from the rest */
const PIPELINE_KINDS: JobKind[] = [
  { kind: PIPELINE_REPROCESS_ALL_KIND, type: PIPELINE_JOB_TYPE, payload: { reprocessAll: true } },
  { kind: PIPELINE_INDEX_ONLY_KIND, type: PIPELINE_JOB_TYPE, payload: { indexOnly: true } },
]

// GET /api/v1/admin/queue/counts — Job counts by type and status
adminRouter.get('/queue/counts', async (c) => {
  return c.json({ items: await c.get('queue').countJobs(PIPELINE_KINDS) })
})

// GET /api/v1/admin/queue/jobs — Paginated jobs, newest change first
adminRouter.get('/queue/jobs', zValidator('query', jobListQuery), async (c) => {
  const { offset, limit } = parsePaginatedQuery(c)
  const { status, type } = c.req.valid('query')
  const { items, total } = await c
    .get('queue')
    .listJobs({ status, type, kinds: PIPELINE_KINDS, limit, offset })
  return c.json({ items, total, offset, limit })
})

// POST /api/v1/admin/queue/jobs/:id/retry — Put a dead job back, attempts reset
adminRouter.post('/queue/jobs/:id/retry', zValidator('param', jobIdParam), async (c) => {
  const { id } = c.req.valid('param')
  if (!(await c.get('queue').retryDead(id))) throw new NotFoundError('Dead job', id)
  return c.json({ retried: true })
})

// DELETE /api/v1/admin/queue/jobs/:id — Delete a dead job
adminRouter.delete('/queue/jobs/:id', zValidator('param', jobIdParam), async (c) => {
  const { id } = c.req.valid('param')
  if (!(await c.get('queue').deleteDead(id))) throw new NotFoundError('Dead job', id)
  return c.json({ deleted: true })
})

// DELETE /api/v1/admin/data — Delete all data (preserves users)
adminRouter.delete('/data', sessionOnly, async (c) => {
  const db = c.get('db')
  const search = c.get('search')
  const storage = c.get('storage')

  // 1. Delete all data in a transaction (rollback on failure)
  const counts = await deleteAllCatalogData(db, c.get('user')!)

  // 2. Clear the search index. Not best-effort: nothing is left to say the
  // index still holds the deleted data, so a failure is reported (below, once
  // the rest is cleared too) for the administrator to run this again
  const searchCleared = await Promise.allSettled([
    search.deleteAllPackages(),
    search.deleteAllResources(),
    search.deleteAllContents(),
  ])
  const searchFailure = searchCleared.find((r) => r.status === 'rejected')

  // 3. Clear storage files (best-effort)
  let storageObjects = 0
  try {
    const [r, p, l] = await Promise.all([
      storage.deleteByPrefix(RESOURCE_PREFIX),
      storage.deleteByPrefix(PREVIEW_PREFIX),
      // DuckLake data files belong to the deleted rows too.
      storage.deleteByPrefix(LAKE_DATA_PREFIX),
    ])
    storageObjects = r + p + l
  } catch {
    // Storage cleanup is best-effort
  }

  // 4. Drop the DuckLake catalog (best-effort). Its tables described the data
  // just deleted; leaving them would strand snapshots pointing at removed files.
  try {
    await db.execute(sql.raw(`DROP SCHEMA IF EXISTS ${LAKE_METADATA_SCHEMA} CASCADE`))
  } catch {
    // Catalog cleanup is best-effort
  }

  if (searchFailure) {
    c.get('logger').error({ err: searchFailure.reason }, 'Data deleted, search index not cleared')
    throw new ServiceUnavailableError(
      'All data was deleted, but the search index could not be cleared. Run this again to clear it.'
    )
  }
  return c.json({ deleted: { ...counts, storageObjects } })
})

// GET /api/v1/admin/health/stats — Health check statistics for URL resources
adminRouter.get('/health/stats', async (c) => {
  const db = c.get('db')

  const rows = await db
    .select({
      status: resource.healthStatus,
      count: count(),
    })
    .from(resource)
    .where(and(...externalUrlConditions))
    .groupBy(resource.healthStatus)

  const statusMap: Record<string, number> = {}
  for (const row of rows) {
    statusMap[row.status ?? 'unknown'] = row.count
  }

  return c.json(statusMap)
})

// GET /api/v1/admin/health — Paginated health check resource list
adminRouter.get('/health', async (c) => {
  const db = c.get('db')
  const { offset, limit, statusList } = parsePaginatedQuery(c)

  const statusOrder = sql`CASE ${resource.healthStatus}
    WHEN 'error' THEN 0
    WHEN 'unknown' THEN 1
    ELSE 2
  END`

  const conditions = [...externalUrlConditions]
  if (statusList?.length) {
    conditions.push(inArray(resource.healthStatus, statusList))
  }

  const rows = await db
    .select({
      id: resource.id,
      url: resource.url,
      name: resource.name,
      healthStatus: resource.healthStatus,
      healthCheckedAt: resource.healthCheckedAt,
      healthCheckState: resource.healthCheckState,
      packageId: resource.packageId,
      packageName: packageTable.name,
      packageTitle: packageTable.title,
      total: sql<number>`COUNT(*) OVER()::int`.as('total'),
    })
    .from(resource)
    .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
    .where(and(...conditions))
    // Ends on the id: resources never checked share a null, often by the hundred
    .orderBy(statusOrder, sql`${resource.healthCheckedAt} DESC NULLS LAST`, desc(resource.id))
    .limit(limit)
    .offset(offset)

  return c.json(toPaginatedResponse(rows, offset, limit))
})

// ---------------------------------------------------------------------------
// User Management
// ---------------------------------------------------------------------------

/** The admin user list's filters, shared by the list and its counts */
const userListFilterQuery = {
  q: z.string().optional(),
  includeDeleted: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  password: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  ssoLinked: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  organization: z.string().optional(),
}

// GET /api/v1/admin/users/stats — How many users each view of the list shows
adminRouter.get('/users/stats', zValidator('query', z.object(userListFilterQuery)), async (c) => {
  const service = new UserService(c.get('db'))
  const rules = await c.get('ssoProviders').signInRules()
  return c.json(await service.counts(c.req.valid('query'), rules))
})

// GET /api/v1/admin/users — Paginated user list, filtered and sorted
adminRouter.get(
  '/users',
  zValidator(
    'query',
    z.object({
      ...userListFilterQuery,
      offset: offsetParam.default(0),
      limit: limitParam(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
      role: userRoleSchema.optional(),
      orderBy: z.enum(['created', 'name']).default('created'),
      sortOrder: z.enum(['asc', 'desc']).optional(),
    })
  ),
  async (c) => {
    const service = new UserService(c.get('db'))
    // How each one can sign in (ADR-076): a password, and a link to the site's IdP
    const rules = await c.get('ssoProviders').signInRules()
    return c.json(await service.list(c.req.valid('query'), rules))
  }
)

// GET /api/v1/admin/users/:userId/memberships — The organizations and groups a user is in
adminRouter.get('/users/:userId/memberships', async (c) => {
  const service = new UserService(c.get('db'))
  return c.json(await service.memberships(c.req.param('userId')))
})

// POST /api/v1/admin/users — Create a new user
adminRouter.post(
  '/users',
  sessionOnly,
  zValidator(
    'json',
    z.object({
      name: userNameSchema,
      email: userEmailSchema,
      password: passwordLengthSchema(),
      displayName: z.string().max(200).optional(),
      role: userRoleSchema.default('user'),
    })
  ),
  async (c) => {
    const auth = c.get('auth')
    const body = c.req.valid('json')

    // The strength policy is the auth hook's; its APIError is translated to
    // Problem Details by the error handler, refusal code and all
    const result = await auth.api.createUser({
      body: {
        name: body.name,
        email: body.email,
        password: body.password,
        ...(body.role === 'sysadmin' && { role: 'sysadmin' as const }),
        // Extra columns flow through Better Auth's `data` passthrough. The
        // sysadmin chose the address, so it counts as verified: linking this
        // user to SSO keeps their password (ADR-076 §4)
        data: {
          emailVerified: true,
          ...(body.displayName && { displayName: body.displayName }),
        },
      },
    })

    if (!result) {
      throw new ValidationError('Failed to create user')
    }

    const created = result.user
    await new UserService(c.get('db')).recordCreated(created, c.get('user')!)
    return c.json(
      { id: created.id, name: created.name, email: created.email, role: created.role },
      201
    )
  }
)

// PATCH /api/v1/admin/users/:userId — Update user (name, email, displayName, role)
adminRouter.patch(
  '/users/:userId',
  sessionOnly,
  zValidator(
    'json',
    z.object({
      name: userNameSchema.optional(),
      email: userEmailSchema.optional(),
      displayName: z.string().max(200).optional(),
      role: userRoleSchema.optional(),
    })
  ),
  async (c) => {
    const currentUser = c.get('user')!
    const userId = c.req.param('userId')
    const body = c.req.valid('json')

    // Prevent self-demotion (sysadmin lockout)
    if (userId === currentUser.id && body.role === 'user') {
      throw new ValidationError('Cannot demote yourself')
    }

    const db = c.get('db')

    const [nameTaken, emailTaken] = await Promise.all([
      body.name ? userNameTaken(db, body.name, userId) : false,
      body.email ? userEmailTaken(db, body.email, userId) : false,
    ])
    if (nameTaken) throw new ConflictError('Username already taken')
    if (emailTaken) throw new ConflictError('Email already taken', undefined, 'user-email-taken')

    const updates: UserUpdates = {}
    if (body.name !== undefined) updates.name = body.name
    if (body.email !== undefined) updates.email = body.email
    if (body.displayName !== undefined) updates.displayName = body.displayName
    if (body.role !== undefined) updates.role = body.role

    if (Object.keys(updates).length === 0) {
      throw new ValidationError('No fields to update')
    }

    const updated = await new UserService(db).update(userId, updates, currentUser)
    return c.json(updated)
  }
)

// POST /api/v1/admin/users/:userId/password — Set another user's password
adminRouter.post(
  '/users/:userId/password',
  sessionOnly,
  zValidator('json', z.object({ newPassword: passwordLengthSchema() })),
  async (c) => {
    const { newPassword } = c.req.valid('json')
    // The auth instance's hasher, so this stays what sign-in verifies against
    const { password } = await c.get('auth').$context
    await new UserService(c.get('db')).setPassword(
      c.req.param('userId'),
      newPassword,
      password.hash,
      c.get('user')!
    )
    return c.json({ success: true })
  }
)

// DELETE /api/v1/admin/users/:userId — Soft-delete user
adminRouter.delete('/users/:userId', sessionOnly, async (c) => {
  const currentUser = c.get('user')!
  const userId = c.req.param('userId')
  if (userId === currentUser.id) {
    throw new ValidationError('Cannot delete yourself')
  }

  const service = new UserService(c.get('db'))
  await service.delete(userId, currentUser)
  return c.json({ success: true })
})

// POST /api/v1/admin/users/:userId/restore — Restore a soft-deleted user
adminRouter.post('/users/:userId/restore', sessionOnly, async (c) => {
  const currentUser = c.get('user')!
  const userId = c.req.param('userId')
  if (userId === currentUser.id) {
    throw new ValidationError('Cannot restore yourself')
  }

  const service = new UserService(c.get('db'))
  await service.restore(userId, currentUser)
  return c.json({ success: true })
})

// POST /api/v1/admin/users/:userId/purge — Permanently delete a soft-deleted user
adminRouter.post('/users/:userId/purge', sessionOnly, async (c) => {
  const currentUser = c.get('user')!
  const userId = c.req.param('userId')
  if (userId === currentUser.id) {
    throw new ValidationError('Cannot purge yourself')
  }

  const service = new UserService(c.get('db'))
  await service.purge(userId, currentUser)
  return c.json({ success: true })
})

// ---------------------------------------------------------------------------
// Analytics (GA4 Data API)
// ---------------------------------------------------------------------------

// 404, not 503: the analytics page reads this status as "not configured"
const analyticsNotConfigured = () =>
  new KukanError(
    'GA4 analytics is not configured. Set GA4_PROPERTY_ID and GA4_CLIENT_EMAIL and GA4_PRIVATE_KEY environment variables.',
    'NOT_FOUND',
    404
  )

/** Parse date range + pagination for analytics endpoints */
function parseAnalyticsQuery(c: { req: { query: (k: string) => string | undefined } }) {
  const { offset, limit } = parsePaginatedQuery(c)
  const startDate = c.req.query('startDate') ?? '30daysAgo'
  const endDate = c.req.query('endDate') ?? 'today'
  return { offset, limit, startDate, endDate }
}

// GET /api/v1/admin/analytics/dataset-views
adminRouter.get('/analytics/dataset-views', async (c) => {
  const analytics = c.get('analytics')
  if (!analytics) throw analyticsNotConfigured()

  const { startDate, endDate, offset, limit } = parseAnalyticsQuery(c)
  const result = await analytics.getDatasetViews(startDate, endDate, offset, limit)
  return c.json({ ...result, offset, limit })
})

// GET /api/v1/admin/analytics/resource-views
adminRouter.get('/analytics/resource-views', async (c) => {
  const analytics = c.get('analytics')
  if (!analytics) throw analyticsNotConfigured()

  const { startDate, endDate, offset, limit } = parseAnalyticsQuery(c)
  const result = await analytics.getResourceViews(startDate, endDate, offset, limit)
  return c.json({ ...result, offset, limit })
})

// GET /api/v1/admin/analytics/downloads
adminRouter.get('/analytics/downloads', async (c) => {
  const analytics = c.get('analytics')
  if (!analytics) throw analyticsNotConfigured()

  const { startDate, endDate, offset, limit } = parseAnalyticsQuery(c)
  const result = await analytics.getDownloads(startDate, endDate, offset, limit)
  return c.json({ ...result, offset, limit })
})

// GET /api/v1/admin/analytics/search-terms
adminRouter.get('/analytics/search-terms', async (c) => {
  const analytics = c.get('analytics')
  if (!analytics) throw analyticsNotConfigured()

  const { startDate, endDate, offset, limit } = parseAnalyticsQuery(c)
  const result = await analytics.getSearchTerms(startDate, endDate, offset, limit)
  return c.json({ ...result, offset, limit })
})
