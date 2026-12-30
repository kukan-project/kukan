/**
 * KUKAN Packages REST API Routes
 * /api/v1/packages endpoints
 */

import { Readable } from 'node:stream'
import { Hono, type Context } from 'hono'
import { CONCEPTS } from '@kukan/vocabulary'
import { zValidator, repeatedParam, offsetParam, limitParam } from '../middleware/validator'
import { z } from 'zod'
import { assertFoundById } from '../services/name-or-id'
import { PackageService } from '../services/package-service'
import { ResourceVersionService } from '../services/resource-version-service'
import { ResourceService } from '../services/resource-service'
import { listFileMetadataChecks } from '../services/version-file-metadata'
import {
  canonicalLicenseId,
  createPackageSchema,
  createDraftPackageSchema,
  updatePackageSchema,
  restorePackageSchema,
  createResourceBodySchema,
  reorderResourcesSchema,
  suggestMetadataRequestSchema,
  PACKAGE_DOWNLOAD_MAX_SELECTED,
  publicOrigin,
  UnauthorizedError,
  ValidationError,
  ServiceUnavailableError,
  PACKAGE_STATES,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_RESULT_WINDOW,
} from '@kukan/shared'
import type { MatchedResource, MatchedResourcesCount, SearchFilters } from '@kukan/search-adapter'
import {
  checkOrgRole,
  canWritePackage,
  checkPackageWrite,
  makePackageAuthorize,
  resolveUserOrgIds,
  buildVisibilityFilters,
  MANAGE_ROLE,
  type AuthUser,
} from '../auth/permissions'
import {
  writeMarkedResourceDocs,
  syncPackageMetadata,
  writeMarkedPackageDoc,
  syncPackageResources,
  rebuildPackageSearch,
  settleResourceWrites,
} from '../services/search/search-index'
import { markContentUnindexed } from '../services/search/content-index-record'
import { hybridSearch } from '../services/search/hybrid-search'
import { nameVocabularyFacets, readAreas, siteRegistry } from '../services/search/vocabulary-facets'
import { enqueueResourceEmbedsIfDue } from '../services/search/resource-embedding'
import { MetadataSuggestService } from '../services/suggest/metadata-suggest-service'
import { suggestRateLimiter } from '../services/suggest/rate-limit'
import { withSuggestSlot } from '../services/suggest/suggest-slot'
import { getSuggestAvailability } from '../services/suggest/availability'
import { addExtrasCondition, extrasField, type ExtrasFilters } from './extras-filter'
import { callerOf } from '../middleware/client-ip'
import { CallerLimit } from '../services/concurrency/caller-limit'
import { openPackageZip, planPackageDownload } from '../services/download/package-download'
import { downloadHeaders } from './resources'
import { FORMAT_FILTERS_MAX, PACKAGE_DOWNLOAD_CALLER_MAX } from '../config'
import type { AppContext } from '../context'
import type { PackageAuthorize } from '../services/package-service'

export const packagesRouter = new Hono<{ Variables: AppContext }>()

/**
 * Publish authorization (ADR-039): draft access alone is not enough — when the
 * draft has an ownerOrg, editor rights in that org are re-verified at publish
 * time, so a creator who left the org cannot publish in its name.
 */
function makePublishAuthorize(user: AuthUser): PackageAuthorize {
  return async (existing, db) => {
    await checkPackageWrite(db, user, existing, 'editor')
    if (existing.state === 'draft' && existing.ownerOrg) {
      await checkOrgRole(db, user, existing.ownerOrg, 'editor')
    }
  }
}

const stateParam = z.enum(PACKAGE_STATES).optional()

/**
 * The `extras_<key>` and `res_extras_<key>` parameters (ADR-062). The key is in
 * the parameter's name, so they are read off the query whole rather than
 * declared to the validator.
 */
