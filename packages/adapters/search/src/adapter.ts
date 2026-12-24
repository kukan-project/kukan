/**
 * KUKAN Search Adapter Interface
 * Pluggable search backend (OpenSearch or PostgreSQL)
 */

import type { ContentType } from '@kukan/shared'

// ============================================================
// Search Types
// ============================================================

/** The resource metadata fields a query term can match, as the adapters report them.
 *  Shared, so the two adapters cannot disagree about what is searchable — the
 *  abstract is in the keyword leg on both (ADR-053 §8.1). */
export const MATCHED_FIELDS = ['name', 'description', 'section', 'summary'] as const
export type MatchedField = (typeof MATCHED_FIELDS)[number]

export interface MatchedResource {
  id: string
  name?: string
  description?: string
  format?: string
  /** The section the resource is drawn under (ADR-050) */
  section?: string
  /** The AI-written abstract (ADR-053). Whole — the PostgreSQL leg cannot
   *  fragment, and the card clamps it */
  summary?: string
  /** The metadata fields the query matched — what the hit is on account of */
  matchedOn?: MatchedField[]
  /** Highlighted name (HTML with <mark> tags) */
  highlightedName?: string
  /** Highlighted description (HTML with <mark> tags) */
  highlightedDescription?: string
  /** Highlighted section (HTML with <mark> tags) */
  highlightedSection?: string
  /** The abstract around the match, marked (HTML with <mark> tags) */
  highlightedSummary?: string
  /** Highlighted snippets from content match (up to 3 fragments) */
  contentSnippets?: string[]
  /** What the match is on account of: the resource's metadata, its extracted
   *  content, or — with no word to point at — its meaning (ADR-054) */
  matchSource?: 'metadata' | 'content' | 'semantic'
  /** Cosine similarity the vector leg matched at — on a 'semantic' entry only.
   *  What the floor is measured against, so it travels with the hit */
  similarity?: number
  /** Content chunk document ID for lazy highlight loading (passed to POST /highlights) */
  _contentDocId?: string
  /** Whether the latest version was read as a table (ADR-057 decision 9). Not
   *  in the index: the service adds it from the database, as a reprocess
   *  changes it without touching the resource's document */
  hasTable?: boolean
}

export interface MatchedResourcesCount {
  total: number
  atLeast: boolean
}

/** Document stored in the kukan-resources index (metadata only) */
export interface ResourceDoc {
  /** Resource UUID (used as OpenSearch document ID) */
  id: string
  /** Parent package UUID */
  packageId: string
  name?: string
  description?: string
  format?: string
  /** The section the resource is drawn under (ADR-050) */
  section?: string
  /** The AI-written abstract, absent when hidden or never written (ADR-053) */
  summary?: string
  /** A table's column names, the most telling thing about it to search (ADR-063) */
  columns?: string[]
  /**
   * What the table's columns stand for (ADR-073 Step 1c): `<concept>:<kind>`,
   * the top-level places they cover (`*` nationwide), and the places below
   * them. Filtered on and counted, not searched; experimental
   */
  vocab_meanings?: string[]
  area_roots?: string[]
  area_places?: string[]
  /** Filtered on by key and value, not searched (ADR-062) */
  extras?: Record<string, unknown>
}

/** Document stored in the kukan-contents index (extracted text for full-text search) */
export interface ContentDoc {
  /** Resource UUID */
  resourceId: string
  /** Parent package UUID */
  packageId: string
  /** Extracted text content (one chunk) */
  extractedText: string
  /** Content type for indexed text */
  contentType: ContentType
  /** Zero-based chunk index */
  chunkIndex: number
  /** Size of this chunk in bytes */
  chunkSize?: number
}

/** Maximum matched resources returned per package across all search adapters.
 *  Also used as OpenSearch inner_hits size (must be <= index.max_inner_result_window, default 100). */
export const MAX_MATCHED_RESOURCES_PER_PACKAGE = 100

/**
 * What wraps a matched word in a passage fragment. Private-use characters, so
 * no text a resource holds can be taken for one and no markup has to be escaped.
 */
export const PASSAGE_MARK = { open: '', close: '' } as const

/** How a backend cuts the passages of the resources a search found (ADR-061 §決定 4). */
export interface ContentPassageOptions {
  /** The length of a fragment, in characters: about a passage's */
  fragmentChars: number
  /** Fragments to take from one chunk, best first */
  fragmentsPerChunk: number
  /** Chunks to take from one resource, best first: a long document is many, and would crowd out the rest */
  chunksPerResource: number
}

