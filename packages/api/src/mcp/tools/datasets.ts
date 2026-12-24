/**
 * MCP Tools — Dataset search and retrieval
 */

import {
  NATIONWIDE,
  sectionLayout,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_RESULT_WINDOW,
  ValidationError,
} from '@kukan/shared'
import { z } from 'zod'
import { offsetNumber, limitNumber } from '../../middleware/validator'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Database } from '@kukan/db'
import type { MatchedResource, MatchedResourcesCount, SearchAdapter } from '@kukan/search-adapter'
import { queryTerms } from '@kukan/search-adapter'
import type { MeteredAI } from '@kukan/ai-adapter'
import type { Logger } from '@kukan/shared'
import { PackageService } from '../../services/package-service'
import { hybridSearch } from '../../services/search/hybrid-search'
import { CallerLimit } from '../../services/concurrency/caller-limit'
import { resolveUserOrgIds, buildVisibilityFilters, type AuthUser } from '../../auth/permissions'
import { CONCEPTS, placeName, placeRoots, registryFor, type Registry } from '@kukan/vocabulary'
import { readAreas, siteRegistry } from '../../services/search/vocabulary-facets'
import type { SystemSettingService } from '../../services/system-setting'
import { MCP_SEARCH_CALLER_MAX } from '../../config'

interface DatasetToolsContext {
  db: Database
  search: SearchAdapter
  /** PostgreSQL adapter carrying the vectors (hybrid search, ADR-034) */
  dbSearch: SearchAdapter
  ai: MeteredAI
  logger: Logger
  user?: AuthUser
  /** Runtime settings: the hybrid search's, and the vocabulary packs the area filters read (ADR-073) */
  settings?: SystemSettingService
  /** Where an anonymous request came from, for the search's per-caller share */
  clientIp?: string
}

const searchCallerLimit = new CallerLimit(
  'Too many dataset searches from this caller at once; wait for one to finish',
  1
)

/** A place as a caller can tell it from others of its name, by its top-level place, and pass it back by code. */
function placeLabel(registry: Registry, code: string): string {
  const root = placeRoots(registry, code).find((r) => r !== code)
  const names = [root && placeName(registry, root), placeName(registry, code)].filter(Boolean)
  return `${names.join(' ')} (${code})`
}

/**
 * The area filters as the index holds them, and what to tell the caller about
 * the values that named no one place: kept among the codes, so they match
 * nothing rather than nothing narrowing — the caller is told, and can retry.
 */
function areaFilters(
  registry: Registry,
  area: string[] | undefined,
  areaPlace: string[] | undefined
): { areas?: string[]; areaPlaces?: string[]; notes: string[] } {
  const notes: string[] = []
  if (registry.schemes.length === 0) {
    // No place is known here, so no value is worth a note of its own
    notes.push(
      'This site reads no area codes (no vocabulary pack is enabled), so the area filters match nothing.'
    )
    return { areas: area, areaPlaces: areaPlace, notes }
  }
  const read = (values: string[] | undefined, param: string, topLevel: boolean) => {
    if (!values?.length) return undefined
    const reading = readAreas(registry, values)
    for (const value of reading.unknown) {
      notes.push(
        `${param}: no place is known as "${value}".` +
          (topLevel ? ' The whole country is "*".' : '')
      )
    }
    for (const { value, candidates } of reading.ambiguous) {
      notes.push(
        `${param}: "${value}" names several places; pass one by code in area_place: ` +
          candidates.map((c) => placeLabel(registry, c)).join(', ') +
          '.'
      )
    }
    for (const code of reading.codes) {
      if (code === NATIONWIDE) {
        if (!topLevel) notes.push('area_place: "*" (the whole country) goes in area.')
        continue
      }
      const roots = placeRoots(registry, code)
      if (roots.length === 0) continue
      const isTop = roots.includes(code)
      if (topLevel && !isTop) {
        notes.push(
          `area: ${placeLabel(registry, code)} is not a top-level area; pass it in area_place.`
        )
      } else if (!topLevel && isTop) {
        notes.push(
          `area_place: ${placeLabel(registry, code)} is a top-level area; pass it in area.`
        )
      }
    }
    return reading.searched
  }
  return {
    areas: read(area, 'area', true),
    areaPlaces: read(areaPlace, 'area_place', false),
    notes,
  }
}

/** How many matched files to name before the count speaks for the rest. */
const MAX_NAMED_RESOURCES = 5

/**
 * Which files in a dataset the query actually matched, and on what account.
 *
 * A dataset is the unit of the result and the wrong unit to act on: one holding
 * many files answers the question with one of them, and without this the
 * caller's next move is to fetch the dataset and guess. The reason matters as
 * much as the name — a semantic hit means the query's words appear nowhere in
 * the file, so a caller that goes looking for them will not find them (ADR-054).
 */
