/**
 * One resource's sections written again for a rebuild of the search tables
 * (ADR-061 stage 1; spec §6.3): from what the last interpretation left, the
 * content index untouched, counted off the rebuild whatever came of it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { Database } from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import { createLogger, REBUILD_SEARCH_UNITS_JOB_TYPE } from '@kukan/shared'
import { createPipelineContextMock } from '../test-helpers/pipeline-context'
import { HeavyShortOfMemoryError } from '../../heavy/process'

const claims = vi.hoisted(() => ({ held: false }))
vi.mock('@kukan/api/services/pipeline/pipeline-claim', () => ({
  withResourceClaims: vi.fn(async (_db: unknown, ids: string[], fn: (c: unknown[]) => unknown) =>
    claims.held
      ? { status: 'held', held: ids }
      : { status: 'ran', result: await fn([{ resourceId: ids[0], owner: 'o', kind: 'job' }]) }
  ),
}))
vi.mock('@kukan/api/services/search/pg-content-units', () => ({
  removeContentUnits: vi.fn(),
}))
vi.mock('@kukan/api/services/search/pg-search-rebuild', () => ({
  recordRebuiltResource: vi.fn(),
}))
vi.mock('../../search/write-units', () => ({ analyseAndWriteUnits: vi.fn() }))
vi.mock('../../pipeline/run/held-context', () => ({ claimKeeper: () => async () => {} }))

const { removeContentUnits } = await import('@kukan/api/services/search/pg-content-units')
const { recordRebuiltResource } = await import('@kukan/api/services/search/pg-search-rebuild')
const { analyseAndWriteUnits } = await import('../../search/write-units')
const { rebuildSearchUnits } = await import('../../search/rebuild-units')

const db = {} as Database
const queue = { enqueue: vi.fn() } as unknown as JobQueue & { enqueue: ReturnType<typeof vi.fn> }
const log = createLogger({ name: 'test', level: 'silent' })
const job = { rebuildId: 'rb-1', resourceId: 'res-1' }

function contextOf(format: string) {
  const ctx = createPipelineContextMock()
  ctx.getResource.mockResolvedValue({
    id: 'res-1',
    packageId: 'pkg-1',
    name: 'data',
    description: null,
    url: 'data',
    urlType: 'upload',
    format,
    hash: 'sha256:abc',
    size: 10,
    storageKey: 'resources/pkg-1/res-1',
  })
  ctx.getPackageState.mockResolvedValue('active')
  ctx.storage.download.mockImplementation(async () => Readable.from(Buffer.from('宿泊施設\n観光')))
  return ctx
}

const recorded = () => vi.mocked(recordRebuiltResource).mock.calls.map((c) => c[4])

beforeEach(() => {
  vi.clearAllMocks()
  claims.held = false
})

describe('rebuildSearchUnits', () => {
  it('writes the sections from the interpretation kept, the content index untouched', async () => {
    const ctx = contextOf('TXT')
    ctx.storedInterpretation.mockResolvedValue({ previewKey: null, encoding: 'UTF8' })

    await rebuildSearchUnits(job, { ctx, db, queue, log })

    expect(ctx.storedInterpretation).toHaveBeenCalledWith('res-1', 'sha256:abc', 1)
    expect(vi.mocked(analyseAndWriteUnits).mock.calls[0][1]).toMatchObject({
      resourceId: 'res-1',
      packageId: 'pkg-1',
      version: 1,
      source: 'text',
      regather: false,
    })
    expect(ctx.indexContent).not.toHaveBeenCalled()
    expect(ctx.deleteContent).not.toHaveBeenCalled()
    expect(removeContentUnits).not.toHaveBeenCalled()
    expect(recorded()).toEqual([null])
  })

  it('removes the sections of a resource that has none to write', async () => {
    const ctx = contextOf('PNG')

    await rebuildSearchUnits(job, { ctx, db, queue, log })

    expect(removeContentUnits).toHaveBeenCalledWith(db, 'res-1', { regather: false })
    expect(recorded()).toEqual([null])
  })

  it('records a resource whose interpretation is not kept as failed', async () => {
    const ctx = contextOf('PDF')

    await rebuildSearchUnits(job, { ctx, db, queue, log })

    expect(removeContentUnits).toHaveBeenCalled()
    expect(recorded()).toEqual([expect.stringContaining('reprocess')])
  })

  it('records a write that failed, with why', async () => {
    const ctx = contextOf('TXT')
    ctx.storedInterpretation.mockResolvedValue({ previewKey: null, encoding: 'UTF8' })
    vi.mocked(analyseAndWriteUnits).mockRejectedValueOnce(new Error('the analyser broke'))

    await rebuildSearchUnits(job, { ctx, db, queue, log })

    expect(recorded()).toEqual(['the analyser broke'])
  })

  it('comes back after a run that holds the resource, and counts nothing yet', async () => {
    claims.held = true

    await rebuildSearchUnits(job, { ctx: contextOf('TXT'), db, queue, log })

    expect(queue.enqueue).toHaveBeenCalledWith(
      REBUILD_SEARCH_UNITS_JOB_TYPE,
      job,
      expect.objectContaining({ unlessWaiting: true, priority: 'low' })
    )
    expect(recordRebuiltResource).not.toHaveBeenCalled()
  })

  it('leaves a short container to the queue’s retry, until its last take', async () => {
    const ctx = contextOf('TXT')
    ctx.storedInterpretation.mockResolvedValue({ previewKey: null, encoding: 'UTF8' })
    vi.mocked(analyseAndWriteUnits).mockRejectedValue(new HeavyShortOfMemoryError())

    await expect(rebuildSearchUnits(job, { ctx, db, queue, log, attempts: 1 })).rejects.toThrow(
      HeavyShortOfMemoryError
    )
    expect(recordRebuiltResource).not.toHaveBeenCalled()

    await rebuildSearchUnits(job, { ctx, db, queue, log, attempts: 3 })
    expect(recorded()).toHaveLength(1)
  })
})
