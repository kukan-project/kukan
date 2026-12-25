import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { job, resourcePipeline } from '@kukan/db'
import {
  PipelineService,
  UNOWNED_DRAFT_RUNS_AT_NORMAL,
  reprocessAllPending,
} from '../../../services/pipeline/pipeline-service'
import { PostgresJobQueue, type JobQueue } from '@kukan/queue'
import { getTestDb, cleanDatabase, closeTestDb, ensureTestUser } from '../../test-helpers/test-db'
import { mockTransaction } from '../../test-helpers/test-app'

function createMockQueue(): JobQueue {
  return {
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
}

const db = getTestDb()

let testOrgId: string
let testPkgId: string
let testResId: string

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()

  // Create org → package → resource for pipeline tests
  const orgResult = await db.execute(sql`
    INSERT INTO organization (name, state) VALUES ('test-org-pipeline', 'active') RETURNING id
  `)
  testOrgId = (orgResult.rows[0] as { id: string }).id

  const pkgResult = await db.execute(sql`
    INSERT INTO package (name, owner_org, creator_user_id, state)
    VALUES ('test-pkg', ${testOrgId}, '00000000-0000-0000-0000-000000000001', 'active')
    RETURNING id
  `)
  testPkgId = (pkgResult.rows[0] as { id: string }).id

  const resResult = await db.execute(sql`
    INSERT INTO resource (package_id, name, format, state)
    VALUES (${testPkgId}, 'test-resource', 'CSV', 'active')
    RETURNING id
  `)
  testResId = (resResult.rows[0] as { id: string }).id
})

afterAll(async () => {
  await closeTestDb()
})