function extrasFilters(queries: Record<string, string[] | undefined>): ExtrasFilters {
  const filters: ExtrasFilters = {}
  for (const [name, values] of Object.entries(queries)) {
    const field = extrasField(name)
    if (!field || !values) continue
    const refuse = (why: string) => new ValidationError(`${why}: ${name}`)
    for (const value of values) addExtrasCondition(filters, field, value, refuse)
  }
  return filters
}

// GET /api/v1/packages - List packages with pagination and search
packagesRouter.get(
  '/',
  zValidator(
    'query',
    z.object({
      offset: offsetParam.default(0),
      limit: limitParam(100).default(20),
      q: z.string().max(SEARCH_QUERY_MAX_CHARS).optional(),
      name: z.string().optional(),
      organization: repeatedParam,
      groups: repeatedParam,
      tags: repeatedParam,
      res_format: repeatedParam.pipe(z.array(z.string()).max(FORMAT_FILTERS_MAX).optional()),
      license_id: repeatedParam,
      // What some resource's columns stand for (ADR-073 Step 1c; experimental)
      area: repeatedParam,
      area_place: repeatedParam,
      // A concept (`admin-area`); the screen folds an older link's `admin-area:code`
      meaning: repeatedParam.pipe(z.array(z.enum(CONCEPTS)).optional()),
      // The language to name places in, where a pack has their names in it
      lang: z
        .string()
        .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
        .optional(),
      creator_user_id: z.string().optional(),
      state: stateParam,
      my_org: z
        .string()
        .optional()
        .transform((val) => val === 'true'),
      private: z
        .string()
        .optional()
        .transform((val) => (val === 'true' ? true : val === 'false' ? false : undefined)),
      include_facets: z
        .string()
        .optional()
        .transform((val) => val === 'true'),
      sort_by: z.enum(['updated', 'created', 'name']).optional(),
      sort_order: z.enum(['asc', 'desc']).optional(),
      // semantic=false disables the vector leg of hybrid search (default: on)
      semantic: z
        .string()
        .optional()
        .transform((val) => val !== 'false'),
      // match=relaxed: where no dataset holds every word of q, settle for fewer
      match: z.enum(['all', 'relaxed']).default('all'),
    })
  ),
  async (c) => {
    const { my_org, tags, res_format, include_facets, state, sort_by, sort_order, ...rest } =
      c.req.valid('query')
    const extras = extrasFilters(c.req.queries())
    const db = c.get('db')
    const service = new PackageService(db)
    const user = c.get('user')

    // state=draft: dashboard-only DB listing — drafts are never in the search
    // index, and visibility is creator/editor-org based (ADR-039)
    if (state === 'draft') {
      if (!user) throw new UnauthorizedError()
      // Search-index-backed filters are not implemented on this direct-DB
      // path — reject them rather than silently ignore
      const unsupported = Object.entries({
        tags: tags?.length,
        groups: rest.groups?.length,
        res_format: res_format?.length,
        license_id: rest.license_id?.length,
        area: rest.area?.length,
        area_place: rest.area_place?.length,
        meaning: rest.meaning?.length,
        'extras_*': extras.extras?.length,
        'res_extras_*': extras.resourceExtras?.length,
        creator_user_id: rest.creator_user_id,
        my_org,
        include_facets,
      })
        .filter(([, used]) => used)
        .map(([key]) => key)
      if (unsupported.length > 0) {
        throw new ValidationError(
          `Filters not supported with state=draft: ${unsupported.join(', ')}`
        )
      }
      const editorOrgIds = await resolveUserOrgIds(db, user, MANAGE_ROLE)
      // 'purging' rows (a draft purge that crashed mid-flight) are included so
      // the dashboard can offer the DELETE retry that completes the purge
      const result = await service.list({
        offset: rest.offset,
        limit: rest.limit,
        q: rest.q,
        name: rest.name,
        organizations: rest.organization,
        isPrivate: rest.private,
        sortBy: sort_by,
        sortOrder: sort_order,
        state: ['draft', 'purging'],
        viewer: user,
        ...(editorOrgIds !== undefined && {
          draftAccess: { userId: user.id, editorOrgIds },
        }),
      })
      return c.json(result)
    }

    // OpenSearch refuses a page past its result window; the dashboard's my_org
    // listing reads PostgreSQL, which has none
    if (!my_org && rest.offset + rest.limit > SEARCH_RESULT_WINDOW) {
      throw new ValidationError(`offset + limit must be at most ${SEARCH_RESULT_WINDOW}`)
    }

    // state=deleted is only allowed when my_org=true AND user is authenticated
    const effectiveState = state === 'deleted' && my_org && user ? 'deleted' : 'active'

    // Visibility counts every membership — a member may read their org's
    // private datasets. my_org is the dashboard's management listing, so it
    // narrows to the orgs the viewer may write in, the same basis the drafts
    // listing above uses
    const userOrgIds = await resolveUserOrgIds(db, user)
    const manageOrgIds = my_org ? await resolveUserOrgIds(db, user, MANAGE_ROLE) : undefined

    // No editor membership → guaranteed empty result
    if (manageOrgIds?.length === 0) {
      return c.json({ items: [], total: 0, offset: rest.offset, limit: rest.limit })
    }

    // The site's packs read the area filters (`13` is Tokyo's `130001`) and name their counts
    const asksVocabulary = include_facets || rest.area?.length || rest.area_place?.length
    const registry = asksVocabulary ? await siteRegistry(c.get('settings')) : undefined
    const read = (values?: string[]) =>
      registry && values?.length ? readAreas(registry, values) : undefined
    const areaReading = read(rest.area)
    const placeReading = read(rest.area_place)
    const meanings = rest.meaning?.length ? rest.meaning : undefined

    // Build visibility + access filters for SearchAdapter
    const filters: SearchFilters = {
      name: rest.name,
      organizations: rest.organization,
      tags,
      formats: res_format,
      licenses: rest.license_id?.map(canonicalLicenseId),
      groups: rest.groups,
      ...(areaReading && { areas: areaReading.searched }),
      ...(placeReading && { areaPlaces: placeReading.searched }),
      ...(meanings && { meanings }),
      ...extras,
      ...buildVisibilityFilters(user, userOrgIds),
      // my_org filter
      ...(manageOrgIds?.length && { ownerOrgIds: manageOrgIds }),
      // Explicit filters
      ...(rest.private !== undefined && { isPrivate: rest.private }),
      ...(rest.creator_user_id && { creatorUserId: rest.creator_user_id }),
      state: effectiveState,
    }

    // Dashboard (my_org=true) uses PostgreSQL adapter for DB consistency.
    // A search-backend outage surfaces as ServiceUnavailableError (503) from the
    // OpenSearch adapter; DB errors propagate as 500. See SearchAdapter for the mapping.
    const search = my_org ? c.get('dbSearch') : c.get('search')
    const searchResult = await hybridSearch(
      { ...c.var, search },
      {
        q: rest.q ?? '',
        offset: rest.offset,
        limit: rest.limit,
        filters,
        facets: include_facets,
        // On every site: a location is the core's, read with no pack enabled (ADR-073 §10)
        vocabularyFacets: include_facets,
        sortBy: sort_by,
        sortOrder: sort_order,
        // Dashboard filtering (my_org) must stay deterministic — no fusion there
        semantic: rest.semantic && !my_org,
        relax: rest.match === 'relaxed' && !my_org,
      }
    )

    // Build matchedResources + highlights lookup from search results
    const searchMatchedResources: Record<string, MatchedResource[]> = {}
    const searchMatchedResourcesCount: Record<string, MatchedResourcesCount> = {}
    const searchHighlights: Record<
      string,
      { highlightedTitle?: string; highlightedNotes?: string }
    > = {}
    const searchMissingWords: Record<string, string[]> = {}
    for (const item of searchResult.items) {
      if (item.missingWords) searchMissingWords[item.id] = item.missingWords
      if (item.matchedResources && item.matchedResources.length > 0) {
        searchMatchedResources[item.id] = item.matchedResources
        if (item.matchedResourcesCount)
          searchMatchedResourcesCount[item.id] = item.matchedResourcesCount
      }
      if (item.highlightedTitle || item.highlightedNotes) {
        searchHighlights[item.id] = {
          ...(item.highlightedTitle && { highlightedTitle: item.highlightedTitle }),
          ...(item.highlightedNotes && { highlightedNotes: item.highlightedNotes }),
        }
      }
    }

    // SearchAdapter ranks and filters; service.list re-checks visibility and enriches
    const result = await service.list({
      // Echoed back only: the search already cut this page
      offset: rest.offset,
      limit: rest.limit,
      searchMatchIds: searchResult.items.map((i) => i.id),
      searchTotal: searchResult.total,
      searchMatchedResources,
      searchMatchedResourcesCount,
      searchHighlights,
      searchSemanticIds: searchResult.items
        .filter((i) => i.matchSource === 'semantic')
        .map((i) => i.id),
      searchMissingWords,
      state: effectiveState,
      viewer: user,
    })

    // What the search actually did, not what was asked of it. A failed query
    // embedding still answers — with keyword results, which is right — and
    // without this nobody downstream can tell that apart from a hybrid run
    // where the vector leg simply cleared nothing (ADR-053 §8.1).
    const semantic = searchResult.semantic
    // Present only where no dataset held every word (undefined is left out of the JSON)
    const { minWords } = searchResult
    if (include_facets && searchResult.facets && registry) {
      const enriched = await service.enrichFacets(searchResult.facets, user)
      const facets = {
        ...enriched,
        ...nameVocabularyFacets(enriched, registry, {
          areas: areaReading?.codes,
          places: placeReading?.codes,
          meanings,
          lang: rest.lang,
        }),
      }
      // The area filters as they were read (`13` is `130001`), so the screen
      // marks and undoes them by the codes its counts carry (experimental)
      const vocabularyFilters = (areaReading || placeReading) && {
        area: areaReading?.codes ?? [],
        area_place: placeReading?.codes ?? [],
      }
      return c.json({ ...result, facets, semantic, minWords, vocabularyFilters })
    }
    return c.json({ ...result, semantic, minWords })
  }
)

