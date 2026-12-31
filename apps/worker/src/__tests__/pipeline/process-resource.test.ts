import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import { inspect } from 'node:util'
import { processResource } from '../../pipeline/process-resource'
import type { Database } from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import { getStorageKey } from '@kukan/shared'
import { errors as osErrors } from '@opensearch-project/opensearch'
import { executeSummarize, type SummaryDeps } from '../../pipeline/steps/summarize'

const logged = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }))
vi.mock('@kukan/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kukan/shared')>()),
  createLogger: () => ({ ...logged, child: () => logged }),
}))

// Mock all step modules
vi.mock('../../pipeline/steps/fetch', () => ({
  executeFetch: vi.fn(),
}))
vi.mock('../../pipeline/steps/interpret', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../pipeline/steps/interpret')>()),
  executeInterpret: vi.fn(),
}))
vi.mock('../../pipeline/interpret/file-metadata', () => ({ readFileMetadata: vi.fn() }))
vi.mock('../../pipeline/steps/lake', () => ({
  executeLake: vi.fn(),
}))
vi.mock('../../pipeline/steps/summarize', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../pipeline/steps/summarize')>()),
  executeSummarize: vi.fn(),
}))
vi.mock('../../pipeline/steps/index-content', () => ({
  executeIndexContent: vi.fn(),
}))

// Mock StepTracker
const mockTracker = {
  beginRun: vi.fn(),
  mergeMetadata: vi.fn(),
  startStep: vi.fn(),
  completeStep: vi.fn(),
  failStep: vi.fn(),
  failOpenStep: vi.fn(),
  skipStep: vi.fn(),
  updateStatus: vi.fn(),
  updateInterpretResult: vi.fn(),
  contentIndexMark: vi.fn(),
  raiseContentIndexMark: vi.fn(),
  lowerContentIndexMark: vi.fn(),
}

vi.mock('../../pipeline/run/step-tracker', () => ({
  StepTracker: vi.fn(function () {
    return mockTracker
  }),
  // The run's exit when it has been killed; the orchestrator branches on it.
  RunCancelledError: class RunCancelledError extends Error {},
}))

/**
 * The claim is the database's (ADR-044) and is tested against a real one; what
 * belongs here is what the run does with each answer it gets back.
 */
const claim = vi.hoisted(() => ({ answer: 'ran' as 'ran' | 'held' | 'absent' }))

vi.mock('@kukan/api/services/pipeline/pipeline-claim', () => ({
  withResourceClaim: vi.fn(
    async (
      _db: unknown,
      resourceId: string,
      fn: (c: { id: string; resourceId: string; owner: string }) => Promise<void>
    ) => {
      if (claim.answer !== 'ran') return { status: claim.answer }
      return { status: 'ran', result: await fn({ id: 'pipeline-1', resourceId, owner: 'run-1' }) }
    }
  ),
  // The held context asks before each index write
  stillHolds: vi.fn(async () => true),
}))

// Import mocked modules
import { executeFetch } from '../../pipeline/steps/fetch'
import { executeInterpret } from '../../pipeline/steps/interpret'
import { readFileMetadata } from '../../pipeline/interpret/file-metadata'
import { executeLake } from '../../pipeline/steps/lake'
import { executeIndexContent } from '../../pipeline/steps/index-content'
import {
  HeavyShortOfMemoryError,
  HeavyTimedOutError,
  WorkerStoppingError,
} from '../../heavy/process'
import {
  createPipelineContextMock,
  type PipelineContextMock,
} from '../test-helpers/pipeline-context'

function createMockCtx(): PipelineContextMock {
  const ctx = createPipelineContextMock()
  ctx.createVersion.mockResolvedValue({ created: true, version: 1 })
  // What the interpretation reads (ADR-046): the version holding this run's content.
  ctx.versionForContent.mockResolvedValue({
    version: 1,
    storageKey: getStorageKey('pkg-1', 'res-1', 'v1'),
    size: 42,
    format: 'CSV',
  })
  return ctx
}

/**
 * Make the mocked interpretation hand a table to its caller, the way the real
 * one does once the Parquet is on disk (ADR-046). Without this the hook never
 * fires and the Lake step has nothing to load.
 */
const TABLE_PATH = '/tmp/kukan-x/data.csv.parquet'
const TABLE_PREVIEW_KEY = 'previews/pkg-1/res-1.tok.parquet'

function interpretProducesTable() {
  vi.mocked(executeInterpret).mockImplementation(async (_r, _p, _s, _f, _ctx, hooks) => {
    await hooks?.onTable?.(TABLE_PATH)
    return { previewKey: TABLE_PREVIEW_KEY, encoding: 'UTF8' }
  })
}

/** Steps in order, so an assertion names the step rather than a number. */
const STEP = {
  fetch: 'step-0',
  version: 'step-1',
  interpret: 'step-2',
  lake: 'step-3',
  index: 'step-4',
}

function createMockQueue(): JobQueue {
  return {
    enqueue: vi.fn().mockResolvedValue('job-requeue'),
    enqueueMany: vi.fn().mockResolvedValue([]),
    transaction: vi.fn() as unknown as JobQueue['transaction'],
    countJobs: vi.fn(),
    listJobs: vi.fn(),
    retryDead: vi.fn(),
    reviveDead: vi.fn(),
    deleteDead: vi.fn(),
    pruneDead: vi.fn(),
    process: vi.fn(),
    stop: vi.fn(),
  }
}