/** One chunk of a resource's text that matched, and the fragments cut from it. */
export interface ContentPassageHit {
  resourceId: string
  /** Which chunk of the resource's text, from 0 */
  chunkIndex: number
  /** Fragments of the chunk's text, best first, each matched word wrapped in {@link PASSAGE_MARK} */
  fragments: string[]
}

export interface DatasetDoc {
  id: string
  name: string
  title?: string
  notes?: string
  tags?: string[]
  organization?: string
  license_id?: string
  groups?: string[]
  /** Filtered on by key and value, not searched (ADR-062). Written, never read back */
  extras?: Record<string, unknown>
  matchedResources?: MatchedResource[]
  /** How many resources matched in all — `atLeast` when the adapter could not
   *  settle it: it carried fewer than matched, or content hits past its cap are
   *  chunks whose resources cannot be told */
  matchedResourcesCount?: MatchedResourcesCount
  private?: boolean
  owner_org_id?: string
  creator_user_id?: string
  created?: Date | string
  updated?: Date | string
  /** Highlighted title (HTML with <mark> tags) — populated by search only */
  highlightedTitle?: string
  /** Highlighted notes (HTML with <mark> tags) — populated by search only */
  highlightedNotes?: string
  /** 'semantic' when the hit came from vector search only (no keyword match) */
  matchSource?: 'semantic'
  /** The words of q the dataset does not hold — on a hit of a search that
   *  required fewer than all of them (`SearchQuery.minWords`) */
  missingWords?: string[]
  [key: string]: unknown
}

/** A vector-search hit (pgvector cosine similarity, ADR-034 / ADR-054) */
export interface VectorHit {
  /** Package UUID — the unit a result is returned in */
  id: string
  /** The resource whose vector this is: the package's closest one, which is
   *  what puts the package where it is and the table the reader is sent to */
  resourceId: string
  /** Cosine similarity in [−1, 1] (1 = identical direction) */
  similarity: number
}

/** One `extras_<key>=<value>` condition: the key holds the value, compared whole (ADR-062) */
export interface ExtrasCondition {
  key: string
  value: string
}

/**
 * A number in decimal without an exponent — `1e-7` as `0.0000001` — which is
 * how PostgreSQL prints a jsonb number. The two adapters must spell a number
 * alike, and jsonb has lost the spelling it was written in.
 */
function plainDecimal(n: number): string {
  const spelled = String(n)
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(spelled)
  if (!m) return spelled
  const [, sign, lead, rest = '', exponent] = m
  const digits = lead + rest
  // Where the point falls among the digits
  const point = 1 + Number(exponent)
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length)
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
}

/**
 * The values an `extras` value is matched as (ADR-062 §2): a string as it is, a
 * number in decimal without an exponent, a boolean as `true` or `false`, and
 * each scalar of an array; an object or null as nothing. A query parameter has
 * no type, so `5` and `"5"` are one. The PostgreSQL adapter states the same
 * rule in SQL (`extrasHold`).
 */
export function extrasMatchValues(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (typeof value === 'number') return [plainDecimal(value)]
  if (typeof value === 'boolean') return [String(value)]
  if (Array.isArray(value))
    return value.flatMap((v) => (Array.isArray(v) ? [] : extrasMatchValues(v)))
  return []
}

export interface SearchFilters {
  // Content filters
  name?: string
  organizations?: string[]
  tags?: string[]
  formats?: string[]
  licenses?: string[]
  groups?: string[]
  /** All must hold on the dataset's own `extras` (ADR-062) */
  extras?: ExtrasCondition[]
  /** Each must hold on some resource's `extras` — not necessarily the same one (ADR-062) */
  resourceExtras?: ExtrasCondition[]
  /**
   * What some resource's columns stand for (ADR-073 Step 1c; experimental),
   * each held by any of its values: top-level places by canonical code (`*`
   * nationwide), the places below them, and meanings by concept (`admin-area`),
   * whichever kind its columns are written in
   */
  areas?: string[]
  areaPlaces?: string[]
  meanings?: string[]
  /** `updated` within this range, either end open — CKAN's `metadata_modified:[a TO b]` */
  updatedFrom?: Date
  updatedTo?: Date
  // Visibility + access filters
  excludePrivate?: boolean
  allowPrivateOrgIds?: string[]
  ownerOrgIds?: string[]
  creatorUserId?: string
  isPrivate?: boolean
  // State filter (default: 'active')
  state?: 'active' | 'deleted'
}

