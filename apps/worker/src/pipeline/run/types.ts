/**
 * Worker-only pipeline type definitions.
 * Shared types (PipelineStatus, PipelineStepName, etc.) come from @kukan/shared.
 */

import type { Readable } from 'node:stream'
import type { ContentDoc, IndexContentOptions } from '@kukan/search-adapter'
import type { ObjectMeta } from '@kukan/storage-adapter'
import type {
  FileMetadataReading,
  NoTableReason,
  ReadingProposal,
  OverridableColumnRole,
  PackageDbState,
  ResourceSchema,
} from '@kukan/shared'
import type { PublishedContent } from '@kukan/api/services/pipeline/storage-pointer'
import type { IngestResult } from '@kukan/lake'
import type { LakeIngestRow } from '@kukan/api/services/lake/lake-catalog'
import type { ResourceClaim } from '@kukan/api/services/pipeline/pipeline-claim'
import type { VersionResult } from './version-gate'
import type { SummaryDeps } from '../steps/summarize'
import type { SettledReading } from '../interpret/table/settled-types'
import type { InterpretResult } from '../steps/interpret'

/** Minimal resource data needed by pipeline steps */
export interface ResourceForPipeline {
  id: string
  packageId: string
  name: string | null
  description: string | null
  url: string | null
  urlType: string | null
  format: string | null
  hash: string | null
  size: number | null
  /** Key of the object holding the content, null when nothing is stored yet. */
  storageKey: string | null
}