// POST /api/v1/packages/highlights - Fetch content highlights for specific chunks (lazy loading)
packagesRouter.post(
  '/highlights',
  zValidator(
    'json',
    z.object({
      q: z.string().min(1).max(SEARCH_QUERY_MAX_CHARS),
      chunks: z.array(z.string()).min(1).max(200),
    })
  ),
  async (c) => {
    const { q, chunks } = c.req.valid('json')
    const db = c.get('db')
    const user = c.get('user')
    const search = c.get('search')

    // Apply the same visibility scope as search/list so callers cannot pull
    // highlights for chunks of private datasets they cannot see (chunk IDs are
    // deterministic — `<resourceId>_chunk_<n>` — and therefore guessable).
    const userOrgIds = await resolveUserOrgIds(db, user)
    const filters: SearchFilters = buildVisibilityFilters(user, userOrgIds)

    // …and again in the database, as the index can lag a dataset made private
    const resourceOf = (chunk: string) => chunk.slice(0, chunk.lastIndexOf('_chunk_'))
    const readable = await new ResourceService(db).readableIds(chunks.map(resourceOf), user)
    const allowed = chunks.filter((chunk) => readable.has(resourceOf(chunk)))
    if (allowed.length === 0) return c.json({})

    const result = await search.fetchContentHighlights(allowed, q, filters)
    return c.json(result)
  }
)

