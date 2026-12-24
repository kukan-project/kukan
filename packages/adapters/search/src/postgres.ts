/**
 * KUKAN PostgreSQL Search Adapter
 * ILIKE-based search on package title/notes/name + resource name/description
 * pg_trgm GIN indexes accelerate queries with 3+ characters
 */

import type {
  SearchAdapter,
  SearchQuery,
  SearchResult,
  ResourceCountQuery,
  SearchFacets,
  SearchFacetBucket,
  DatasetDoc,
  MatchedResource,
  ResourceDoc,
  ContentDoc,
  IndexContentOptions,
  VectorHit,
  VocabularyFacetQuery,
} from './adapter'
import {
  MAX_MATCHED_RESOURCES_PER_PACKAGE,
  MATCHED_FIELDS,
  type ExtrasCondition,
  type SearchFilters,
} from './adapter'
import { escapeLike, expandMeanings } from '@kukan/shared'
import {
  type Database,
  packageTable,
  organization,
  packageTag,
  tag,
  resource,
  group,
  packageGroup,
  publicSummary,
  resourcePipeline,
  scrubbedExtras,
} from '@kukan/db'
import { ilike, eq, and, or, sql, inArray, asc, desc, gte, lte } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'

/** The columns a query term is matched against, by the field the adapters report. */
const MATCH_COLUMNS = {
  name: resource.name,
  description: resource.description,
  section: resource.section,
  // The projection, not the column: a hidden abstract is off the page and out
  // of the index, and matching the raw column would answer searches with text
  // somebody took down (ADR-053 §4.1)
  summary: publicSummary,
} as const

/** One predicate for the package count and the matched-resource list, so the two cannot disagree. */
function resourceMatches(pattern: string): SQL {
  return or(...MATCHED_FIELDS.map((f) => ilike(MATCH_COLUMNS[f], pattern)))!
}

/**
 * Whether `extras` holds the condition's value under its key, by the rule the
 * index is written by (`extrasMatchValues`, ADR-062 §2): the value itself or a
 * scalar element of an array, as `#>> '{}'` prints it — a string unquoted, a
 * number in decimal without an exponent, a boolean as `true` or `false`. A
 * missing key is a JSON null, and fails.
 */
function extrasHold(extras: SQL, { key, value }: ExtrasCondition): SQL {
  return sql`EXISTS (
    SELECT FROM (SELECT ${extras} -> ${key}::text AS h) AS held,
      jsonb_array_elements(
        CASE jsonb_typeof(held.h) WHEN 'array' THEN held.h ELSE jsonb_build_array(held.h) END
      ) AS e(v)
    WHERE jsonb_typeof(e.v) IN ('string', 'number', 'boolean') AND e.v #>> '{}' = ${value}::text
  )`
}

/** Last-resort similarity floor for models without a measured recommendation.
 *  Callers should prefer SEARCH_VECTOR_MIN_SIMILARITY (explicit override) and
 *  then EmbeddingInfo.recommendedMinSimilarity (per-model measurements live with
 *  the AI adapters); settle new models with golden-set evaluation (ADR-034). */
export const DEFAULT_VECTOR_MIN_SIMILARITY = 0.45

export interface PostgresSearchAdapterOptions {
  vectorMinSimilarity?: number
}

type VocabularyField = 'area_roots' | 'area_places' | 'vocab_meanings'

/** One of the vocabulary search fields the profile holds (ADR-073 Step 1c §4.4), as jsonb. */
const vocabularyField = (field: VocabularyField) =>
  sql`(${resourcePipeline.profile} -> 'search' -> ${sql.raw(`'${field}'`)})`

