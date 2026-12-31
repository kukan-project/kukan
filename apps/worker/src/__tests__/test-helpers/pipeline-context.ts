/**
 * A complete `PipelineContext` of mocks, for the step tests.
 *
 * One of these rather than one per file: the context is what every step is
 * handed, so a method added to it — or narrowed, as `storage` was to `download`
 * alone (ADR-045) — otherwise has to be chased through four literals, and the
 * ones that cast their way past the type never say anything at all.
 *
 * Complete, so a step reaching for something the test did not stub gets an
 * `undefined is not a function` naming the method rather than a mock that
 * quietly answers.
 */
import { vi, type Mocked } from 'vitest'
import { getStorageKey } from '@kukan/shared'
import type { Readable } from 'node:stream'
import type { PipelineContext } from '../../pipeline/run/types'
import { streamToBuffer } from '../../pipeline/node-utils'

export function createPipelineContextMock(): PipelineContextMock {
  // `satisfies` is the point: a context member added or removed shows up here
  // rather than in whichever test happens to touch it.
  const ctx = {
    storage: { download: vi.fn(), head: vi.fn().mockResolvedValue({ size: 1024 }) },
    requestFileScan: vi.fn(),
    getResource: vi.fn(),
    getPackageState: vi.fn(),
    publishContent: vi.fn().mockResolvedValue(true),
    recordFramable: vi.fn(),
    putObject: vi.fn(),
    acquireFetchSlot: vi.fn().mockResolvedValue(0),
    reserveFetchTurn: vi.fn().mockResolvedValue(0),
    createVersion: vi.fn().mockResolvedValue({ created: false }),
    versionForContent: vi.fn().mockResolvedValue({
      version: 1,
      storageKey: getStorageKey('pkg-1', 'res-1', 'v1'),
      size: 1024,
      format: 'CSV',
    }),
    // Nothing derived yet, so a run does its steps unless a test says otherwise
    derivativesDescribe: vi.fn().mockResolvedValue(false),
    storedInterpretation: vi.fn().mockResolvedValue(null),
    recordVersionSchema: vi.fn(),
    // Read already, so that no test starts ExifTool without asking for it
    hasFileMetadata: vi.fn().mockResolvedValue(true),
    recordFileMetadata: vi.fn(),
    pendingLakeVersion: vi.fn().mockResolvedValue(null),
    ingestLakeVersion: vi.fn().mockResolvedValue(null),
    indexContent: vi.fn(),
    deleteContent: vi.fn(),
    // No abstracts unless a test wires them: the step is then never started,
    // which is also what a deployment with generation off looks like.
    summary: null,
  } satisfies PipelineContext
  return ctx as PipelineContextMock
}

/** What `putObject` was handed, filled in once the step has run. */
export interface UploadCapture {
  /** The preview's bytes */
  body: Buffer | undefined
  /** Every upload's bytes, by key: the preview and whatever went beside it */
  uploads: Map<string, Buffer>
}

/**
 * Collect the bytes of whatever the step uploads.
 *
 * A preview is uploaded as a stream off local disk (ADR-046) and the file is
 * removed as soon as the step returns, so the bytes have to be taken as they go
 * past to be asserted on at all.
 */
export function captureUpload(ctx: PipelineContextMock): UploadCapture {
  const capture: UploadCapture = { body: undefined, uploads: new Map() }
  ctx.putObject.mockImplementation(async (key: string, body: Buffer | Readable) => {
    const bytes = Buffer.isBuffer(body) ? body : await streamToBuffer(body)
    capture.uploads.set(key, bytes)
    // The preview, of whatever the step uploads beside it (ADR-063)
    if (key.endsWith('.parquet')) capture.body = bytes
  })
  return capture
}

/** The context with `vi.fn()`'s methods still on every member. */
export type PipelineContextMock = Mocked<Omit<PipelineContext, 'storage'>> & {
  // Spelled out because `Mocked` does not reach into a nested object, and the
  // tests drive the download from here.
  storage: Mocked<PipelineContext['storage']>
}