export function matchedResourceLines(item: {
  matchedResources?: MatchedResource[]
  matchedResourcesCount?: MatchedResourcesCount
}): string[] {
  const matched = item.matchedResources ?? []
  if (matched.length === 0) return []
  const named = matched.slice(0, MAX_NAMED_RESOURCES).map((r) => {
    const why =
      r.matchSource === 'semantic'
        ? `by meaning${r.similarity !== undefined ? ` ${r.similarity.toFixed(2)}` : ''}`
        : r.matchSource === 'content'
          ? 'in its contents'
          : r.matchedOn?.includes('summary')
            ? 'in its AI-written description'
            : 'in its name or description'
    return `     - ${r.name || '(untitled)'} [${r.format || 'unknown'}] (${why}, ID: ${r.id})`
  })
  // Against the count, not the array: the adapters carry at most
  // MAX_MATCHED_RESOURCES_PER_PACKAGE entries and keep the real total beside
  // them, so subtracting from what was carried under-reports a package that
  // matched past the cap. `atLeast` says the total is itself a floor.
  const count = item.matchedResourcesCount
  const total = Math.max(count?.total ?? matched.length, matched.length)
  const rest = total - named.length
  // A floor can sit below what was carried: a semantic hit added to a capped
  // list leaves the total where it was and marks it `atLeast` rather than
  // raising it on a guess. Then the remainder computes to none, and saying
  // nothing would present the named ones as the whole of it.
  const more =
    rest > 0
      ? count?.atLeast
        ? `at least ${rest} more`
        : `${rest} more`
      : count?.atLeast
        ? 'possibly more'
        : null
  return [`   Matched files:`, ...named, ...(more ? [`     …and ${more}`] : [])]
}