describe('PipelineService', () => {
  describe('enqueue', () => {
    it('should create pipeline record and enqueue job', async () => {
      const queue = createMockQueue()
      const service = new PipelineService(db, queue)

      const jobId = await service.enqueue(testResId)

      expect(jobId).toBeDefined()

      const status = await service.getStatus(testResId)
      expect(status).not.toBeNull()
      expect(status!.status).toBe('queued')
    })

    it('should preserve previewKey and metadata on re-enqueue', async () => {
      const queue = createMockQueue()
      const service = new PipelineService(db, queue)

      await service.enqueue(testResId)

      // Simulate completed pipeline with preview data (as Worker would do)
      await db.execute(sql`
        UPDATE resource_pipeline
        SET status = 'complete',
            preview_key = 'previews/pkg-1/res-1.parquet',
            metadata = '{"encoding":"UTF-8"}'::jsonb
        WHERE resource_id = ${testResId}
      `)

      // Re-enqueue should reset status but keep preview data
      await service.enqueue(testResId)

      const status = await service.getStatus(testResId)
      expect(status!.status).toBe('queued')
      expect(status!.previewKey).toBe('previews/pkg-1/res-1.parquet')
      expect(status!.metadata).toEqual({ encoding: 'UTF-8' })
    })

    it('should throw when queue is not provided', async () => {
      const service = new PipelineService(db)

      await expect(service.enqueue(testResId)).rejects.toThrow('Job queue is required')
    })

    it('writes the job in the same transaction as the row, and wakes the worker after', async () => {
      const queue = new PostgresJobQueue({ db })
      const wake = vi.spyOn(queue, 'wake').mockImplementation(() => {})
      const service = new PipelineService(db, queue)

      const jobId = await service.enqueue(testResId, { rebuildOnly: true })

      const [row] = await db.select().from(job).where(eq(job.id, jobId))
      expect(row).toMatchObject({
        type: 'resource-pipeline',
        payload: { resourceId: testResId, rebuildOnly: true },
      })
      expect(wake).toHaveBeenCalledOnce()
    })

    describe('for a draft of no organization', () => {
      const CREATOR = '00000000-0000-0000-0000-000000000001'
      const OTHER = '00000000-0000-0000-0000-000000000002'

      async function draftResources(n: number, { org = null as string | null, by = CREATOR } = {}) {
        const pkg = await db.execute<{ id: string }>(sql`
          INSERT INTO package (name, owner_org, creator_user_id, state)
          VALUES (${`draft-${randomUUID()}`}, ${org}, ${by}, 'draft') RETURNING id`)
        const rows = await db.execute<{ id: string }>(sql`
          INSERT INTO resource (package_id, name, state)
          SELECT ${pkg.rows[0].id}, 'r' || i, 'active' FROM generate_series(1, ${n}::int) i
          RETURNING id`)
        return rows.rows.map((r) => r.id)
      }
      const priorityOf = async (id: string) =>
        (await db.select().from(job).where(eq(job.id, id)))[0].priority
      const counts = async () => {
        const rows = await db.select({ priority: job.priority }).from(job)
        const of = (p: string) => rows.filter((r) => r.priority === p).length
        return { high: of('high'), normal: of('normal'), low: of('low') }
      }
      function service() {
        const queue = new PostgresJobQueue({ db })
        vi.spyOn(queue, 'wake').mockImplementation(() => {})
        return new PipelineService(db, queue)
      }

      it('queues a run asked for at high at normal, and past the number at low', async () => {
        await db.execute(sql`
          INSERT INTO "user" (id, email, name, role, state)
          VALUES (${OTHER}, 'other@example.com', 'other', 'user', 'active')`)
        const [one, ...rest] = await draftResources(UNOWNED_DRAFT_RUNS_AT_NORMAL + 5)
        const s = service()
        expect(await priorityOf(await s.enqueue(one, { priority: 'high' }))).toBe('normal')

        await s.enqueueMany(
          rest.map((id) => ({ id })),
          { priority: 'normal' }
        )
        expect(await counts()).toEqual({ high: 0, normal: UNOWNED_DRAFT_RUNS_AT_NORMAL, low: 5 })

        // Another draft of theirs is counted with it; someone else's is not
        const [another] = await draftResources(1)
        expect(await priorityOf(await s.enqueue(another, { priority: 'high' }))).toBe('low')
        const [theirs] = await draftResources(1, { by: OTHER })
        expect(await priorityOf(await s.enqueue(theirs, { priority: 'high' }))).toBe('normal')
      })

      it('counts every run of a resource saved again and again', async () => {
        const [id] = await draftResources(1)
        const s = service()
        for (let i = 0; i <= UNOWNED_DRAFT_RUNS_AT_NORMAL; i++) {
          await s.enqueueMany([{ id }], { priority: 'high' })
        }
        expect(await counts()).toEqual({ high: 0, normal: UNOWNED_DRAFT_RUNS_AT_NORMAL, low: 1 })
      })

      it('reads an id written in capitals as the same resource', async () => {
        const [id] = await draftResources(1)
        const queued = await service().enqueue(id.toUpperCase(), { priority: 'high' })
        const [row] = await db.select().from(job).where(eq(job.id, queued))
        expect(row).toMatchObject({ priority: 'normal', payload: { resourceId: id } })
      })

      it('leaves an organization’s draft and a published dataset at the priority asked', async () => {
        const [owned] = await draftResources(1, { org: testOrgId })
        const s = service()
        expect(await priorityOf(await s.enqueue(owned, { priority: 'high' }))).toBe('high')
        expect(await priorityOf(await s.enqueue(testResId, { priority: 'high' }))).toBe('high')
      })
    })

    describe('unlessWaiting', () => {
      const pipelineJobs = () => db.select().from(job).where(eq(job.type, 'resource-pipeline'))

      function realQueue() {
        const queue = new PostgresJobQueue({ db })
        vi.spyOn(queue, 'wake').mockImplementation(() => {})
        return queue
      }

      it('returns the run already waiting, raised to this priority, instead of a second', async () => {
        // A request repeated before a worker gets to the first adds nothing:
        // the waiting run reads the resource when it starts
        const service = new PipelineService(db, realQueue())
        const first = await service.enqueue(testResId, { priority: 'low', unlessWaiting: true })

        expect(await service.enqueue(testResId, { priority: 'high', unlessWaiting: true })).toBe(
          first
        )
        const rows = await pipelineJobs()
        expect(rows).toHaveLength(1)
        expect(rows[0].priority).toBe('high')
      })

      it('queues another behind a run a worker has taken', async () => {
        // The taken run may already have read the content this request is about
        const service = new PipelineService(db, realQueue())
        const taken = await service.enqueue(testResId, { unlessWaiting: true })
        await db
          .update(job)
          .set({ lockedUntil: sql`now() + interval '10 minutes'`, attempts: 1 })
          .where(eq(job.id, taken))

        expect(await service.enqueue(testResId, { unlessWaiting: true })).not.toBe(taken)
        expect(await pipelineJobs()).toHaveLength(2)
      })

      it('is no stand-in for a run of another kind', async () => {
        const service = new PipelineService(db, realQueue())
        const rebuild = await service.enqueue(testResId, { rebuildOnly: true, unlessWaiting: true })

        expect(await service.enqueue(testResId, { unlessWaiting: true })).not.toBe(rebuild)
      })

      it('always queues its own inside a caller’s transaction', async () => {
        // The waiting run could start before the caller's writes commit
        const queue = realQueue()
        const service = new PipelineService(db, queue)
        const first = await service.enqueue(testResId, { unlessWaiting: true })

        const second = await queue.transaction(db, (tx) =>
          service.enqueue(testResId, { tx, unlessWaiting: true })
        )
        expect(second).not.toBe(first)
      })
    })

    it('refuses a resource that does not exist', async () => {
      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      await expect(service.enqueue(randomUUID())).rejects.toThrow('not found')
      expect(await db.$count(job)).toBe(0)
    })

    it('leaves no row behind when the job cannot be written', async () => {
      const queue = createMockQueue()
      ;(queue.enqueue as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('insert failed'))
      const service = new PipelineService(db, queue)

      await expect(service.enqueue(testResId)).rejects.toThrow('insert failed')

      expect(await service.getStatus(testResId)).toBeNull()
    })

    it('leaves a finished run as it was when the job cannot be written', async () => {
      const queue = createMockQueue()
      const service = new PipelineService(db, queue)

      // First enqueue succeeds and pipeline completes with preview data
      await service.enqueue(testResId)
      await db.execute(sql`
        UPDATE resource_pipeline
        SET status = 'complete',
            preview_key = 'previews/pkg-1/res-1.parquet',
            metadata = '{"encoding":"Shift_JIS"}'::jsonb
        WHERE resource_id = ${testResId}
      `)

      ;(queue.enqueue as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('insert failed'))
      await expect(service.enqueue(testResId)).rejects.toThrow('insert failed')

      const status = await service.getStatus(testResId)
      expect(status!.status).toBe('complete')
      expect(status!.previewKey).toBe('previews/pkg-1/res-1.parquet')
      expect(status!.metadata).toEqual({ encoding: 'Shift_JIS' })
    })
  })

  describe('enqueueAll', () => {
    it('should enqueue all active resources', async () => {
      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      const result = await service.enqueueAll()

      expect(result).toEqual({ enqueued: 1, failed: 0 })
      // Marked as the reprocess's own, which holds back another until it is done
      expect(await db.select({ payload: job.payload }).from(job)).toEqual([
        { payload: { resourceId: testResId, reprocessAll: true } },
      ])
      expect(await reprocessAllPending(db)).toBe(true)
      expect((await service.getStatus(testResId))!.status).toBe('queued')
    })

    it('should include resources under draft packages (ADR-040 addendum)', async () => {
      // Draft documents carry the text-head artifact a bulk reprocess must
      // regenerate; the worker still keeps draft content out of the search index
      const draftPkg = await db.execute(sql`
        INSERT INTO package (name, owner_org, creator_user_id, state)
        VALUES ('draft-pkg', ${testOrgId}, '00000000-0000-0000-0000-000000000001', 'draft')
        RETURNING id
      `)
      const draftPkgId = (draftPkg.rows[0] as { id: string }).id
      await db.execute(sql`
        INSERT INTO resource (package_id, name, format, state)
        VALUES (${draftPkgId}, 'draft-resource', 'CSV', 'active')
      `)

      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      const result = await service.enqueueAll()
      expect(result).toEqual({ enqueued: 2, failed: 0 })
      expect(await db.$count(job)).toBe(2)
    })

    it('queues only the resources of the formats asked for, whatever their case', async () => {
      const inserted = await db.execute(sql`
        INSERT INTO resource (package_id, name, format, state, position, storage_key)
        VALUES (${testPkgId}, 'book', 'XLSX', 'active', 1, 'resources/book.xlsx'),
               (${testPkgId}, 'legacy', 'xls', 'active', 2, NULL),
               (${testPkgId}, 'report', 'PDF', 'active', 3, 'resources/report.pdf')
        RETURNING id, name
      `)
      const ids = Object.fromEntries(
        (inserted.rows as { id: string; name: string }[]).map((r) => [r.name, r.id])
      )
      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      const result = await service.enqueueAll({ formats: ['xlsx', 'XLS'], rebuildOnly: true })

      expect(result).toEqual({ enqueued: 2, failed: 0 })
      const payloads = (await db.select({ payload: job.payload }).from(job)).map((r) => r.payload)
      // Still the reprocess's own runs; one with nothing stored is fetched
      expect(payloads).toEqual(
        expect.arrayContaining([
          { resourceId: ids.book, rebuildOnly: true, reprocessAll: true },
          { resourceId: ids.legacy, rebuildOnly: false, reprocessAll: true },
        ])
      )
      expect(payloads).toHaveLength(2)
      expect(await reprocessAllPending(db)).toBe(true)
      expect(await service.getStatus(testResId)).toBeNull()
    })

    it('counts and narrows by a format typed with spaces the same way', async () => {
      await db.execute(sql`
        INSERT INTO resource (package_id, name, format, state, position)
        VALUES (${testPkgId}, 'spaced', ' XLSX ', 'active', 1),
               (${testPkgId}, 'blank', '  ', 'active', 2)
      `)
      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      const counts = await service.formatCounts()
      expect(counts).toContainEqual({ format: 'xlsx', count: 1 })
      expect(counts.map((c) => c.format)).not.toContain('')

      const result = await service.enqueueAll({ formats: ['xlsx'] })
      expect(result).toEqual({ enqueued: 1, failed: 0 })
    })

    it('should return 0 when no active resources exist', async () => {
      await db.execute(sql`UPDATE resource SET state = 'deleted'`)

      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      const result = await service.enqueueAll()
      expect(result).toEqual({ enqueued: 0, failed: 0 })
      expect(await db.$count(job)).toBe(0)
    })

    it('skips a resource deleted since it was listed, and queues the rest', async () => {
      // Listed, then gone before its batch is written: its foreign key must not
      // refuse the whole batch.
      const service = new PipelineService(db, new PostgresJobQueue({ db }))

      const result = await service.enqueueMany([{ id: randomUUID() }, { id: testResId }])

      expect(result).toEqual({ enqueued: 1, failed: [] })
      expect(await db.select({ payload: job.payload }).from(job)).toEqual([
        { payload: { resourceId: testResId } },
      ])
    })

    it('counts a refused batch as failed, and leaves none of its runs half-written', async () => {
      await db.execute(sql`
        INSERT INTO resource (package_id, url, url_type, name, state, position)
        VALUES (${testPkgId}, 'http://example.com/data2.csv', 'url', 'data2', 'active', 1)
      `)

      const queue = createMockQueue()
      vi.mocked(queue.enqueueMany).mockRejectedValueOnce(new Error('connection lost'))
      const service = new PipelineService(db, queue)

      const result = await service.enqueueAll()
      expect(result).toEqual({ enqueued: 0, failed: 2 })
      expect(await db.$count(resourcePipeline)).toBe(0)
    })
  })

  describe('getStatus', () => {
    it('should return null for resource with no pipeline', async () => {
      const service = new PipelineService(db)
      const status = await service.getStatus(testResId)
      expect(status).toBeNull()
    })

    it('should return pipeline with steps', async () => {
      const queue = createMockQueue()
      const service = new PipelineService(db, queue)

      await service.enqueue(testResId)

      // Insert steps via raw SQL (simulating Worker StepTracker)
      const pipelineResult = await db.execute(sql`
        SELECT id FROM resource_pipeline WHERE resource_id = ${testResId}
      `)
      const pipelineId = (pipelineResult.rows[0] as { id: string }).id
      await db.execute(sql`
        INSERT INTO resource_pipeline_step (pipeline_id, step_name, status, started_at, completed_at)
        VALUES (${pipelineId}, 'fetch', 'complete', NOW(), NOW())
      `)

      const status = await service.getStatus(testResId)
      expect(status!.steps).toHaveLength(1)
      expect(status!.steps[0].stepName).toBe('fetch')
      expect(status!.steps[0].status).toBe('complete')
    })

    it('should return preview key after extract', async () => {
      const queue = createMockQueue()
      const service = new PipelineService(db, queue)

      await service.enqueue(testResId)

      // Update preview key via raw SQL (simulating Worker StepTracker)
      await db.execute(sql`
        UPDATE resource_pipeline
        SET preview_key = 'previews/pkg-1/res-1.parquet'
        WHERE resource_id = ${testResId}
      `)

      const status = await service.getStatus(testResId)
      expect(status!.previewKey).toBe('previews/pkg-1/res-1.parquet')
    })
  })

  describe('getQueryTarget (ADR-032)', () => {
    const validSchema = {
      rowCount: 2,
      columns: [
        { name: 'id', type: 'integer', nullable: false, nullCount: 0 },
        { name: 'name', type: 'string', nullable: true, nullCount: 1 },
      ],
    }

    it('returns null when no pipeline exists', async () => {
      const service = new PipelineService(db)
      expect(await service.getQueryTarget(testResId)).toBeNull()
    })

    it('returns a null schema when metadata has none', async () => {
      const service = new PipelineService(db, createMockQueue())
      await service.enqueue(testResId)
      await db.execute(sql`
        UPDATE resource_pipeline SET metadata = '{"encoding":"UTF-8"}'::jsonb
        WHERE resource_id = ${testResId}
      `)
      expect(await service.getQueryTarget(testResId)).toEqual({
        previewKey: null,
        schema: null,
        encoding: 'UTF-8',
        rowGroupRows: null,
        primaryKey: null,
        describesLiveContent: false,
      })
    })

    it('returns the preview key and parsed schema when present and live', async () => {
      const service = new PipelineService(db, createMockQueue())
      await service.enqueue(testResId)
      await db.execute(sql`UPDATE resource SET hash = 'sha256:live' WHERE id = ${testResId}`)
      await db.execute(sql`
        UPDATE resource_pipeline
        SET preview_key = 'previews/test.parquet',
            metadata = ${JSON.stringify({ encoding: 'UTF-8', schema: validSchema, sourceHash: 'sha256:live' })}::jsonb
        WHERE resource_id = ${testResId}
      `)
      expect(await service.getQueryTarget(testResId)).toEqual({
        previewKey: 'previews/test.parquet',
        schema: validSchema,
        encoding: 'UTF-8',
        rowGroupRows: null,
        primaryKey: null,
        describesLiveContent: true,
      })
    })

    it('reports stale when the sourceHash no longer matches the resource hash', async () => {
      const service = new PipelineService(db, createMockQueue())
      await service.enqueue(testResId)
      await db.execute(sql`UPDATE resource SET hash = 'sha256:replaced' WHERE id = ${testResId}`)
      await db.execute(sql`
        UPDATE resource_pipeline
        SET preview_key = 'previews/test.parquet',
            metadata = ${JSON.stringify({ encoding: 'UTF-8', schema: validSchema, sourceHash: 'sha256:old' })}::jsonb
        WHERE resource_id = ${testResId}
      `)
      expect(await service.getQueryTarget(testResId)).toEqual({
        previewKey: 'previews/test.parquet',
        schema: validSchema,
        encoding: 'UTF-8',
        rowGroupRows: null,
        primaryKey: null,
        describesLiveContent: false,
      })
    })

    it('returns a null schema when the stored schema is malformed', async () => {
      const service = new PipelineService(db, createMockQueue())
      await service.enqueue(testResId)
      await db.execute(sql`
        UPDATE resource_pipeline
        SET metadata = '{"schema":{"columns":"not-an-array"}}'::jsonb
        WHERE resource_id = ${testResId}
      `)
      expect(await service.getQueryTarget(testResId)).toEqual({
        previewKey: null,
        schema: null,
        encoding: null,
        rowGroupRows: null,
        primaryKey: null,
        describesLiveContent: false,
      })
    })
  })
})