// POST /api/v1/packages - Create new package (org editor+)
packagesRouter.post('/', zValidator('json', createPackageSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const input = c.req.valid('json')
  const db = c.get('db')
  await checkOrgRole(db, user, input.ownerOrg, 'editor')

  const service = new PackageService(db, c.var)
  const pkg = await service.create(input, user)
  await settleAfterCreate(c, pkg)
  // The detail shape, as every other read returns it — with the pipeline
  // status of the runs just queued.
  return c.json(await service.getDetailByNameOrId(pkg.id, user), 201)
})

/**
 * The post-commit tail of a create, best-effort as a whole: the package is
 * committed by now, and a request that fails here reports it as not created
 * — the retry then refuses its name. See settleResourceWrites.
 */
async function settleAfterCreate(
  c: Context<{ Variables: AppContext }>,
  pkg: { id: string; resources: { id: string; url: string | null; urlType: string | null }[] }
): Promise<void> {
  const db = c.get('db')
  try {
    // One after the other: both take the sync's lock, and side by side the
    // second would find it held and leave its documents to the job
    await syncPackageMetadata(db, c.var, pkg.id)
    await settleResourceWrites(db, c.var, pkg.resources, 'normal')
  } catch (err) {
    c.get('logger').error({ err, packageId: pkg.id }, 'Best-effort post-create sync failed')
  }
}