/** The vocabulary counts asked for: the places below are counted where areas or places are chosen */
export interface VocabularyFacetQuery {
  areas?: string[]
  places?: string[]
}

export interface SearchQuery {
  q: string
  offset?: number
  limit?: number
  filters?: SearchFilters
  /** Request aggregation-based facet counts */
  facets?: boolean
  /**
   * With `facets`, count what tables' columns stand for too (ADR-073 Step 1c):
   * only where the site enables a vocabulary pack, so no other site pays for it
   */
  vocabularyFacets?: boolean
  /**
   * Sort field. When omitted, adapters use their default (OpenSearch: _score
   * then updated for queries, updated for browse; PostgreSQL: updated DESC).
   * Every order ends on `id`, in the same direction, so rows sharing a value
   * keep one order and `offset` pages neither overlap nor skip; `id` alone
   * needs nothing after it.
   */
  sortBy?: 'updated' | 'created' | 'name' | 'id'
  /** Sort direction (default: desc) */
  sortOrder?: 'asc' | 'desc'
  /**
   * How many of q's words (`queryTerms`) a dataset must hold to match; all of
   * them when omitted. Ignored by an adapter without `countsWords`.
   */
  minWords?: number
  /**
   * `false` where the caller reads only which datasets matched: the results
   * come without `matchedResources` and highlights, the costly part of a long page
   */
  matchDetails?: boolean
}

/**
 * The words of a query, as a search counts them for `SearchQuery.minWords`:
 * what it is spaced into, each once. A word the analyser cuts further, as it
 * does Japanese written without spaces, is still one word, held or not as a whole.
 * Not the passage scan's `queryWords`, which cuts words into runs of script.
 */
export function queryTerms(q: string): string[] {
  return [...new Set(q.split(/\s+/).filter(Boolean))]
}

/** Narrows the resources with content indexed */
export interface ContentResourceFilter {
  /** Only those with a chunk of more bytes than this: text cut under a larger
   *  chunk size than the one in force. A ZIP's file list is one document
   *  whatever its size, so it is never among them. */
  chunkedAbove?: number
}

/** Query parameters for resource count aggregation (no pagination needed) */
export interface ResourceCountQuery {
  q?: string
  filters?: SearchFilters
}

export interface SearchFacetBucket {
  name: string
  count: number
}

export interface SearchFacets {
  organizations: SearchFacetBucket[]
  groups: SearchFacetBucket[]
  tags: SearchFacetBucket[]
  formats: SearchFacetBucket[]
  licenses: SearchFacetBucket[]
  /** Datasets per value of the resources' vocabulary fields (ADR-073 Step 1c). `areaPlaces`
   *  is counted only where `areas` is asked for, over the datasets that hold them;
   *  `meanings` per concept, a dataset once whichever kinds its columns are written in */
  areas: SearchFacetBucket[]
  areaPlaces: SearchFacetBucket[]
  meanings: SearchFacetBucket[]
}

export interface SearchResult {
  items: DatasetDoc[]
  total: number
  offset: number
  limit: number
  facets?: SearchFacets
  /** The `minWords` the search applied — unset when every word was required */
  minWords?: number
}

// ============================================================
// Adapter Interface
// ============================================================

/** How a content chunk is written (see `SearchAdapter.indexContent`) */
export interface IndexContentOptions {
  /** False: return without waiting for the chunk to become searchable */
  waitForRefresh?: boolean
}

/**
 * A bulk write the index refused some documents of. The others were written:
 * a caller clearing what it wrote can clear everything but these.
 */
export class BulkIndexError extends Error {
  constructor(readonly failedIds: string[]) {
    const named = failedIds.slice(0, 10).join(', ')
    super(`Bulk indexing failed for ${failedIds.length} documents: ${named}`)
    this.name = 'BulkIndexError'
  }
}

export interface SearchAdapter {
  // ---- Dataset-level index (kukan-packages) ----

  /** Delete a dataset from the index */
  deletePackage(id: string): Promise<void>