describe('processResource', () => {
  let ctx: PipelineContextMock
  let db: Database
  let queue: JobQueue
  let stepCounter: number

  beforeEach(() => {
    vi.clearAllMocks()
    ctx = createMockCtx()
    db = {} as Database
    queue = createMockQueue()
    stepCounter = 0

    claim.answer = 'ran'
    mockTracker.beginRun.mockResolvedValue(undefined)
    mockTracker.mergeMetadata.mockResolvedValue(undefined)
    mockTracker.startStep.mockImplementation(() => Promise.resolve(`step-${stepCounter++}`))
    mockTracker.completeStep.mockResolvedValue(undefined)
    mockTracker.failStep.mockResolvedValue(undefined)
    mockTracker.skipStep.mockResolvedValue(undefined)
    mockTracker.updateStatus.mockResolvedValue(undefined)
    mockTracker.updateInterpretResult.mockResolvedValue(null)
    mockTracker.contentIndexMark.mockResolvedValue(null)
    mockTracker.raiseContentIndexMark.mockResolvedValue(undefined)
    mockTracker.lowerContentIndexMark.mockResolvedValue(undefined)

    // Version step defaults to creating a new version (v1).
    // Lake step defaults to a no-op (no DuckLake configured in these tests).
    vi.mocked(executeLake).mockResolvedValue({ status: 'skipped' })
  })

  describe('when the vocabulary packs change while the table is read (ADR-073)', () => {
    const tableRead = (packs: string[]) => {
      vi.mocked(executeFetch).mockResolvedValue({
        storageKey: 'resources/pkg-1/res-1',
        format: 'CSV',
        packageId: 'pkg-1',
        hash: 'sha256:abc',
        size: 42,
        arrived: true,
        status: 'fetched',
      })
      vi.mocked(executeInterpret).mockResolvedValue({
        previewKey: TABLE_PREVIEW_KEY,
        encoding: 'UTF8',
        profile: { columns: [] },
        vocabularyPacks: packs,
      })
      vi.mocked(executeIndexContent).mockResolvedValue(null)
    }
    const rebuilds = () =>
      vi
        .mocked(queue.enqueue)
        .mock.calls.filter(([, payload]) => (payload as { rebuildOnly?: boolean }).rebuildOnly)

    it('queues the table to be read again under the packs as they are now', async () => {
      tableRead([])
      ctx.vocabularyPacks = vi.fn().mockResolvedValue(['JP'])

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(rebuilds()).toEqual([
        [
          'resource-pipeline',
          { resourceId: 'res-1', rebuildOnly: true },
          { unlessWaiting: true, priority: 'low' },
        ],
      ])
    })

    it('queues nothing when the packs are as they were read, in any order', async () => {
      tableRead(['JP', 'XA'])
      ctx.vocabularyPacks = vi.fn().mockResolvedValue(['XA', 'JP'])

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(rebuilds()).toEqual([])
    })
  })

  it('should run all steps for CSV resource', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockResolvedValue({
      previewKey: 'previews/pkg-1/res-1.parquet',
      encoding: 'UTF8',
    })
    vi.mocked(executeIndexContent).mockResolvedValue({
      contentIndexed: true,
      contentType: 'tabular',
      contentOriginalSize: 5000,
      contentIndexedSize: 5000,
      contentTruncated: false,
      contentChunks: 1,
    })

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    // The steps get this run's context, not the worker's: the writes that leave
    // the database are wrapped in a claim check (ADR-044 §4).
    const held = expect.objectContaining({ getResource: ctx.getResource })
    expect(executeFetch).toHaveBeenCalledWith('res-1', held, false, 'turn', undefined)
    // The version file, not the live object: the input has to be one nothing
    // rewrites for the interpretation to be repeatable (ADR-046).
    expect(executeInterpret).toHaveBeenCalledWith(
      'res-1',
      'pkg-1',
      { storageKey: getStorageKey('pkg-1', 'res-1', 'v1'), size: 42 },
      'CSV',
      held,
      { onEncoding: expect.any(Function), onTable: expect.any(Function) }
    )
    // Fetch + Version + Interpret + Lake + Index = 5 steps
    expect(mockTracker.startStep).toHaveBeenCalledTimes(5)
    expect(mockTracker.completeStep).toHaveBeenCalledWith(STEP.fetch)
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
    expect(mockTracker.updateInterpretResult).toHaveBeenCalledWith(
      'previews/pkg-1/res-1.parquet',
      {
        encoding: 'UTF8',
        // Ties the preview to the bytes Fetch measured (ADR-043 layer 2),
        // and to the version it read them as
        sourceHash: 'sha256:abc',
        sourceVersion: 1,
      },
      null
    )
  })

  it('interprets a version under the format it was created with, not the label now (ADR-046)', async () => {
    // The label moved to TSV after these bytes were settled as a CSV. Reading
    // the current one would parse a settled version by a rule it was never read
    // with, and overwrite its schema with the result.
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'TSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    // The version stays on the fixture's CSV; only the label moved.
    vi.mocked(executeInterpret).mockResolvedValue({
      previewKey: 'previews/pkg-1/res-1.parquet',
      encoding: 'UTF8',
    })
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(executeInterpret).toHaveBeenCalledWith(
      'res-1',
      'pkg-1',
      { storageKey: getStorageKey('pkg-1', 'res-1', 'v1'), size: 42 },
      'CSV',
      expect.anything(),
      expect.anything()
    )
    // Index reads the live object, so it keeps describing it by the resource's
    // own label — the two are answering different questions.
    expect(executeIndexContent).toHaveBeenCalledWith(
      'res-1',
      'pkg-1',
      'resources/pkg-1/res-1',
      'TSV',
      expect.anything(),
      expect.anything()
    )
  })

  it('should persist the column schema into metadata when the interpretation returns one (ADR-032)', async () => {
    const schema = {
      rowCount: 2,
      columns: [
        { name: 'id', type: 'integer' as const, nullable: false, nullCount: 0 },
        { name: 'name', type: 'string' as const, nullable: true, nullCount: 1 },
      ],
    }
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockResolvedValue({
      previewKey: 'previews/pkg-1/res-1.parquet',
      encoding: 'UTF8',
      schema,
    })
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.updateInterpretResult).toHaveBeenCalledWith(
      'previews/pkg-1/res-1.parquet',
      { encoding: 'UTF8', schema, sourceHash: 'sha256:abc', sourceVersion: 1 },
      null
    )
    // And onto the version it was read from, which is where the interpretation
    // belongs (ADR-046) — carrying the claim, since the row outlives the run.
    expect(ctx.recordVersionSchema).toHaveBeenCalledWith({
      resourceId: 'res-1',
      version: 1,
      schema,
      // A table came out, so there is nothing to say about why one did not.
      noTableReason: undefined,
      claim: expect.objectContaining({ owner: 'run-1' }),
    })
  })

  describe('embedded file metadata (ADR-081)', () => {
    const reading = { status: 'read' as const, fields: [], truncated: false }

    beforeEach(() => {
      ctx.storage.download.mockImplementation(async () => Readable.from('file'))
      vi.mocked(readFileMetadata).mockResolvedValue(reading)
      vi.mocked(executeInterpret).mockResolvedValue(null)
    })

    /** Run over a file, and say whether its metadata was read. */
    async function run(
      job: { rebuildOnly?: boolean; indexOnly?: boolean } = {},
      format = 'JPEG'
    ): Promise<boolean> {
      vi.mocked(readFileMetadata).mockClear()
      vi.mocked(executeFetch).mockResolvedValue({
        storageKey: 'resources/pkg-1/res-1',
        format,
        packageId: 'pkg-1',
        hash: 'sha256:abc',
        size: 42,
        arrived: true,
        status: 'fetched',
      })
      ctx.versionForContent.mockResolvedValue({
        version: 1,
        storageKey: 'v1',
        size: 42,
        format,
      })
      await processResource({ resourceId: 'res-1', ...job }, ctx, db, queue)
      return vi.mocked(readFileMetadata).mock.calls.length > 0
    }

    it('is read once a version, and again for a rebuild', async () => {
      expect(await run()).toBe(false)
      expect(await run({ rebuildOnly: true })).toBe(true)
      ctx.hasFileMetadata.mockResolvedValue(false)
      expect(await run({ indexOnly: true })).toBe(false)
      expect(await run()).toBe(true)
      expect(ctx.recordFileMetadata).toHaveBeenLastCalledWith({
        resourceId: 'res-1',
        version: 1,
        reading,
        claim: expect.objectContaining({ owner: 'run-1' }),
      })
    })

    it('is read for a version from before it was kept, whose derivatives are reused', async () => {
      ctx.createVersion.mockResolvedValue({ created: false })
      ctx.derivativesDescribe.mockResolvedValue(true)
      await run()
      expect(ctx.storage.download).not.toHaveBeenCalled()

      ctx.hasFileMetadata.mockResolvedValue(false)
      await run()
      expect(executeInterpret).not.toHaveBeenCalled()
      expect(ctx.recordFileMetadata).toHaveBeenCalledTimes(1)
    })

    it('is read from the one download of a document, which its interpretation makes', async () => {
      ctx.hasFileMetadata.mockResolvedValue(false)
      vi.mocked(executeInterpret).mockImplementation(async (_r, _p, _s, _f, _ctx, hooks) => {
        await hooks?.onFile?.('/tmp/data.pdf')
        return null
      })
      expect(await run({}, 'PDF')).toBe(true)
      expect(readFileMetadata).toHaveBeenCalledWith('/tmp/data.pdf', expect.anything())
      expect(ctx.storage.download).not.toHaveBeenCalled()
      // Nor is a format that carries none asked for
      expect(await run({}, 'MD')).toBe(false)
    })

    it('leaves the interpretation as it was where the file cannot be downloaded', async () => {
      ctx.hasFileMetadata.mockResolvedValue(false)
      ctx.storage.download.mockRejectedValue(new Error('storage is down'))
      expect(await run()).toBe(false)
      expect(executeInterpret).toHaveBeenCalled()
      expect(mockTracker.failStep).not.toHaveBeenCalled()
      expect(mockTracker.updateStatus).toHaveBeenLastCalledWith('complete')
    })

    it('keeps what it read out of the log when it cannot be recorded', async () => {
      const cause = Object.assign(new Error('connection lost'), { code: '08006' })
      ctx.hasFileMetadata.mockResolvedValue(false)
      ctx.recordFileMetadata.mockRejectedValue(
        new Error('Failed query: params: A Person', { cause })
      )
      await run()
      expect(JSON.stringify(logged.warn.mock.calls)).toContain('08006')
      for (const [fields] of logged.warn.mock.calls) {
        expect(inspect(fields, { depth: null })).not.toContain('A Person')
      }
      expect(mockTracker.updateStatus).toHaveBeenLastCalledWith('complete')
    })

    it('fails nothing where it goes wrong, and records nothing where it was not tried', async () => {
      ctx.hasFileMetadata.mockResolvedValue(false)
      vi.mocked(readFileMetadata).mockRejectedValueOnce(new Error('spawn failed'))
      await run()
      vi.mocked(readFileMetadata).mockResolvedValueOnce(null)
      await run()
      expect(ctx.recordFileMetadata).not.toHaveBeenCalled()
      expect(mockTracker.failStep).not.toHaveBeenCalled()
      expect(mockTracker.updateStatus).toHaveBeenLastCalledWith('complete')
    })
  })

  it('records the text a document was interpreted into, and its head (ADR-040)', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'PDF',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    const documentText = {
      key: 'previews/pkg-1/res-1.tok.text.ndjson.zst',
      bytes: 120,
    }
    vi.mocked(executeInterpret).mockResolvedValue({ previewKey: null, documentText })
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.updateInterpretResult).toHaveBeenCalledWith(
      null,
      {
        documentTextKey: documentText.key,
        documentTextBytes: 120,
        sourceHash: 'sha256:abc',
        sourceVersion: 1,
      },
      null
    )
    // Index is handed the same text to build the content index from
    expect(executeIndexContent).toHaveBeenCalledWith(
      'res-1',
      'pkg-1',
      'resources/pkg-1/res-1',
      'PDF',
      expect.objectContaining({ documentText }),
      expect.anything()
    )
  })

  it('skips the interpretation when no version holds this run’s content', async () => {
    // The create failed, or another run moved the pointer. There is nothing
    // immutable to interpret, and the previous preview still describes some
    // content — so it is left alone rather than cleared (ADR-046).
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    ctx.versionForContent.mockResolvedValue(null)
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(executeInterpret).not.toHaveBeenCalled()
    expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.interpret)
    expect(mockTracker.updateInterpretResult).not.toHaveBeenCalled()
    // Still advisory: the run completes and Index gets its own chance.
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
  })

  describe('content that is already derived', () => {
    /** The same bytes arriving again: Version has nothing to create. */
    function contentAlreadyHere() {
      vi.mocked(executeFetch).mockResolvedValue({
        storageKey: 'resources/pkg-1/res-1',
        format: 'CSV',
        packageId: 'pkg-1',
        hash: 'sha256:abc',
        size: 42,
        arrived: true,
        status: 'fetched',
      })
      ctx.createVersion.mockResolvedValue({ created: false })
      interpretProducesTable()
      vi.mocked(executeIndexContent).mockResolvedValue(null)
    }

    it('derives nothing again when the derivatives were made from these bytes', async () => {
      contentAlreadyHere()
      ctx.derivativesDescribe.mockResolvedValue(true)

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(executeInterpret).not.toHaveBeenCalled()
      expect(executeIndexContent).not.toHaveBeenCalled()
      expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.interpret)
      expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.index)
      // The row's record of that indexing is not this run's to overwrite
      expect(mockTracker.mergeMetadata).not.toHaveBeenCalledWith({ contentIndexed: false })
      expect(mockTracker.updateInterpretResult).not.toHaveBeenCalled()
      expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
    })

    it('asks about the version holding this run’s content', async () => {
      contentAlreadyHere()
      ctx.derivativesDescribe.mockResolvedValue(true)

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      // The version number, not the resource's latest: what is skipped is the
      // interpretation of these bytes (ADR-046)
      expect(ctx.derivativesDescribe).toHaveBeenCalledWith('res-1', 'sha256:abc', 1)
    })

    it('derives again when the row cannot account for these bytes', async () => {
      contentAlreadyHere()
      ctx.derivativesDescribe.mockResolvedValue(false)

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(executeInterpret).toHaveBeenCalled()
      expect(executeIndexContent).toHaveBeenCalled()
    })

    it('derives when asked to rebuild, without asking at all', async () => {
      // The repair for what the row cannot see (ADR-044 §4) — it must not be
      // answered by the row saying everything is already there
      contentAlreadyHere()
      ctx.derivativesDescribe.mockResolvedValue(true)

      await processResource({ resourceId: 'res-1', rebuildOnly: true }, ctx, db, queue)

      expect(ctx.derivativesDescribe).not.toHaveBeenCalled()
      expect(executeInterpret).toHaveBeenCalled()
      expect(executeIndexContent).toHaveBeenCalled()
    })

    describe('asked only to index again', () => {
      const stored = {
        previewKey: 'previews/res-1.parquet',
        encoding: 'Shift_JIS',
        documentText: { key: 'previews/res-1/text.ndjson.zst', bytes: 1200 },
      }

      it('indexes what the last interpretation left, without interpreting or fetching', async () => {
        contentAlreadyHere()
        ctx.storedInterpretation.mockResolvedValue(stored)
        // Indexed already, by the row's account: the run is there to do it again
        ctx.derivativesDescribe.mockResolvedValue(true)

        await processResource({ resourceId: 'res-1', indexOnly: true }, ctx, db, queue)

        expect(executeFetch).toHaveBeenCalledWith(
          'res-1',
          expect.anything(),
          true,
          'turn',
          undefined
        )
        expect(ctx.storedInterpretation).toHaveBeenCalledWith('res-1', 'sha256:abc', 1)
        expect(executeInterpret).not.toHaveBeenCalled()
        expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.interpret)
        expect(mockTracker.updateInterpretResult).not.toHaveBeenCalled()
        expect(executeIndexContent).toHaveBeenCalledWith(
          'res-1',
          'pkg-1',
          'resources/pkg-1/res-1',
          'CSV',
          stored,
          expect.anything()
        )
        expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
      })

      it('interprets as a rebuild would where the row does not describe these bytes', async () => {
        contentAlreadyHere()
        ctx.storedInterpretation.mockResolvedValue(null)
        ctx.derivativesDescribe.mockResolvedValue(true)

        await processResource({ resourceId: 'res-1', indexOnly: true }, ctx, db, queue)

        expect(ctx.derivativesDescribe).not.toHaveBeenCalled()
        expect(executeInterpret).toHaveBeenCalled()
        expect(executeIndexContent).toHaveBeenCalled()
      })

      it('writes no abstract', async () => {
        contentAlreadyHere()
        ctx.storedInterpretation.mockResolvedValue(stored)
        ctx.summary = {} as SummaryDeps

        await processResource({ resourceId: 'res-1', indexOnly: true }, ctx, db, queue)

        expect(executeSummarize).not.toHaveBeenCalled()
      })

      it('interprets the bytes of a version it just created', async () => {
        contentAlreadyHere()
        ctx.createVersion.mockResolvedValue({ created: true, version: 2 })
        ctx.storedInterpretation.mockResolvedValue(stored)

        await processResource({ resourceId: 'res-1', indexOnly: true }, ctx, db, queue)

        expect(ctx.storedInterpretation).not.toHaveBeenCalled()
        expect(executeInterpret).toHaveBeenCalled()
      })
    })

    it('derives when the version was created, without asking at all', async () => {
      contentAlreadyHere()
      ctx.createVersion.mockResolvedValue({ created: true, version: 2 })
      ctx.derivativesDescribe.mockResolvedValue(true)

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(ctx.derivativesDescribe).not.toHaveBeenCalled()
      expect(executeInterpret).toHaveBeenCalled()
      expect(executeIndexContent).toHaveBeenCalled()
    })
  })

  it('creates the version without a schema (ADR-046)', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockResolvedValue(null)
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    // The version is settled from its bytes; nothing has read the content yet.
    expect(ctx.createVersion).toHaveBeenCalledWith(
      expect.not.objectContaining({ schema: expect.anything() })
    )
    expect(ctx.createVersion.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.versionForContent.mock.invocationCallOrder[0]
    )
  })

  it('should skip interpret and index when format is unsupported', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'PDF',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockResolvedValue(null)
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.interpret)
    expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.index)
    // Clears any stale preview/schema from a previous run (e.g. CSV → PDF replace).
    expect(mockTracker.updateInterpretResult).toHaveBeenCalledWith(null, {}, null)
  })

  it('does NOT clear preview/schema when the interpretation throws (transient failure)', async () => {
    // A thrown extract is a transient failure — the previous preview/schema must
    // be preserved (unlike a null return, which means "no preview applies").
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockRejectedValue(new Error('Parse error'))
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.failStep).toHaveBeenCalled()
    expect(mockTracker.updateInterpretResult).not.toHaveBeenCalled()
  })

  it('records nothing and fails the job when the worker stops under the run', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockRejectedValue(new WorkerStoppingError())

    // Failed, so the queue hands it to another task; nothing says the content
    // could not be read
    await expect(processResource({ resourceId: 'res-1' }, ctx, db, queue)).rejects.toThrow(
      WorkerStoppingError
    )
    expect(mockTracker.failStep).not.toHaveBeenCalled()
    expect(mockTracker.updateStatus).not.toHaveBeenCalledWith('error', expect.anything())
    expect(executeIndexContent).not.toHaveBeenCalled()
  })

  it('records the run and fails the job when the container was short', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockRejectedValue(new HeavyShortOfMemoryError())

    // Recorded, since the run is over; failed, so the queue runs it again later
    await expect(processResource({ resourceId: 'res-1' }, ctx, db, queue)).rejects.toThrow(
      HeavyShortOfMemoryError
    )
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('error', expect.any(String))
    expect(mockTracker.failOpenStep).toHaveBeenCalled()
    expect(executeIndexContent).not.toHaveBeenCalled()
  })

  it('records a document whose extraction ran out of time on the step, and completes the job', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'PDF',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockRejectedValue(new HeavyTimedOutError())
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    // Not thrown, so the queue does not run it again to stall the worker once more
    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.failStep).toHaveBeenCalledWith(
      expect.any(String),
      new HeavyTimedOutError().message
    )
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
  })

  describe('the content index mark', () => {
    const MARK = '2026-10-21 10:00:00.123456+00'
    const indexed = {
      contentIndexed: true,
      contentType: 'text' as const,
      contentOriginalSize: 10,
      contentIndexedSize: 10,
      contentTruncated: false,
      contentChunks: 1,
    }
    const meta = (statusCode: number) =>
      ({
        body: {},
        statusCode,
        headers: {},
        warnings: null,
        meta: {},
      }) as unknown as ConstructorParameters<typeof osErrors.ResponseError>[0]

    beforeEach(() => {
      vi.mocked(executeFetch).mockResolvedValue({
        storageKey: 'resources/pkg-1/res-1',
        format: 'TXT',
        packageId: 'pkg-1',
        hash: 'sha256:abc',
        size: 42,
        arrived: true,
        status: 'fetched',
      })
      vi.mocked(executeInterpret).mockResolvedValue(null)
      mockTracker.contentIndexMark.mockResolvedValue(MARK)
    })

    /** What every writing path does first: remove the content that was there */
    const replacing =
      (result: Awaited<ReturnType<typeof executeIndexContent>>) =>
      async (...args: Parameters<typeof executeIndexContent>) => {
        await args[5].deleteContent(args[0])
        return result
      }
    const interpreted = { previewKey: 'previews/pkg-1/res-1.parquet' }

    it('lowers the mark it read once the content is indexed', async () => {
      vi.mocked(executeIndexContent).mockImplementation(replacing(indexed))

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      // Read before anything is written, so a mark raised meanwhile is newer
      expect(mockTracker.contentIndexMark.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(executeIndexContent).mock.invocationCallOrder[0]
      )
      expect(mockTracker.lowerContentIndexMark).toHaveBeenCalledWith(MARK)
      expect(mockTracker.raiseContentIndexMark).not.toHaveBeenCalled()
    })

    it('lowers it when the content was removed, there being nothing to index', async () => {
      vi.mocked(executeIndexContent).mockImplementation(replacing(null))

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(mockTracker.lowerContentIndexMark).toHaveBeenCalledWith(MARK)
      expect(mockTracker.raiseContentIndexMark).not.toHaveBeenCalled()
    })

    it('removes the content a step kept before lowering the mark', async () => {
      // A dataset no longer active keeps what was indexed — perhaps a reverted
      // version's, whose removal failed
      vi.mocked(executeInterpret).mockResolvedValue(interpreted)
      vi.mocked(executeIndexContent).mockResolvedValue(null)

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(ctx.deleteContent).toHaveBeenCalledWith('res-1')
      expect(mockTracker.lowerContentIndexMark).toHaveBeenCalledWith(MARK)
    })

    it('leaves the mark and the content after a failed interpretation', async () => {
      vi.mocked(executeIndexContent).mockResolvedValue(null)

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(ctx.deleteContent).not.toHaveBeenCalled()
      expect(mockTracker.lowerContentIndexMark).not.toHaveBeenCalled()
      expect(mockTracker.raiseContentIndexMark).not.toHaveBeenCalled()
    })

    it('raises it again when removing the kept content meets the backend down', async () => {
      vi.mocked(executeInterpret).mockResolvedValue(interpreted)
      vi.mocked(executeIndexContent).mockResolvedValue(null)
      vi.mocked(ctx.deleteContent).mockRejectedValue(new osErrors.ResponseError(meta(503)))

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(mockTracker.raiseContentIndexMark).toHaveBeenCalledTimes(1)
      expect(mockTracker.lowerContentIndexMark).not.toHaveBeenCalled()
      expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
    })

    it.each([
      ['a timeout', () => new osErrors.TimeoutError('timed out', meta(0))],
      ['a lost connection', () => new osErrors.ConnectionError('refused', meta(0))],
      ['a 503', () => new osErrors.ResponseError(meta(503))],
      ['a 429', () => new osErrors.ResponseError(meta(429))],
      ['a refused credential', () => new osErrors.ResponseError(meta(403))],
    ])('raises it when the search backend was unavailable (%s)', async (_name, error) => {
      vi.mocked(executeIndexContent).mockRejectedValue(error())

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(mockTracker.failStep).toHaveBeenCalledWith(STEP.index, expect.any(String))
      expect(mockTracker.mergeMetadata).toHaveBeenCalledWith({ contentIndexed: false })
      expect(mockTracker.raiseContentIndexMark).toHaveBeenCalledTimes(1)
      expect(mockTracker.lowerContentIndexMark).not.toHaveBeenCalled()
      // The job is not what retries it: the mark is
      expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
    })

    it.each([
      ['a refused document', () => new osErrors.ResponseError(meta(400))],
      ['the file failing to read', () => new Error('Unexpected end of zstd frame')],
    ])('does not raise it for a failure that is the file’s (%s)', async (_name, error) => {
      vi.mocked(executeInterpret).mockResolvedValue(interpreted)
      vi.mocked(executeIndexContent).mockRejectedValue(error())

      await processResource({ resourceId: 'res-1' }, ctx, db, queue)

      expect(mockTracker.failStep).toHaveBeenCalledWith(STEP.index, expect.any(String))
      expect(mockTracker.raiseContentIndexMark).not.toHaveBeenCalled()
      // Retrying it would fail the same way, so a mark that sent this run is
      // settled — with whatever the step left removed
      expect(ctx.deleteContent).toHaveBeenCalledWith('res-1')
      expect(mockTracker.lowerContentIndexMark).toHaveBeenCalledWith(MARK)
    })

    it('leaves it alone when the run is abandoned', async () => {
      vi.mocked(executeIndexContent).mockRejectedValue(new WorkerStoppingError())

      await expect(processResource({ resourceId: 'res-1' }, ctx, db, queue)).rejects.toThrow(
        WorkerStoppingError
      )

      expect(mockTracker.raiseContentIndexMark).not.toHaveBeenCalled()
      expect(mockTracker.lowerContentIndexMark).not.toHaveBeenCalled()
    })
  })

  it('should complete even if the interpretation fails', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockRejectedValue(new Error('Parse error'))
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.failStep).toHaveBeenCalled()
    expect(mockTracker.startStep).toHaveBeenCalledTimes(5)
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
  })

  it('should set error status if fetch fails', async () => {
    vi.mocked(executeFetch).mockRejectedValue(new Error('Download failed'))

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.updateStatus).toHaveBeenCalledWith('error', 'Download failed')
  })

  it('should close the step it failed in, not just the run', async () => {
    // Otherwise the row reads `error` while its step reads `running`, and the
    // UI — which shows the step — calls a failed resource in progress forever.
    vi.mocked(executeFetch).mockRejectedValue(new Error('Download failed'))

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.failOpenStep).toHaveBeenCalledWith('Download failed')
    // The run's record goes first: of the two states a half-done catch can
    // leave, `error` over a step still reading `running` at least says the run
    // is over.
    expect(mockTracker.updateStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockTracker.failOpenStep.mock.invocationCallOrder[0]
    )
  })

  it('should say something when what was thrown is not an Error', async () => {
    // `(err as Error).message` is undefined for these, which would record a
    // failed step with no reason on the row the resource page reads.
    vi.mocked(executeFetch).mockRejectedValue('just a string')

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.updateStatus).toHaveBeenCalledWith('error', 'just a string')
    expect(mockTracker.failOpenStep).toHaveBeenCalledWith('just a string')
  })

  it('should requeue and set queued status when fetch is deferred', async () => {
    vi.mocked(executeFetch).mockResolvedValue({ status: 'deferred', inSeconds: 6 })

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    // Fetch step should be skipped
    expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.fetch)
    // Pipeline set back to queued
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('queued')
    // Requeued with delay
    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', fetchTurn: true },
      { delaySeconds: 6, unlessWaiting: true, attempts: 0 }
    )
    // Interpret should NOT run
    expect(executeInterpret).not.toHaveBeenCalled()
    expect(mockTracker.startStep).toHaveBeenCalledTimes(1) // Only fetch step
  })

  it('carries the earlier takes into the run it defers to', async () => {
    // A requeue ends the job; with a clean count, a run that kills its worker
    // and then meets a busy host would never be dead
    vi.mocked(executeFetch).mockResolvedValue({ status: 'deferred', inSeconds: 6 })

    await processResource({ resourceId: 'res-1' }, ctx, db, queue, undefined, 2)

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', fetchTurn: true },
      expect.objectContaining({ attempts: 1 })
    )
  })

  it('comes back at the turn it was given, holding it', async () => {
    // Not due before its turn: neither spun on nor counted as work waiting
    vi.mocked(executeFetch).mockResolvedValue({ status: 'deferred', inSeconds: 600 })

    await processResource({ resourceId: 'res-1', reprocessAll: true }, ctx, db, queue)

    expect(executeFetch).toHaveBeenCalledWith('res-1', expect.anything(), false, 'turn', undefined)
    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', reprocessAll: true, fetchTurn: true },
      { delaySeconds: 600, unlessWaiting: true, attempts: 0 }
    )
  })

  it('comes back once to the next free slot when someone waits for it', async () => {
    vi.mocked(executeFetch).mockResolvedValue({ status: 'deferred', inSeconds: 3 })

    await processResource({ resourceId: 'res-1' }, ctx, db, queue, 'high', 2)

    expect(executeFetch).toHaveBeenCalledWith(
      'res-1',
      expect.anything(),
      false,
      'next-slot',
      undefined
    )
    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', fetchTurn: true },
      { delaySeconds: 3, unlessWaiting: true, priority: 'high', attempts: 1 }
    )
  })

  it.each([
    ['holds a turn', { resourceId: 'res-1', fetchTurn: true }, 'normal', 'held-turn'],
    ['is one someone waits for', { resourceId: 'res-1' }, 'high', 'next-slot'],
    // Back from the free slot it was let ahead to: beaten again, it joins the line
    [
      'is one someone waits for, with a turn',
      { resourceId: 'res-1', fetchTurn: true },
      'high',
      'held-turn',
    ],
  ] as const)('waits for the host as a run that %s', async (_l, job, priority, wait) => {
    vi.mocked(executeFetch).mockResolvedValue({ status: 'deferred', inSeconds: 2 })

    await processResource(job, ctx, db, queue, priority)

    expect(executeFetch).toHaveBeenCalledWith('res-1', expect.anything(), false, wait, undefined)
    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { ...job, fetchTurn: true },
      {
        delaySeconds: 2,
        unlessWaiting: true,
        priority,
        attempts: 0,
      }
    )
  })

  it('carries how often a redirect target was busy, through a wait at its own host too', async () => {
    // Dropped at either, a run its two hosts keep refusing in turn never ends
    vi.mocked(executeFetch)
      .mockResolvedValueOnce({ status: 'deferred', inSeconds: 42, redirectWaits: 3 })
      .mockResolvedValueOnce({ status: 'deferred', inSeconds: 7 })
    const job = { resourceId: 'res-1', fetchTurn: true, redirectWaits: 2 }

    await processResource(job, ctx, db, queue)
    expect(executeFetch).toHaveBeenCalledWith('res-1', expect.anything(), false, 'held-turn', 2)
    const next = { ...job, redirectWaits: 3 }
    expect(queue.enqueue).toHaveBeenLastCalledWith(
      'resource-pipeline',
      next,
      expect.objectContaining({ delaySeconds: 42 })
    )

    await processResource(next, ctx, db, queue)
    expect(queue.enqueue).toHaveBeenLastCalledWith(
      'resource-pipeline',
      next,
      expect.objectContaining({ delaySeconds: 7 })
    )
  })

  it('carries a reprocess-all run’s mark into the run it defers to', async () => {
    // Dropped, the last marked run looks like no reprocess at all, and another
    // could start and empty the content index under this one
    vi.mocked(executeFetch).mockResolvedValue({ status: 'deferred', inSeconds: 6 })

    await processResource({ resourceId: 'res-1', reprocessAll: true }, ctx, db, queue)

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', reprocessAll: true, fetchTurn: true },
      { delaySeconds: 6, unlessWaiting: true, attempts: 0 }
    )
  })

  it('does nothing when the resource is gone', async () => {
    claim.answer = 'absent'

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(executeFetch).not.toHaveBeenCalled()
    expect(mockTracker.startStep).not.toHaveBeenCalled()
    // Nothing is coming, so requeueing would spin forever.
    expect(queue.enqueue).not.toHaveBeenCalled()
  })

  it('comes back later when another run holds the resource', async () => {
    // The queue delivers at least once, and a replacement can arrive mid-run. The
    // holder read what it read, so dropping this job would leave the newer
    // content with no run of its own (ADR-044).
    claim.answer = 'held'

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(executeFetch).not.toHaveBeenCalled()
    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1' },
      expect.objectContaining({ delaySeconds: expect.any(Number) })
    )
  })

  it('keeps the turn a high-priority run holds when the resource was held', async () => {
    // Dropped, a run that had already queued would get the free slot again
    claim.answer = 'held'

    await processResource({ resourceId: 'res-1', fetchTurn: true }, ctx, db, queue, 'high')

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', fetchTurn: true },
      expect.objectContaining({ priority: 'high' })
    )
  })

  it('comes back as often as a live run holds the resource, never nearer dead', async () => {
    // A take that found the resource held is not an attempt: first taken, it
    // comes back with a clean count, and so on for as long as the holder runs
    claim.answer = 'held'

    await processResource({ resourceId: 'res-1' }, ctx, db, queue, undefined, 1)

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1' },
      expect.objectContaining({ attempts: 0 })
    )
  })

  it('carries the earlier takes into its requeue, so a run that kills its worker ends dead', async () => {
    // Taken again after its worker died, the job finds that run's claim not yet
    // stale. Requeued with a clean count, it would run, kill the worker and
    // come back for ever
    claim.answer = 'held'

    await processResource({ resourceId: 'res-1' }, ctx, db, queue, undefined, 2)

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1' },
      expect.objectContaining({ attempts: 1 })
    )
  })

  it('folds its requeue into a waiting run, at the priority it was taken at', async () => {
    // Every request made during a long run is taken, finds it held, and comes
    // back; each coming back as its own run would repeat the same work once per
    // request after the holder lets go. The queue folds them into one.
    claim.answer = 'held'

    await processResource({ resourceId: 'res-1' }, ctx, db, queue, 'high')

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1' },
      expect.objectContaining({ unlessWaiting: true, priority: 'high' })
    )
  })

  it('carries its options into the retry it comes back with', async () => {
    // Dropped here, a rebuild's retry becomes an ordinary run — and for a
    // resource reverted because its URL served the wrong thing, that run
    // publishes it again (ADR-044 §4). A reprocess-all run's mark is what holds
    // back another reprocess. Both have to survive contention, not just one
    // delivery.
    claim.answer = 'held'

    await processResource(
      { resourceId: 'res-1', rebuildOnly: true, reprocessAll: true },
      ctx,
      db,
      queue
    )

    expect(queue.enqueue).toHaveBeenCalledWith(
      'resource-pipeline',
      { resourceId: 'res-1', rebuildOnly: true, reprocessAll: true },
      expect.objectContaining({ delaySeconds: expect.any(Number) })
    )
  })

  it('rebuilds from the object the resource holds rather than fetching', async () => {
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })

    await processResource({ resourceId: 'res-1', rebuildOnly: true }, ctx, db, queue)

    expect(executeFetch).toHaveBeenCalledWith('res-1', expect.anything(), true, 'turn', undefined)
  })

  it('leaves without recording anything once it has been killed', async () => {
    // The kill is the claim being released, so the run finds out at its next
    // step boundary. It must not write `error` over the `cancelled` the killer
    // recorded, nor mark itself complete (ADR-044 §4).
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1.tok',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    const { RunCancelledError } = await import('../../pipeline/run/step-tracker')
    mockTracker.startStep
      .mockImplementationOnce(() => Promise.resolve('step-0'))
      .mockImplementationOnce(() => Promise.reject(new RunCancelledError('res-1')))

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.updateStatus).not.toHaveBeenCalled()
    // The step record too — a killed run records nothing at all, and asserting
    // only on the row let the early return be moved below the step write.
    expect(mockTracker.failOpenStep).not.toHaveBeenCalled()
    expect(executeInterpret).not.toHaveBeenCalled()
  })

  it('records the run against the row it was given', async () => {
    // The claim names the pipeline row, so nothing has to look it up again —
    // and the reset that opens the run is safe only under it.
    vi.mocked(executeFetch).mockResolvedValue({ status: 'superseded' })

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(mockTracker.beginRun).toHaveBeenCalled()
  })

  it('loads the table interpretation produced, while it is still on disk', async () => {
    // Layer 2 reads the local Parquet rather than the preview in storage
    // (ADR-046), which is why the step runs from inside the interpretation.
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    interpretProducesTable()
    vi.mocked(executeLake).mockResolvedValue({ status: 'ingested' })
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(executeLake).toHaveBeenCalledWith(
      {
        resourceId: 'res-1',
        sourcePath: TABLE_PATH,
        contentHash: 'sha256:abc',
      },
      expect.anything()
    )
    expect(mockTracker.completeStep).toHaveBeenCalledWith(STEP.lake)
  })

  it('records the Lake step as skipped when there was no table', async () => {
    // A non-tabular resource never reaches the hook, so nothing ran — and the
    // history says so rather than leaving the step off entirely.
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1',
      format: 'PDF',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 42,
      arrived: true,
      status: 'fetched',
    })
    vi.mocked(executeInterpret).mockResolvedValue(null)
    vi.mocked(executeIndexContent).mockResolvedValue(null)

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    expect(executeLake).not.toHaveBeenCalled()
    expect(mockTracker.skipStep).toHaveBeenCalledWith(STEP.lake)
  })

  it('queues a retry when the Lake step could not ingest', async () => {
    // The next run ingests its own newer version and this one's Parquet is then
    // swept, so the pair would become permanently undiffable (ADR-043).
    vi.mocked(executeFetch).mockResolvedValue({
      storageKey: 'resources/pkg-1/res-1.tok',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: 'sha256:abc',
      size: 10,
      arrived: true,
      status: 'fetched',
    })
    interpretProducesTable()
    vi.mocked(executeLake).mockResolvedValue({
      status: 'failed',
      version: 3,
      error: new Error('catalog unreachable'),
    })

    await processResource({ resourceId: 'res-1' }, ctx, db, queue)

    // Ids only: the Lake step put the Parquet on the version row, and the
    // handler reads it from there, so the message cannot disagree with it.
    expect(queue.enqueue).toHaveBeenCalledWith('lake-ingest-version', {
      resourceId: 'res-1',
      version: 3,
    })
    // Still advisory: the pipeline itself completes.
    expect(mockTracker.updateStatus).toHaveBeenCalledWith('complete')
  })
})