export function registerDatasetTools(server: McpServer, ctx: DatasetToolsContext) {
  const { db, user } = ctx

  server.registerTool(
    'search_datasets',
    {
      description:
        'Search datasets in the data catalog by keyword, optionally narrowed to tables whose columns cover an area or stand for a kind of thing (experimental). Returns matching datasets with title, description, organization, and available formats, and — where a dataset holds several files — which of them matched and on what account (its name, its contents, its AI-written description, or its meaning). Results may include semantically related datasets beyond exact keyword matches. ' +
        "A dataset matches by keyword if it holds every word of q; where none does, those holding most of them are returned instead, each with the words it lacks. Give a few words in the catalog's language, those its title or description would use; if nothing fits, drop a word or try another. " +
        "To find the part of a document's text that answers a question, use search_passages.",
      inputSchema: {
        q: z.string().max(SEARCH_QUERY_MAX_CHARS).describe('Search query keywords'),
        organization: z.string().optional().describe('Filter by organization name (slug)'),
        tags: z.array(z.string()).optional().describe('Filter by tag names'),
        offset: offsetNumber
          .default(0)
          .describe(
            `Number of results to skip (for pagination); offset + limit is at most ${SEARCH_RESULT_WINDOW}`
          ),
        limit: limitNumber(50).default(10).describe('Maximum number of results'),
        semantic: z
          .boolean()
          .default(true)
          .describe('Set false for exact keyword matching only (no semantically related results)'),
        area: z
          .array(z.string().max(100))
          .max(20)
          .optional()
          .describe(
            'Top-level areas (prefectures in Japan) some table column of the dataset covers, any of them: ' +
              'by name (東京都) or code (13 or 130001). "*" is a table covering the whole country. ' +
              'Experimental; needs the site to read area codes'
          ),
        area_place: z
          .array(z.string().max(100))
          .max(20)
          .optional()
          .describe(
            'Places below the top level (municipalities in Japan) a table column covers, any of them: ' +
              'by name with its prefecture (東京都中央区, 北海道函館市) or by code (131024). Experimental'
          ),
        meaning: z
          .array(z.enum(CONCEPTS))
          .max(CONCEPTS.length)
          .optional()
          .describe(
            'What some table column stands for, any of them: "admin-area" (administrative areas, as codes ' +
              'or names) or "location" (a latitude and longitude pair). Experimental'
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ q, organization, tags, offset, limit, semantic, area, area_place, meaning }) => {
      if (offset + limit > SEARCH_RESULT_WINDOW) {
        throw new ValidationError(`offset + limit must be at most ${SEARCH_RESULT_WINDOW}`)
      }
      const releaseCaller = searchCallerLimit.enter(
        { userId: user?.id, ip: ctx.clientIp },
        MCP_SEARCH_CALLER_MAX
      )
      try {
        // The site's packs read the area values; with no settings to read, none is enabled
        const [userOrgIds, registry] = await Promise.all([
          resolveUserOrgIds(db, user),
          area?.length || area_place?.length
            ? ctx.settings
              ? siteRegistry(ctx.settings)
              : registryFor([])
            : undefined,
        ])
        const visibility = buildVisibilityFilters(user, userOrgIds)
        const { areas, areaPlaces, notes } = registry
          ? areaFilters(registry, area, area_place)
          : { notes: [] }

        const result = await hybridSearch(ctx, {
          q,
          offset,
          limit,
          semantic,
          relax: true,
          filters: {
            ...(organization && { organizations: [organization] }),
            ...(tags?.length && { tags }),
            ...(areas && { areas }),
            ...(areaPlaces && { areaPlaces }),
            ...(meaning?.length && { meanings: meaning }),
            ...visibility,
          },
        })

        // The search ranks; the database says what each dataset is and whether
        // this caller may see it — the index's copy can lag a write
        const hitById = new Map(result.items.map((hit) => [hit.id, hit]))
        const { items } = await new PackageService(db).list({
          searchMatchIds: result.items.map((i) => i.id),
          searchTotal: result.total,
          viewer: user,
        })
        // Said first, so no result below is read as holding every word
        const relaxed =
          result.minWords !== undefined && items.length > 0
            ? `Nothing matched every word of "${q}" at once, so fewer were required: the keyword matches below hold at least ${result.minWords} of its ${queryTerms(q).length} words and name any they lack; matches by meaning may hold none.\n\n`
            : ''
        // Said first: a filter that named no place explains an empty or narrow result
        const filterNotes = notes.length > 0 ? notes.join('\n') + '\n\n' : ''
        const text =
          filterNotes +
          (items.length === 0
            ? `No datasets found for "${q}".`
            : relaxed +
              items
                .map((item, i) => {
                  const org = item.orgName || ''
                  const formats = item.formats.split(',').filter(Boolean).join(', ')
                  const missing = hitById.get(item.id)?.missingWords ?? []
                  return [
                    `${i + 1}. ${item.title || item.name}`,
                    `   Name: ${item.name}`,
                    org && `   Organization: ${org}`,
                    item.notes && `   Description: ${item.notes.slice(0, 200)}`,
                    formats && `   Formats: ${formats}`,
                    missing.length > 0 && `   Lacks: ${missing.join(', ')}`,
                    ...matchedResourceLines(hitById.get(item.id) ?? {}),
                  ]
                    .filter(Boolean)
                    .join('\n')
                })
                .join('\n\n') +
              `\n\nTotal: ${result.total} datasets found (showing ${items.length})`)

        return { content: [{ type: 'text' as const, text }] }
      } finally {
        releaseCaller()
      }
    }
  )

  server.registerTool(
    'get_dataset',
    {
      description:
        'Get detailed information about a specific dataset, including all its resources. ' +
        'Returns the title, name, ID, organization, full description, tags, groups, and ' +
        'timestamps, then the resources in page order under their section headings, each with ' +
        'its ID, format, and a description cut to 100 characters. Pass a resource ID to ' +
        'get_resource for its full metadata, or to get_resource_schema before querying it.',
      inputSchema: {
        nameOrId: z.string().describe('Dataset name (slug) or UUID'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ nameOrId }) => {
      const service = new PackageService(db)
      const result = await service.getDetailByNameOrId(nameOrId, user)

      // The public page's headings, one per level, with the resources a level deeper (ADR-050)
      const rows = result.resources ?? []
      const resources =
        sectionLayout(rows)
          .flatMap(({ depth, headings }, i) => [
            ...headings.map((h) => `${'  '.repeat(h.depth)}[${h.label}]`),
            `${'  '.repeat(depth + 1)}${i + 1}. ${rows[i].name || '(untitled)'}` +
              ` (ID: ${rows[i].id})` +
              (rows[i].format ? ` [${rows[i].format}]` : '') +
              (rows[i].description ? ` — ${rows[i].description.slice(0, 100)}` : ''),
          ])
          .join('\n') || '  (none)'

      const tags = result.tags?.map((t) => t.name).join(', ') || ''
      const groups = result.groups?.map((g) => g.title || g.name).join(', ') || ''

      const text = [
        `Title: ${result.title || result.name}`,
        `Name: ${result.name}`,
        `ID: ${result.id}`,
        result.organization &&
          `Organization: ${result.organization.title || result.organization.name}`,
        result.notes && `Description: ${result.notes}`,
        tags && `Tags: ${tags}`,
        groups && `Groups: ${groups}`,
        result.private !== undefined && `Private: ${result.private}`,
        `Created: ${result.created}`,
        `Updated: ${result.updated}`,
        `\nResources:\n${resources}`,
      ]
        .filter(Boolean)
        .join('\n')

      return { content: [{ type: 'text' as const, text }] }
    }
  )
}