/** A list of strings as a `text[]`, for `?|`. */
const textArray = (values: string[]) =>
  sql`ARRAY[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `
  )}]::text[]`

export class PostgresSearchAdapter implements SearchAdapter {
  private db: Database
  private vectorMinSimilarity: number

  constructor(db: Database, options?: PostgresSearchAdapterOptions) {
    this.db = db
    this.vectorMinSimilarity = options?.vectorMinSimilarity ?? DEFAULT_VECTOR_MIN_SIMILARITY
  }

  /** Build WHERE conditions from search query and filters */
  private buildConditions(query: SearchQuery): SQL[] {
    const state = query.filters?.state ?? 'active'
    const conditions: SQL[] = [eq(packageTable.state, state)]
    const hasQuery = query.q.trim().length > 0

    if (hasQuery) {
      const pattern = `%${escapeLike(query.q)}%`
      conditions.push(
        or(
          ilike(packageTable.name, pattern),
          ilike(packageTable.title, pattern),
          ilike(packageTable.notes, pattern),
          sql`EXISTS (
            SELECT 1 FROM ${resource}
            WHERE ${resource.packageId} = ${packageTable.id}
            AND ${resource.state} = 'active'
            AND ${resourceMatches(pattern)}
          )`
        )!
      )
    }

    // Name prefix filter
    if (query.filters?.name) {
      conditions.push(ilike(packageTable.name, `${escapeLike(query.filters.name)}%`))
    }

    // Organization filter (EXISTS subquery so it works in facet queries without JOIN)
    if (query.filters?.organizations?.length) {
      const orgNames = query.filters.organizations
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM ${organization}
          WHERE ${organization.id} = ${packageTable.ownerOrg}
          AND ${organization.name} IN ${orgNames}
        )`
      )
    }

    // Tags filter (AND — each selected tag must be present)
    if (query.filters?.tags?.length) {
      const tagNames = query.filters.tags
      const count = tagNames.length
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM ${packageTag}
          JOIN ${tag} ON ${packageTag.tagId} = ${tag.id}
          WHERE ${packageTag.packageId} = ${packageTable.id}
          AND ${tag.name} IN ${tagNames}
          HAVING COUNT(DISTINCT ${tag.name}) = ${count}
        )`
      )
    }

    // Formats filter (AND — each selected format must be present)
    if (query.filters?.formats?.length) {
      // Deduplicated once cased: CSV and csv are one format, and the count below must agree
      const fmts = [...new Set(query.filters.formats.map((f) => f.toUpperCase()))]
      const count = fmts.length
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM ${resource}
          WHERE ${resource.packageId} = ${packageTable.id}
          AND ${resource.state} = 'active'
          AND UPPER(${resource.format}) IN ${fmts}
          HAVING COUNT(DISTINCT UPPER(${resource.format})) = ${count}
        )`
      )
    }

    for (const condition of query.filters?.extras ?? []) {
      conditions.push(extrasHold(sql`${packageTable.extras}`, condition))
    }
    // Each on its own EXISTS: some resource meets each, not necessarily one all.
    // Scrubbed by the projection the public read and the index use: a key the
    // health checker left behind is nobody's to match on
    for (const condition of query.filters?.resourceExtras ?? []) {
      conditions.push(
        sql`EXISTS (
          SELECT FROM ${resource}
          WHERE ${resource.packageId} = ${packageTable.id}
          AND ${resource.state} = 'active'
          AND ${extrasHold(scrubbedExtras, condition)}
        )`
      )
    }

    // What some resource's columns stand for (ADR-073 Step 1c), any of the
    // values asked for, as the index's projection put it on the profile
    for (const [field, values] of [
      ['area_roots', query.filters?.areas],
      ['area_places', query.filters?.areaPlaces],
      ['vocab_meanings', expandMeanings(query.filters?.meanings)],
    ] as const) {
      if (!values?.length) continue
      conditions.push(
        sql`EXISTS (
          SELECT FROM ${resource}
          JOIN ${resourcePipeline} ON ${resourcePipeline.resourceId} = ${resource.id}
          WHERE ${resource.packageId} = ${packageTable.id}
          AND ${resource.state} = 'active'
          AND ${vocabularyField(field)} ?| ${textArray(values)}
        )`
      )
    }

    // License filter (OR — a package has one license, AND would always be empty for 2+)
    if (query.filters?.licenses?.length) {
      conditions.push(inArray(packageTable.licenseId, query.filters.licenses))
    }

    // Groups filter (AND — each selected group must be present)
    if (query.filters?.groups?.length) {
      const groupNames = query.filters.groups
      const count = groupNames.length
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM ${packageGroup}
          JOIN ${group} ON ${packageGroup.groupId} = ${group.id} AND ${group.state} = 'active'
          WHERE ${packageGroup.packageId} = ${packageTable.id}
          AND ${group.name} IN ${groupNames}
          HAVING COUNT(DISTINCT ${group.name}) = ${count}
        )`
      )
    }

    if (query.filters?.updatedFrom) {
      conditions.push(gte(packageTable.updated, query.filters.updatedFrom))
    }
    if (query.filters?.updatedTo) {
      conditions.push(lte(packageTable.updated, query.filters.updatedTo))
    }

    // Visibility: exclude private unless in allowed orgs
    if (query.filters?.excludePrivate) {
      if (query.filters.allowPrivateOrgIds?.length) {
        conditions.push(
          or(
            eq(packageTable.private, false),
            inArray(packageTable.ownerOrg, query.filters.allowPrivateOrgIds)
          )!
        )
      } else {
        conditions.push(eq(packageTable.private, false))
      }
    }

    // my_org filter
    if (query.filters?.ownerOrgIds?.length) {
      conditions.push(inArray(packageTable.ownerOrg, query.filters.ownerOrgIds))
    }

    // Explicit private filter
    if (query.filters?.isPrivate !== undefined) {
      conditions.push(eq(packageTable.private, query.filters.isPrivate))
    }

    // Creator filter
    if (query.filters?.creatorUserId) {
      conditions.push(eq(packageTable.creatorUserId, query.filters.creatorUserId))
    }

    return conditions
  }

  /** ORDER BY from the query's sort params, ending on the id (see SearchQuery.sortBy) */
  private buildOrderBy(query: SearchQuery) {
    const col = {
      name: packageTable.name,
      created: packageTable.created,
      updated: packageTable.updated,
      id: packageTable.id,
    }[query.sortBy ?? 'updated']
    const dir = query.sortBy && query.sortOrder === 'asc' ? asc : desc
    return query.sortBy === 'id' ? [dir(col)] : [dir(col), dir(packageTable.id)]
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const offset = query.offset ?? 0
    const limit = query.limit ?? 20
    const hasQuery = query.q.trim().length > 0
    const pattern = hasQuery ? `%${escapeLike(query.q)}%` : ''

    const conditions = this.buildConditions(query)
    const where = and(...conditions)

    // Count total matching rows
    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(packageTable)
      .leftJoin(organization, eq(packageTable.ownerOrg, organization.id))
      .where(where!)

    // Fetch matching rows with organization name
    const rows = await this.db
      .select({
        id: packageTable.id,
        name: packageTable.name,
        title: packageTable.title,
        notes: packageTable.notes,
        organization: organization.name,
      })
      .from(packageTable)
      .leftJoin(organization, eq(packageTable.ownerOrg, organization.id))
      .where(where!)
      .orderBy(...this.buildOrderBy(query))
      .limit(limit)
      .offset(offset)

    // Fetch tags and matched resources in parallel
    const packageIds = rows.map((r) => r.id)
    const tagsByPackage: Record<string, string[]> = {}
    const matchedByPackage: Record<string, MatchedResource[]> = {}
    const matchedTotal: Record<string, number> = {}

    if (packageIds.length > 0) {
      const [tagRows, matchedRows] = await Promise.all([
        this.db
          .select({
            packageId: packageTag.packageId,
            tagName: tag.name,
          })
          .from(packageTag)
          .innerJoin(tag, eq(packageTag.tagId, tag.id))
          .where(inArray(packageTag.packageId, packageIds))
          .orderBy(tag.name),
        hasQuery && query.matchDetails !== false
          ? this.db
              .select({
                id: resource.id,
                packageId: resource.packageId,
                name: resource.name,
                description: resource.description,
                format: resource.format,
                section: resource.section,
                // The projection, so a hidden abstract is not served back
                summary: publicSummary,
                // Which of the fields the row came through, for the card to fold on
                onName: sql<boolean>`${ilike(MATCH_COLUMNS.name, pattern)}`,
                onDescription: sql<boolean>`${ilike(MATCH_COLUMNS.description, pattern)}`,
                onSection: sql<boolean>`${ilike(MATCH_COLUMNS.section, pattern)}`,
                onSummary: sql<boolean>`${ilike(MATCH_COLUMNS.summary, pattern)}`,
              })
              .from(resource)
              .where(
                and(
                  inArray(resource.packageId, packageIds),
                  eq(resource.state, 'active'),
                  resourceMatches(pattern)
                )
              )
          : Promise.resolve([]),
      ])

      for (const row of tagRows) {
        if (!tagsByPackage[row.packageId]) {
          tagsByPackage[row.packageId] = []
        }
        tagsByPackage[row.packageId].push(row.tagName)
      }

      // Group matched resources by package and cap per MAX_MATCHED_RESOURCES_PER_PACKAGE
      for (const row of matchedRows) {
        if (!matchedByPackage[row.packageId]) {
          matchedByPackage[row.packageId] = []
        }
        matchedTotal[row.packageId] = (matchedTotal[row.packageId] ?? 0) + 1
        if (matchedByPackage[row.packageId].length < MAX_MATCHED_RESOURCES_PER_PACKAGE) {
          const on = {
            name: row.onName,
            description: row.onDescription,
            section: row.onSection,
            summary: row.onSummary,
          }
          matchedByPackage[row.packageId].push({
            id: row.id,
            name: row.name ?? undefined,
            description: row.description ?? undefined,
            format: row.format ?? undefined,
            section: row.section ?? undefined,
            summary: row.summary ?? undefined,
            matchedOn: MATCHED_FIELDS.filter((f) => on[f]),
          })
        }
      }
    }

    const items: DatasetDoc[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      title: row.title ?? undefined,
      notes: row.notes ?? undefined,
      organization: row.organization ?? undefined,
      tags: tagsByPackage[row.id] ?? [],
      ...(matchedByPackage[row.id] && {
        matchedResources: matchedByPackage[row.id],
        // Every match was carried up to the cap; past it, the rest is only counted
        matchedResourcesCount: {
          total: matchedTotal[row.id],
          atLeast: matchedTotal[row.id] > matchedByPackage[row.id].length,
        },
      }),
    }))

    // Compute facets if requested
    let facets: SearchFacets | undefined
    if (query.facets) {
      facets = await this.computeFacets(
        where!,
        query.vocabularyFacets
          ? { areas: query.filters?.areas, places: query.filters?.areaPlaces }
          : undefined
      )
    }

    return { items, total: count, offset, limit, ...(facets && { facets }) }
  }

  /** Compute facet counts via SQL aggregations */
  private async computeFacets(
    where: SQL,
    vocabulary?: VocabularyFacetQuery
  ): Promise<SearchFacets> {
    const [orgRows, tagRows, formatRows, licenseRows, groupRows, areaRows, placeRows, meaningRows] =
      await Promise.all([
        // Organization facet
        this.db
          .select({
            name: organization.name,
            count: sql<number>`COUNT(*)::int`.as('count'),
          })
          .from(packageTable)
          .innerJoin(organization, eq(packageTable.ownerOrg, organization.id))
          .where(where)
          .groupBy(organization.name),

        // Tags facet
        this.db
          .select({
            name: tag.name,
            count: sql<number>`COUNT(DISTINCT ${packageTable.id})::int`.as('count'),
          })
          .from(packageTable)
          .innerJoin(packageTag, eq(packageTag.packageId, packageTable.id))
          .innerJoin(tag, eq(packageTag.tagId, tag.id))
          .where(where)
          .groupBy(tag.name),

        // Formats facet
        this.db
          .select({
            name: sql<string>`UPPER(${resource.format})`.as('name'),
            count: sql<number>`COUNT(DISTINCT ${packageTable.id})::int`.as('count'),
          })
          .from(packageTable)
          .innerJoin(
            resource,
            and(eq(resource.packageId, packageTable.id), eq(resource.state, 'active'))
          )
          .where(and(where, sql`${resource.format} IS NOT NULL AND ${resource.format} != ''`))
          .groupBy(sql`UPPER(${resource.format})`),

        // Licenses facet
        this.db
          .select({
            name: packageTable.licenseId,
            count: sql<number>`COUNT(*)::int`.as('count'),
          })
          .from(packageTable)
          .where(
            and(
              where,
              sql`${packageTable.licenseId} IS NOT NULL AND ${packageTable.licenseId} != ''`
            )
          )
          .groupBy(packageTable.licenseId),

        // Groups facet
        this.db
          .select({
            name: group.name,
            count: sql<number>`COUNT(DISTINCT ${packageTable.id})::int`.as('count'),
          })
          .from(packageTable)
          .innerJoin(packageGroup, eq(packageGroup.packageId, packageTable.id))
          .innerJoin(group, and(eq(packageGroup.groupId, group.id), eq(group.state, 'active')))
          .where(where)
          .groupBy(group.name),

        // What the resources' columns stand for (ADR-073 Step 1c). The places
        // below the top-level ones asked for, only where they are asked for
        vocabulary ? this.vocabularyFacet(where, 'area_roots') : [],
        vocabulary?.areas?.length
          ? this.vocabularyFacet(where, 'area_places', { only: ['area_roots', vocabulary.areas] })
          : vocabulary?.places?.length
            ? this.vocabularyFacet(where, 'area_places', {
                only: ['area_places', vocabulary.places],
              })
            : [],
        vocabulary ? this.vocabularyFacet(where, 'vocab_meanings', { byConcept: true }) : [],
      ])

    const toBuckets = (rows: { name: string | null; count: number }[]): SearchFacetBucket[] =>
      rows.filter((r) => r.name != null).map((r) => ({ name: r.name!, count: r.count }))

    return {
      organizations: toBuckets(orgRows),
      tags: toBuckets(tagRows),
      formats: toBuckets(formatRows),
      licenses: toBuckets(licenseRows),
      groups: toBuckets(groupRows),
      areas: toBuckets(areaRows),
      areaPlaces: toBuckets(placeRows),
      meanings: toBuckets(meaningRows),
    }
  }

  /**
   * Datasets per value of one of the profile's vocabulary search fields, over
   * the resources whose `only[0]` holds one of `only[1]` where given. `byConcept`
   * counts a meaning's concept, a dataset once whichever kinds it holds.
   */
  private async vocabularyFacet(
    where: SQL,
    field: VocabularyField,
    { only, byConcept = false }: { only?: [VocabularyField, string[]]; byConcept?: boolean } = {}
  ): Promise<{ name: string; count: number }[]> {
    const value = byConcept ? sql`split_part(v.value, ':', 1)` : sql`v.value`
    const { rows } = await this.db.execute<{ name: string; count: number }>(sql`
      SELECT ${value} AS name, COUNT(DISTINCT ${packageTable.id})::int AS count
      FROM ${packageTable}
      JOIN ${resource} ON ${resource.packageId} = ${packageTable.id} AND ${resource.state} = 'active'
      JOIN ${resourcePipeline} ON ${resourcePipeline.resourceId} = ${resource.id}
      CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(${vocabularyField(field)}, '[]'::jsonb)) AS v(value)
      WHERE ${where}
      ${only ? sql`AND ${vocabularyField(only[0])} ?| ${textArray(only[1])}` : sql``}
      GROUP BY ${value}
    `)
    return rows
  }

  // No-op: PostgreSQL adapter searches directly via SQL.
  // Index write/delete operations are handled by database cascade.
  async deletePackage(_id: string): Promise<void> {}
  async deleteAllPackages(): Promise<void> {}
  async bulkIndexPackages(_docs: DatasetDoc[]): Promise<void> {}
  async bulkIndexResources(_docs: ResourceDoc[]): Promise<void> {}
  async deleteResources(_resourceIds: string[]): Promise<void> {}
  async deleteAllResources(): Promise<void> {}
  async indexContent(_doc: ContentDoc, _options?: IndexContentOptions): Promise<void> {}
  async deleteContent(_resourceId: string): Promise<void> {}
  async deleteAllContents(): Promise<void> {}

  // Not supported in PostgreSQL mode (returns null).
  async getIndexStats() {
    return null
  }
  /** Nothing is fixed at index creation here: every query re-reads the columns */
  async analysisStale() {
    return false
  }
  /** Content lives in the resource's own row, so it cannot outlive it */
  async indexedContentResources() {
    return []
  }
  async countIndexedContentResources() {
    return 0
  }
  async indexedDocumentIds() {
    return []
  }
  async reanalyseIndex() {
    return null
  }
  async pendingRepair() {
    return null
  }
  async markRepaired() {}
  async getDocument(_index: string, _id: string) {
    return null
  }
  async browseDocuments(_index: string, _options?: Record<string, unknown>) {
    return null
  }
  async getContentChunks() {
    return []
  }
  async browseContentsByResource() {
    return null
  }
  async fetchContentHighlights(
    _chunkDocIds: string[],
    _queryText: string,
    _filters?: SearchFilters
  ): Promise<Record<string, string>> {
    // PostgreSQL fallback produces no content highlights.
    return {}
  }

  /** A per-call offset (admin tuning, ADR-036) shifts the floor within [0, 1] */
  vectorFloor(minSimilarityOffset?: number): number {
    return minSimilarityOffset
      ? Math.min(1, Math.max(0, this.vectorMinSimilarity + minSimilarityOffset))
      : this.vectorMinSimilarity
  }

  async searchByVector(
    vector: number[],
    modelKey: string,
    filters: SearchFilters,
    k: number,
    minSimilarityOffset?: number
  ): Promise<VectorHit[]> {
    // Reuse the keyword-search filter builder (q: '' skips the ILIKE branch)
    const conditions = this.buildConditions({ q: '', filters })
    const vectorParam = JSON.stringify(vector)
    // Cut below the similarity floor — kNN otherwise pads top-k with noise.
    const floor = this.vectorFloor(minSimilarityOffset)
    const maxDistance = 1 - floor

    // The CASE guard makes `<=>` evaluate only on rows of the requested vector
    // space — a bare AND leaves the planner free to compute the distance on
    // other rows first, which errors when a model/dimension migration leaves
    // vectors of different dimensions side by side. The expression appears once
    // (ORDER BY references the output alias) so the ~KB-sized vector parameter
    // is bound and the distance computed a single time per row.
    const distance = sql<number>`CASE WHEN ${resource.embeddingModel} = ${modelKey}
      THEN ${resource.embedding} <=> ${vectorParam}::vector END`

    // One vector per resource, one row per package (ADR-054): a package is
    // placed at its closest resource, and that resource is named. DISTINCT ON
    // is what keeps the window full of *distinct* packages — taking the top k
    // resources instead lets one package's sheets consume it.
    const best = this.db
      .selectDistinctOn([resource.packageId], {
        packageId: resource.packageId,
        resourceId: resource.id,
        distance: distance.as('distance'),
      })
      .from(resource)
      .innerJoin(packageTable, eq(resource.packageId, packageTable.id))
      .where(
        and(
          ...conditions,
          eq(resource.state, 'active'),
          sql`${resource.embedding} IS NOT NULL`,
          eq(resource.embeddingModel, modelKey)
        )
      )
      // The id picks one of a package's resources that tie on distance
      .orderBy(resource.packageId, sql`"distance"`, resource.id)
      .as('best')

    const rows = await this.db
      .select({ id: best.packageId, resourceId: best.resourceId, distance: best.distance })
      .from(best)
      // Ties at the k boundary must fall the same way on every page (fusion slices this)
      .orderBy(best.distance, best.packageId)
      .limit(k)

    // Rows are distance-ascending, so thresholding the k results here is
    // exactly equivalent to a WHERE-clause cut.
    return rows
      .filter((row) => row.distance <= maxDistance)
      .map((row) => ({ id: row.id, resourceId: row.resourceId, similarity: 1 - row.distance }))
  }

  async facetsForIds(ids: string[], vocabulary?: VocabularyFacetQuery): Promise<SearchFacets> {
    return this.computeFacets(inArray(packageTable.id, ids), vocabulary)
  }

  async sumResourceCount(query?: ResourceCountQuery): Promise<number> {
    const conditions = this.buildConditions({ q: query?.q ?? '', filters: query?.filters })

    const [{ count }] = await this.db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(packageTable)
      .innerJoin(
        resource,
        and(eq(resource.packageId, packageTable.id), eq(resource.state, 'active'))
      )
      .where(and(...conditions))

    return count
  }
}
