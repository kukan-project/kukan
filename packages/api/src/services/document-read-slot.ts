/**
 * Turns to read documents' text artifacts in the web process — the passage
 * search's second stage, the outline and the section, over REST and MCP. They
 * decompress and parse on the one main thread and draw on the same memory, so
 * one budget covers them all.
 */
import {
  DOCUMENT_READ_CALLER_MAX,
  DOCUMENT_READ_MAX_CONCURRENT,
  DOCUMENT_READ_QUEUE_MAX,
  DOCUMENT_READ_QUEUE_WAIT_MS,
} from '../config'
import { CallerLimit, type Caller } from './concurrency/caller-limit'
import { Semaphore } from './concurrency/semaphore'

/** A refusal's Retry-After: a read holds its turn for a second or so (a passage search on PostgreSQL, longer). */
const DOCUMENT_READ_RETRY_AFTER_S = 1

const documentReadSemaphore = new Semaphore(
  DOCUMENT_READ_MAX_CONCURRENT,
  DOCUMENT_READ_QUEUE_MAX,
  DOCUMENT_READ_QUEUE_WAIT_MS,
  {
    full: 'Too many reads of documents at once; please retry shortly',
    timedOut: 'Timed out waiting to read documents; please retry shortly',
    retryAfterSeconds: DOCUMENT_READ_RETRY_AFTER_S,
  }
)

const readCallerLimit = new CallerLimit(
  'Too many document reads from this caller at once; wait for one to finish',
  DOCUMENT_READ_RETRY_AFTER_S
)

/**
 * Run `fn` holding a turn to read documents' text, released however it ends.
 * `fn` returns what it read, so that no turn is held while a client takes its
 * response.
 */
export async function withDocumentReadSlot<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  await documentReadSemaphore.acquire(signal)
  try {
    return await fn()
  } finally {
    documentReadSemaphore.release()
  }
}

/**
 * {@link withDocumentReadSlot} for a read of one document, counted against
 * `caller`'s share. The passage search counts its callers itself, from before
 * it comes to read.
 */
export async function withDocumentRead<T>(
  fn: () => Promise<T>,
  { signal, caller }: { signal?: AbortSignal; caller?: Caller }
): Promise<T> {
  const releaseCaller = readCallerLimit.enter(caller, DOCUMENT_READ_CALLER_MAX)
  try {
    return await withDocumentReadSlot(fn, signal)
  } finally {
    releaseCaller()
  }
}
