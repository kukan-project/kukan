/**
 * KUKAN Job Queue Interface
 * Job queue backend (PostgreSQL, ADR-058)
 */

import type { Database, Transaction } from '@kukan/db'
import type { JobPriority, JobStatus } from '@kukan/shared'

/**
 * Thrown by a handler whose work the worker's stop cut short. The job is
 * handed back uncounted for another worker to run now: nothing is wrong with
 * it, and counted, a stop on its last attempt would leave it dead. Any other
 * failure, at a stop or not, is counted and waits out the retry delay.
 */
export class JobInterruptedError extends Error {
  constructor(message = 'The job was cut short by the worker stopping') {
    super(message)
    this.name = 'JobInterruptedError'
  }
}

export interface Job<T = unknown> {
  id: string
  type: string
  data: T
  /** The priority it was taken at, for a handler that queues it again */
  priority?: JobPriority
  /** How many times it has been taken, this time included */
  attempts?: number
}

/**
 * One use of a job type, told apart by its payload: the jobs of `type` whose
 * payload contains `payload` are counted and listed as `kind` rather than as
 * their type — for a screen that shows who set them off.
 */
export interface JobKind {
  kind: string
  type: string
  payload: Record<string, unknown>
}

/** One job as the admin screen lists it. */
export interface JobRecord {
  id: string
  /** Its type, or the kind it was listed as */
  type: string
  payload: unknown
  status: JobStatus
  priority: JobPriority
  attempts: number
  runAt: Date
  lastError: string | null
  created: Date
  updated: Date
}

export interface EnqueueOptions {
  /** Hold the job back by this many seconds */
  delaySeconds?: number
  /**
   * Who waits for the result (ADR-058 §6). Unset: the running handler's job's,
   * else `normal` — and always `normal` with `unlessWaiting`.
   */
  priority?: JobPriority
  /**
   * Write the job inside this transaction, so it exists only if the rest of
   * the transaction commits. Nothing is woken until then — the job is not
   * there to be seen — so open it with `transaction()`, which wakes after the
   * commit.
   */
  tx?: Transaction
  /**
   * Write nothing when a job of this type and payload is waiting that no
   * worker has ever taken, due no later than this one would be; raise it to
   * this one's priority, and return its id. For a job that works through
   * whatever is outstanding when it runs (a sync, a rebuild): the waiting one
   * will see what the caller just wrote. One a worker holds does not count —
   * it may already have looked — and neither does one waiting to be retried,
   * which may be minutes away or never run again, nor one delayed past
   * `delaySeconds`: it would hold the work back to its time.
   *
   * Not with `tx` for the write the job is to see: the waiting job can run
   * before that transaction commits and miss it. Enqueue after the commit.
   */
  unlessWaiting?: boolean
  /**
   * Write the job as taken this many times already — for a handler that puts
   * its own job back in its place, so the count that makes a job dead goes on
   * rather than starting again. A waiting job it is folded into keeps its own.
   */
  attempts?: number
}

export interface JobQueue {
  /**
   * Enqueue a new job, and wake the worker unless a transaction was given
   */
  enqueue<T>(type: string, data: T, options?: EnqueueOptions): Promise<string>

  /**
   * Enqueue one job per item, in as few statements as the database allows.
   * For a caller holding row locks in `options.tx`: one round trip per job
   * would hold them for as long as the list is.
   */
  enqueueMany<T>(type: string, data: T[], options?: EnqueueOptions): Promise<string[]>

  /**
   * Run `fn` in a transaction on `db`, and wake the worker after the commit if
   * a job was written in it. Pass the top-level handle: a nested transaction
   * is a savepoint, and waking at its release is waking before the commit.
   */
  transaction<T>(db: Database, fn: (tx: Transaction) => Promise<T>): Promise<T>

  /**
   * How many jobs of each type stand in each status; only the pairs that
   * have any
   */
  countJobs(kinds?: JobKind[]): Promise<{ type: string; status: JobStatus; count: number }[]>

  /**
   * List jobs, optionally of one status and one type — or kind, among
   * `kinds` — waiting ones in the order they will be taken, the rest newest
   * change first
   */
  listJobs(options: {
    status?: JobStatus
    type?: string
    kinds?: JobKind[]
    limit: number
    offset: number
  }): Promise<{ items: JobRecord[]; total: number }>

  /**
   * Put a dead job back to be taken now, with its attempts reset.
   * False when there is no such dead job.
   */
  retryDead(id: string): Promise<boolean>

  /**
   * {@link retryDead} for every dead job of `type` whose payload contains one
   * of `payloads` — for a sweep that finds work a job gave up on, where the
   * job is still there to be run again rather than queued twice. Returns the
   * payloads of the jobs put back. Given `tx`, written in it, and woken after
   * the commit as for {@link enqueue}.
   */
  reviveDead<T>(type: string, payloads: T[], options?: Pick<EnqueueOptions, 'tx'>): Promise<T[]>

  /**
   * Delete a dead job. False when there is no such dead job.
   */
  deleteDead(id: string): Promise<boolean>

  /**
   * Delete the dead jobs that have not changed for this long. Returns how many.
   */
  pruneDead(olderThanMs: number): Promise<number>

  /**
   * Start processing jobs. Dispatches each job to the handler matching its type.
   * Jobs with unknown types are logged and deleted.
   */
  process(handlers: Record<string, (job: Job<unknown>) => Promise<void>>): Promise<void>

  /**
   * Stop processing jobs
   */
  stop(): Promise<void>
}

/**
 * Set going again work whose job gave up or is gone: a dead job is put back,
 * and what has none is queued anew. For a sweep, in the transaction that locked
 * what it found.
 */
export async function requeueStranded<T>(
  queue: JobQueue,
  tx: NonNullable<EnqueueOptions['tx']>,
  type: string,
  stranded: T[],
  keyOf: (payload: T) => string
): Promise<{ queued: number; revived: number }> {
  const revived = new Set((await queue.reviveDead(type, stranded, { tx })).map(keyOf))
  const queued = stranded.filter((s) => !revived.has(keyOf(s)))
  await queue.enqueueMany(type, queued, { tx })
  return { queued: queued.length, revived: stranded.length - queued.length }
}