  /** Bulk index multiple dataset documents */
  bulkIndexPackages(docs: DatasetDoc[]): Promise<void>

  /** Delete all dataset documents (for full rebuild) */
  deleteAllPackages(): Promise<void>

  // ---- Resource-level index (kukan-resources) ----

  /** Delete several resources from the resource index in one request */
  deleteResources(resourceIds: string[]): Promise<void>

  /** Bulk index multiple resource documents */
  bulkIndexResources(docs: ResourceDoc[]): Promise<void>

  /** Delete all resource documents (for full rebuild) */
  deleteAllResources(): Promise<void>

  // ---- Content-level index (kukan-contents) ----

  /**
   * Index extracted text content for a resource. Upsert semantics.
   *
   * Waits for the write to become searchable unless `waitForRefresh` is false.
   * A writer of several chunks waits on its last only: a chunk not yet
   * searchable is also invisible to the delete-by-query that clears a
   * resource's content, so the last write of a batch is the one that waits.
   */
  indexContent(doc: ContentDoc, options?: IndexContentOptions): Promise<void>

  /** Delete content for a resource */
  deleteContent(resourceId: string): Promise<void>

  /** Delete all content documents (for full rebuild) */
  deleteAllContents(): Promise<void>

  // ---- Cross-index operations ----

  /** Search for datasets (kukan-packages + kukan-resources + kukan-contents via msearch) */
  search(query: SearchQuery): Promise<SearchResult>

  /** Whether `search` honours `SearchQuery.minWords` — the PostgreSQL fallback
   *  matches q as one string, with no words to count */
  readonly countsWords?: boolean

  /** Sum total active resource count across packages matching the given query/filters */
  sumResourceCount(query?: ResourceCountQuery): Promise<number>

  /** Get index statistics (document counts, sizes). Returns null if not supported. */
  getIndexStats(): Promise<IndexStats | null>

  /**
   * Whether the live index was created under an analysis the code no longer
   * defines. Its own call rather than part of `getIndexStats`, because what
   * asks is a dashboard notice that should cost one request, not a page of
   * counts. False on a backend that fixes no analysis at index creation.
   *
   * Throws where the answer cannot be had. A caller that only decorates a
   * screen should read that as "say nothing"; a job that would otherwise
   * acknowledge its message must not read it as "already current".
   */
  analysisStale(): Promise<boolean>

  /**
   * The resources that have content indexed, a page at a time, so a caller can
   * tell which of them the database no longer has. `after` continues from the
   * last id of the previous page. Empty on a backend that indexes no content.
   */
  indexedContentResources(after?: string, limit?: number): Promise<string[]>

  /**
   * How many resources have content indexed, narrowed by `filter`, in one
   * request — exact up to the tens of thousands. Zero on a backend that
   * indexes no content.
   */
  countIndexedContentResources(filter?: ContentResourceFilter): Promise<number>

  /**
   * The ids of the package or resource documents in the index, ascending, a
   * page at a time — what a rebuild compares with the database to find the
   * documents nothing will overwrite. `after` continues from the last id of the
   * previous page. Empty on a backend that keeps no documents of its own.
   */
  indexedDocumentIds(
    type: 'package' | 'resource',
    after?: string,
    limit?: number
  ): Promise<string[]>

  /**
   * Rebuild the index under the analysis the code now defines, keeping the
   * documents: create the next index, copy into it, swap the alias, drop the
   * old one. Null on a backend whose analysis is not fixed at creation — the
   * PostgreSQL fallback re-reads its own columns on every query — the same way
   * `getIndexStats` answers for a backend with no index to describe.
   *
   * **Writes during the copy land on the index being replaced and are lost
   * with it.** The window is the copy, seconds on a small catalogue; a document
   * written inside it is restored by the ordinary metadata rebuild.
   */
  reanalyseIndex(): Promise<{ from: string; to: string; documents: number } | null>

  /**
   * When the copy that produced the live index began, while its repair is
   * unfinished. Null where nothing is pending, or on a backend that copies no
   * index. Recorded on the index rather than in the job, because a queue
   * message may be delivered again to a process that knows nothing of the
   * attempt that swapped.
   */
  pendingRepair(): Promise<Date | null>

  /** Record that the repair of the live index is done */
  markRepaired(): Promise<void>