// POST /api/v1/packages/drafts - Create draft package (any authenticated user, ADR-039)
packagesRouter.post('/drafts', zValidator('json', createDraftPackageSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const input = c.req.valid('json')
  const db = c.get('db')
  // Attaching an org at creation still requires editor rights in that org
  if (input.ownerOrg) {
    await checkOrgRole(db, user, input.ownerOrg, 'editor')
  }

  const service = new PackageService(db)
  const pkg = await service.createDraft(input, user)
  // No search sync — drafts stay out of the index until publish
  await settleAfterCreate(c, pkg)
  return c.json(await service.getDetailByNameOrId(pkg.id, user, 'draft'), 201)
})

// GET /api/v1/packages/:nameOrId - Get package by name or ID
packagesRouter.get(
  '/:nameOrId',
  zValidator('query', z.object({ state: stateParam })),
  async (c) => {
    const nameOrId = c.req.param('nameOrId')
    const user = c.get('user')
    // state=deleted / state=draft require an authenticated user
    const reqState = c.req.valid('query').state
    const effectiveState = reqState && reqState !== 'active' && user ? reqState : 'active'
    const service = new PackageService(c.get('db'))
    const pkg = await service.getDetailByNameOrId(nameOrId, user, effectiveState)
    return c.json(pkg)
  }
)

/** Held until the ZIP is sent, not until its response is built */
const downloadCallerLimit = new CallerLimit(
  'Too many dataset downloads from this caller at once; wait for one to finish',
  30
)

// GET /api/v1/packages/:nameOrId/download - The dataset's files as one ZIP, with a
// datapackage.json that describes them (ADR-080). `section` and `resource_id`, both
// repeatable, narrow it to what either names.
packagesRouter.get(
  '/:nameOrId/download',
  zValidator(
    'query',
    z.object({
      section: repeatedParam,
      resource_id: repeatedParam.pipe(
        z.array(z.uuid().toLowerCase()).max(PACKAGE_DOWNLOAD_MAX_SELECTED).optional()
      ),
    })
  ),
  async (c) => {
    const { section, resource_id } = c.req.valid('query')
    const release = downloadCallerLimit.enter(callerOf(c), PACKAGE_DOWNLOAD_CALLER_MAX)
    try {
      const db = c.get('db')
      const storage = c.get('storage')
      const logger = c.get('logger')
      const pkg = await new PackageService(db).getDetailByNameOrId(
        c.req.param('nameOrId'),
        c.get('user'),
        ['active', 'draft']
      )
      const plan = await planPackageDownload(
        db,
        storage,
        logger,
        pkg,
        { sections: section, resourceIds: resource_id },
        publicOrigin(c.get('env'))
      )

      // No length: Next.js drops it, and it is not known before compressing
      const headers = downloadHeaders(plan.filename, 'application/zip', null)
      // Hono answers HEAD through here
      if (c.req.method === 'HEAD') {
        release()
        return new Response(null, { headers })
      }

      const stream = openPackageZip(storage, plan)
      stream.once('close', release)
      // The status is sent by now: the client sees a transfer that never ends as it should
      const packageId = pkg.id
      const { signal } = c.req.raw
      stream.on('error', (err) => {
        // A client that hung up is ordinary traffic
        if (signal.aborted) logger.info({ packageId }, 'ZIP download cut short')
        else logger.error({ err, packageId }, 'ZIP download failed')
      })
      return new Response(Readable.toWeb(stream) as ReadableStream, { headers })
    } catch (err) {
      release()
      throw err
    }
  }
)