export interface PipelineContext {
  /**
   * What the Summarize step needs, or null where this deployment writes no
   * abstracts — generation switched off, or no provider that can (ADR-053).
   *
   * Null is not a failure and records nothing: the step is not even started,
   * so a site that switches generation on later has nothing to clear, and one
   * that never does is not told on every resource page that it could have.
   */
  summary: SummaryDeps | null
  /**
   * The vocabulary packs the site enables (ADR-073 §決定 8), read per call: the
   * setting is runtime. Absent where a caller reads no vocabulary.
   */
  vocabularyPacks?: () => Promise<string[]>
  /**
   * The roles a person gave the resource's columns (ADR-063 §決定 5), read per
   * call like the packs: the rebuild an override queues must read it. Absent
   * where a caller reads none.
   */
  roleOverrides?: (resourceId: string) => Promise<Record<string, OverridableColumnRole> | null>
  /**
   * Reading only. Creating an object goes through {@link putObject}, and not
   * offering the raw write here is what keeps that from being bypassed — a step
   * cannot record nothing if it has nothing to write with (ADR-045).
   */
  storage: {
    download(key: string): Promise<Readable>
    /** The object's size as storage holds it, or null when there is none. */
    head(key: string): Promise<{ size: number } | null>
  }
  /**
   * Have the file scanned for malware, where the site scans (ADR-088): always
   * where it `arrived` in this run, from a URL; one stored before it only where
   * nothing is known of it. An upload's scan is queued as it completes.
   */
  requestFileScan(file: {
    resourceId: string
    storageKey: string
    hash: string
    arrived: boolean
  }): Promise<void>
  /** Get an active resource by ID */
  getResource(id: string): Promise<ResourceForPipeline | null>
  /** Get a package's state (null when the package doesn't exist) */
  getPackageState(packageId: string): Promise<PackageDbState | null>
  /**
   * Publish the object this run wrote as the resource's content (ADR-043).
   *
   * @returns whether this run's object became the live content.
   */
  publishContent(id: string, content: PublishedContent): Promise<boolean>
  /** Record whether the page at `url` may be framed (ADR-086), if that is still the resource's URL. */
  recordFramable(id: string, url: string, framable: boolean): Promise<void>
  /**
   * Write an object, recording the key first (ADR-045).
   *
   * The record is what makes the object reachable if this run dies before a
   * pointer references it; the statement that commits the pointer removes it.
   * Every object this pipeline creates goes through here, so forgetting is not
   * a thing a step can do.
   */
  putObject(key: string, body: Buffer | Readable, meta?: ObjectMeta): Promise<void>
  /**
   * Atomically acquire a fetch slot for the given FQDN: 0 when it was taken
   * (the last fetch was an interval ago, or there was none), else the seconds
   * until it is free. Turns handed out by {@link reserveFetchTurn} are not
   * consulted: this is for a run that holds one, or that cannot wait for one.
   */
  acquireFetchSlot(fqdn: string): Promise<number>
  /**
   * Take the host's slot now if it is free and no run is waiting for it, or
   * else the next turn after every run that is: the seconds until that turn,
   * 0 when the slot was taken. A run given a turn comes back to it and takes
   * the slot with {@link acquireFetchSlot}, rather than asking again behind
   * everyone who asked since.
   */
  reserveFetchTurn(fqdn: string): Promise<number>
  /** Index extracted content into the search index, waiting for it to become
   *  searchable unless told not to (see `SearchAdapter.indexContent`).
   *  No-op when OpenSearch is not configured. */
  indexContent(doc: ContentDoc, options?: IndexContentOptions): Promise<void>
  /** Delete all content chunks for a resource.
   *  No-op when OpenSearch is not configured. */
  deleteContent(resourceId: string): Promise<void>
  /**
   * Create the resource's current file as its next version (ADR-043 layer 1).
   *
   * The whole sequence — change gate, next number, own or copy, insert — is
   * protected by the run's claim on the resource, not a lock of its own
   * (ADR-044 §5).
   * Nothing else is choosing a version number while the claim is held, so the
   * reads need no transaction. What the claim does not catch is a run taken over
   * for being stale and still alive, which the pointer comparison in the gate is
   * there for.
   */
  createVersion(input: {
    resourceId: string
    /** Only for the key a copy needs; the ordinary path mints none. */
    packageId: string
    /**
     * The key this run wrote, holding the content to create — and the key the
     * version names when nothing else owns it (ADR-043 §1). Nothing rewrites
     * it, so the bytes the version promises are the ones Fetch measured; the
     * two cannot come apart, and no copy has to be made to keep them together.
     */
    currentStorageKey: string
    /** Hash Fetch measured on that object; gates version creation, and is recorded. */
    contentHash: string
    /** Size Fetch measured on that object. */
    contentSize: number
    /**
     * This run's claim. The version row is the one thing creating a version leaves
     * behind for the resource rather than for the run, so it is written under
     * the claim like every other durable write (ADR-044 §4).
     */
    claim: ResourceClaim
  }): Promise<VersionResult>
  /**
   * The active version holding exactly these bytes, or null (ADR-046).
   *
   * What Interpret reads. Asked rather than taken from the creation, because a
   * run that created nothing still has a version to interpret: the content was
   * already there under an earlier number, and its earlier interpretation may
   * have failed. The same lookup answers both, and the file it names never
   * changes — which is what makes interpretation re-runnable.
   *
   * Null means no version holds this run's content: the creation failed, or
   * another run moved the pointer and this one is no longer describing the
   * resource. Either way there is nothing to interpret yet, and the run that
   * does create these bytes will interpret them.
   *
   * The format comes back with it, and it is the one Interpret reads by
   * (ADR-046 §6) — and so do the settled types the version froze, where it
   * froze any, as the reading Interpret applies (Versioning ii-c §8.3).
   */
  versionForContent(
    resourceId: string,
    contentHash: string
  ): Promise<{
    version: number
    storageKey: string
    size: number
    format: string | null
    reading?: SettledReading
  } | null>
  /**
   * Whether the derivatives already on the row were made from these bytes.
   *
   * Asked by a run that created no version — the same content arriving again.
   * The version file it would read is immutable (ADR-046), so an interpretation
   * of it cannot come out differently the second time, and a 100MB CSV would be
   * downloaded, run through DuckDB, written as Parquet and uploaded to arrive at
   * the file that is already there.
   *
   * A previous run that got partway through must still be finished, so every
   * part of this is a thing that could be missing: the preview key (or, for a
   * document, which has none, its text's) and a `sourceHash` naming these bytes, `contentIndexed`, and no lake ingest still
   * outstanding for the version. The first two are written by the same run —
   * Interpret replaces the metadata and Index merges into it — so they never
   * describe two different contents.
   *
   * False whenever it cannot be sure. Skipping wrongly is the failure that says
   * nothing: a stale preview and a missing index both look like a healthy
   * resource.
   */
  derivativesDescribe(resourceId: string, contentHash: string, version: number): Promise<boolean>
  /**
   * What the last interpretation of `version` left, as Index reads it: the
   * preview key, a document's text, a table's schema and profile and the text encoding —
   * or null where the row does not describe it, and only interpreting the
   * bytes again can say. For a run that indexes the content again without
   * interpreting it (`indexOnly`).
   *
   * Asks less than {@link derivativesDescribe}: whether the content is indexed
   * is the question the run is there to answer, and a lake ingest still owed
   * is the hourly sweep's to finish.
   */
  storedInterpretation(
    resourceId: string,
    contentHash: string,
    version: number
  ): Promise<Pick<
    InterpretResult,
    'previewKey' | 'encoding' | 'schema' | 'profile' | 'documentText'
  > | null>
  /**
   * Record what Interpret made of a version (ADR-046).
   *
   * Separate from the creation because the version is settled first: no schema
   * exists at that point, and one that never arrives is a normal state rather
   * than a lost write. Conditioned on the claim in its own statement, like the
   * insert it follows — the claim comes from the run-scoped context.
   */
  recordVersionSchema(opts: {
    resourceId: string
    version: number
    schema: ResourceSchema
    /** Why the schema is empty, when it is. Absent once a table came out. */
    noTableReason?: NoTableReason
    /**
     * A workbook that is not a plain table: every reason it missed (Excel-tables
     * spec §8.3.1). Absent otherwise, which clears one an earlier reading left.
     */
    readingProposal?: ReadingProposal
    claim?: ResourceClaim
  }): Promise<void>
  /** Whether the version has a reading of its embedded metadata, failed or not (ADR-081). */
  hasFileMetadata(resourceId: string, version: number): Promise<boolean>
  /** Record one, conditioned on the claim like {@link recordVersionSchema}. */
  recordFileMetadata(opts: {
    resourceId: string
    version: number
    reading: FileMetadataReading
    claim?: ResourceClaim
  }): Promise<void>
  /**
   * The active version holding exactly these bytes and not yet in DuckLake, or
   * null (ADR-043 layer 2).
   *
   * Asked every run, not only when a version was just created: a Lake step that
   * failed once would otherwise never retry — the next run finds the content
   * unchanged, creates none, and once a newer version exists the backfill
   * cannot reach the older one either, leaving that pair permanently undiffable.
   */
  pendingLakeVersion(resourceId: string, contentHash: string): Promise<number | null>
  /**
   * Layer 2 (ADR-043 Phase ii): load a created version's tabular content into
   * DuckLake from the table an interpretation produced, and record the snapshot
   * on the version row (ADR-046). Returns null when nothing was loaded: the
   * context was built without a DuckLake config, the version is not
   * outstanding, or the resource is to be rebuilt rather than added to — whose
   * job this queues (ADR-067 §6).
   */
  ingestLakeVersion(opts: LakeIngestRow): Promise<IngestResult | null>
  /**
   * Say the run is still working under its claim, and throw `RunCancelledError`
   * if it no longer holds its resource. Set by `heldContext`; what work too long
   * to check only at its writes polls (the heavy process, ADR-059), which would
   * otherwise read as stale and be taken over before its own time limit.
   */
  keepHeld?(): Promise<void>
}