  /** Get a single document from an index by ID. Returns null if not found or not supported. */
  getDocument(
    index: 'packages' | 'resources' | 'contents',
    id: string
  ): Promise<Record<string, unknown> | null>

  /** Browse/search documents in an index with pagination. Returns null if not supported. */
  browseDocuments(
    index: 'packages' | 'resources' | 'contents',
    options: { q?: string; offset?: number; limit?: number }
  ): Promise<BrowseResult | null>

  /** Get individual content chunks for a resource. Returns empty array if not supported. */
  getContentChunks(
    resourceId: string
  ): Promise<Array<{ id: string; chunkIndex: number; chunkSize: number }>>

  /** Browse contents grouped by resource. Returns null if not supported. */
  browseContentsByResource(options: {
    q?: string
    offset?: number
    limit?: number
  }): Promise<ContentBrowseResult | null>

  /**
   * The passages of `resourceIds`' text that match `queryText`, cut by the
   * backend from its own index (ADR-061 §決定 4). A word need not be in every
   * passage: any of them makes one. Absent on a backend that does not index
   * text, where the caller reads the text itself.
   * `filters` MUST carry the caller's visibility scope, as for fetchContentHighlights.
   */
  fetchContentPassages?(
    resourceIds: string[],
    queryText: string,
    options: ContentPassageOptions,
    filters?: SearchFilters
  ): Promise<ContentPassageHit[]>

  /** Fetch content highlights for specific chunk document IDs.
   *  Returns a map of chunkDocId → highlighted snippet.
   *  Used for lazy-loading snippets after initial search results are displayed.
   *  `filters` MUST carry the caller's visibility scope (excludePrivate /
   *  allowPrivateOrgIds) so chunks from private datasets the caller cannot see
   *  are not returned — the chunk IDs are caller-supplied and guessable. */
  fetchContentHighlights(
    chunkDocIds: string[],
    queryText: string,
    filters?: SearchFilters
  ): Promise<Record<string, string>>

  /** Vector similarity search over resource embeddings (pgvector, ADR-034 /
   *  ADR-054). PostgreSQL-only — vectors live in the resource table regardless
   *  of the BM25 backend, so callers use the dbSearch adapter. `modelKey` is the
   *  vector-space key from embeddingKey() (model@dimensions), NOT the bare
   *  model name. `filters` MUST carry the caller's visibility scope. Absent on
   *  backends without vector support. `minSimilarityOffset` shifts the
   *  configured similarity floor per call (admin tuning, ADR-036); the
   *  adjusted floor is clamped to [0, 1]. */
  /**
   * The similarity floor `searchByVector` will apply for this offset — the
   * model's measured floor shifted by the admin's notches (ADR-036).
   *
   * Asked rather than recomputed by the caller, so the two cannot drift: the
   * fusion weighs each vector vote by how far it sits above this line, and a
   * vote weighed against a different line than the one that admitted it is
   * exactly the kind of quiet disagreement that ends up in a bill or a bug.
   * PostgreSQL-only, like searchByVector.
   */
  vectorFloor?(minSimilarityOffset?: number): number

  searchByVector?(
    vector: number[],
    modelKey: string,
    filters: SearchFilters,
    k: number,
    minSimilarityOffset?: number
  ): Promise<VectorHit[]>

  /** Facet counts for an explicit set of package IDs — used to merge vector-only
   *  hits into the BM25 facets (hybrid search). PostgreSQL-only, like searchByVector. */
  facetsForIds?(ids: string[], vocabulary?: VocabularyFacetQuery): Promise<SearchFacets>
}

export interface BrowseResult {
  items: Array<{ id: string; source: Record<string, unknown> }>
  total: number
  offset: number
  limit: number
}

/** Grouped content browse result — one entry per resource */
export interface ContentBrowseItem {
  resourceId: string
  packageId: string
  contentType: string
  chunks: number
  totalSize: number
  resourceName?: string
  resourceFormat?: string
}

export interface ContentBrowseResult {
  items: ContentBrowseItem[]
  total: number
  offset: number
  limit: number
}

export interface IndexStatsEntry {
  docCount: number
  /** Most recently indexed documents (up to 5) */
  recentDocs: Array<{ id: string; name?: string; updated?: string }>
}

export interface IndexStats {
  indexName: string
  totalSizeBytes: number
  packages: IndexStatsEntry
  resources: IndexStatsEntry
  contents: IndexStatsEntry
}