// PUT /api/v1/packages/:nameOrId - Update package (org editor+ / draft editors)
packagesRouter.put('/:nameOrId', zValidator('json', updatePackageSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const input = c.req.valid('json')
  const service = new PackageService(db, c.var)
  // Resolved as a read first, on every write here: a package the caller cannot
  // see is a 404 like one that does not exist, rather than a 403 that confirms
  // the name — 403 is left for the role a visible package requires
  await service.getByNameOrIdWithAccessCheck(nameOrId, user, ['active', 'draft'])

  let before: { private: boolean; ownerOrg: string | null } | undefined
  const pkg = await service.update(nameOrId, input, user, async (existing, tx) => {
    before = existing
    await checkPackageWrite(tx, user, existing, 'editor')
    // Changing ownerOrg requires editor role in the target org
    if (input.ownerOrg && input.ownerOrg !== existing.ownerOrg) {
      await checkOrgRole(tx, user, input.ownerOrg, 'editor')
    }
  })

  // Made private, or moved while private: fewer may see it now, and the index
  // must say so before the edit returns (see writeMarkedPackageDoc)
  const hides =
    pkg.state === 'active' && pkg.private && (!before?.private || before.ownerOrg !== pkg.ownerOrg)
  // syncPackageMetadata skips drafts — they stay out of the index until publish (ADR-039)
  await syncPackageMetadata(db, c.var, pkg.id, { hides })
  return c.json(pkg)
})

// DELETE /api/v1/packages/:nameOrId - Delete package (org editor+ / draft editors)
// Drafts skip the trash and are hard-deleted immediately (ADR-039). 'purging'
// rows (a draft purge that crashed mid-flight) are recovered the same way.
packagesRouter.delete('/:nameOrId', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const service = new PackageService(db, c.var)

  const existing = await service.getByNameOrIdWithAccessCheck(nameOrId, user, [
    'active',
    'draft',
    'purging',
  ])
  if (existing.state === 'draft' || existing.state === 'purging') {
    assertFoundById('Package', nameOrId, existing)
    const purged = await service.purgeDraft(
      existing.id,
      { search: c.get('search'), storage: c.get('storage'), queue: c.get('queue'), actor: user },
      makePackageAuthorize(user, 'editor')
    )
    return c.json(purged)
  }

  const pkg = await service.delete(nameOrId, user, makePackageAuthorize(user, 'editor'))

  // The delete marked the dataset: its document goes under the sync's lock,
  // taking the resource and content documents with it — or, the lock held,
  // with the job. The rows stop saying their content is indexed either way: a
  // restore rebuilds from what they claim
  await writeMarkedPackageDoc(db, c.var, pkg.id, { hides: true })
  await markContentUnindexed(db, { packageId: pkg.id })
  // The delete marked the resources: any document written back meanwhile goes
  await writeMarkedResourceDocs(db, c.var, { packageId: pkg.id })
  return c.json(pkg)
})

// GET /api/v1/packages/:nameOrId/earlier-files - Resources whose version history
// holds files other than the current one, for the editor to see before making
// the package public (ADR-043 §4). Same permission as updating the package.
packagesRouter.get('/:nameOrId/earlier-files', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const pkg = await new PackageService(db).getByNameOrIdWithAccessCheck(
    c.req.param('nameOrId'),
    user,
    ['active', 'draft']
  )
  await checkPackageWrite(db, user, pkg, 'editor')
  return c.json({ items: await new ResourceVersionService(db).listEarlierFiles(pkg.id) })
})

// GET /api/v1/packages/:nameOrId/file-metadata - Which files hold metadata to look
// at, or could not be read (ADR-081). Same permission as
// updating the package; the values stay on each resource's route.
packagesRouter.get('/:nameOrId/file-metadata', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const pkg = await new PackageService(db).getByNameOrIdWithAccessCheck(
    c.req.param('nameOrId'),
    user,
    ['active', 'draft']
  )
  await checkPackageWrite(db, user, pkg, 'editor')
  c.header('Cache-Control', 'private, no-store')
  return c.json({ items: await listFileMetadataChecks(db, pkg.id) })
})

// GET /api/v1/packages/:nameOrId/deleted-resources - The dataset's trash (org editor+)
packagesRouter.get('/:nameOrId/deleted-resources', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const pkg = await new PackageService(db).getByNameOrIdWithAccessCheck(
    c.req.param('nameOrId'),
    user,
    ['active', 'draft']
  )
  await checkPackageWrite(db, user, pkg, 'editor')
  const [items, canPurge] = await Promise.all([
    new ResourceService(db).listDeleted(pkg.id),
    canWritePackage(db, user, pkg, 'admin'),
  ])
  return c.json({ items, canPurge })
})

// POST /api/v1/packages/:nameOrId/publish - Publish a draft (draft editors, ADR-039)
// Idempotent: re-publishing an active package re-runs the sync below, so a
// failed publish-time search sync can be retried with the same request
packagesRouter.post('/:nameOrId/publish', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const service = new PackageService(db, c.var)
  await service.getByNameOrIdWithAccessCheck(nameOrId, user, ['draft', 'active'])

  const pkg = await service.publish(nameOrId, user, makePublishAuthorize(user))

  await rebuildPackageSearch(db, c.var, pkg.id)
  return c.json(pkg)
})

// POST /api/v1/packages/:nameOrId/suggest-metadata - AI metadata suggestions (ADR-040)
// Synchronous and stateless: nothing is persisted; adopting a suggested value
// happens through the ordinary PUT. Same permission as updating the package.
packagesRouter.post(
  '/:nameOrId/suggest-metadata',
  zValidator('json', suggestMetadataRequestSchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const availability = await getSuggestAvailability(c.get('ai'), c.get('settings'))
    if (!availability) {
      throw new ServiceUnavailableError('AI suggestions are not available')
    }

    const db = c.get('db')
    const service = new PackageService(db)
    const existing = await service.getByNameOrIdWithAccessCheck(c.req.param('nameOrId'), user, [
      'active',
      'draft',
    ])
    await checkPackageWrite(db, user, existing, 'editor')

    const suggestService = new MetadataSuggestService(
      db,
      c.get('storage'),
      c.get('ai'),
      c.get('logger')
    )
    const result = await withSuggestSlot(
      async () => {
        // Counted last, so a request denied or refused a turn never consumes quota
        suggestRateLimiter.check(user.id)
        // Read in the turn: the details of a dataset's every resource are large
        const pkg = await service.getDetailByNameOrId(existing.id, user, ['active', 'draft'])
        // Again, on what is about to be sent: the wait may have outlasted the role
        await checkPackageWrite(db, user, pkg, 'editor')
        return suggestService.suggest(pkg, user, {
          locale: c.req.valid('json').locale,
          ...availability,
        })
      },
      { userId: user.id, signal: c.req.raw.signal }
    )
    return c.json(result)
  }
)

// POST /api/v1/packages/:nameOrId/purge - Permanently delete a soft-deleted package (org admin+)
packagesRouter.post('/:nameOrId/purge', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const service = new PackageService(db)
  const existing = await service.getByNameOrIdWithAccessCheck(nameOrId, user, 'deleted')
  assertFoundById('Package', nameOrId, existing)

  // Rows, search docs and every external trace — raw files, previews, retained
  // versions — all under the resources' claim (ADR-044). The DuckLake tables
  // go in the worker, queued with the rows' deletion.
  const pkg = await service.purge(
    existing.id,
    { search: c.get('search'), storage: c.get('storage'), queue: c.get('queue'), actor: user },
    makePackageAuthorize(user, 'admin')
  )
  return c.json(pkg)
})

// POST /api/v1/packages/:nameOrId/restore - Restore a soft-deleted package (org editor+)
// Whoever may delete one may take it back; only the purge is an admin's.
// The body is optional: `{ private: true }` brings it back off the site
packagesRouter.post('/:nameOrId/restore', zValidator('json', restorePackageSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const service = new PackageService(db, c.var)
  await service.getByNameOrIdWithAccessCheck(nameOrId, user, ['deleted', 'active'])

  const pkg = await service.restore(
    nameOrId,
    c.req.valid('json'),
    user,
    makePackageAuthorize(user, 'editor')
  )

  await rebuildPackageSearch(db, c.var, pkg.id, { fromStoredContent: true })
  return c.json(pkg)
})

// PUT /api/v1/packages/:packageId/resources/reorder - Reorder resources (org editor+)
packagesRouter.put(
  '/:packageId/resources/reorder',
  zValidator('json', reorderResourcesSchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const packageId = c.req.param('packageId')

    const packageService = new PackageService(db)
    const pkg = await packageService.getByNameOrIdWithAccessCheck(packageId, user, [
      'active',
      'draft',
    ])
    await checkPackageWrite(db, user, pkg, 'editor')

    const { resourceIds, sections } = c.req.valid('json')
    const resourceService = new ResourceService(db)
    const resources = await resourceService.reorder(pkg.id, resourceIds, sections, user)
    await syncPackageResources(db, c.var, pkg.id, { relabelled: sections !== undefined })

    return c.json(resources)
  }
)

// GET /api/v1/packages/:packageId/resources - List resources for package
packagesRouter.get('/:packageId/resources', async (c) => {
  const packageId = c.req.param('packageId')
  const user = c.get('user')
  const packageService = new PackageService(c.get('db'))
  // Resolve name or ID to UUID, with private/draft visibility check
  const pkg = await packageService.getByNameOrIdWithAccessCheck(packageId, user, [
    'active',
    'draft',
  ])

  const resourceService = new ResourceService(c.get('db'))
  const resources = await resourceService.listByPackage(pkg.id)
  return c.json(resources)
})

// POST /api/v1/packages/:packageId/resources - Add resource to package (org editor+)
packagesRouter.post(
  '/:packageId/resources',
  zValidator('json', createResourceBodySchema),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const db = c.get('db')
    const packageId = c.req.param('packageId')
    const input = c.req.valid('json')

    const packageService = new PackageService(db)
    const pkg = await packageService.getByNameOrIdWithAccessCheck(packageId, user, [
      'active',
      'draft',
    ])
    await checkPackageWrite(db, user, pkg, 'editor')

    const resourceService = new ResourceService(db)
    const resource = await resourceService.create({ ...input, packageId: pkg.id }, user)

    // A draft's resources are indexed at publish (ADR-039); the dataset's own
    // document does not carry its resources, so only their vectors are asked for
    await Promise.all([
      settleResourceWrites(db, c.var, [resource], 'high'),
      enqueueResourceEmbedsIfDue(db, c.var, { packageId: pkg.id }),
    ])
    return c.json(resource, 201)
  }
)
