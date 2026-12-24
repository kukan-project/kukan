import { RequestAbandonedError } from '@kukan/shared'
import {
  SUGGEST_CALLER_MAX,
  SUGGEST_MAX_CONCURRENT,
  SUGGEST_QUEUE_MAX,
  SUGGEST_QUEUE_WAIT_MS,
} from '../../config'
import { CallerLimit } from '../concurrency/caller-limit'
import { Semaphore } from '../concurrency/semaphore'

/** A refusal's Retry-After: a suggestion runs for tens of seconds. */
const SUGGEST_RETRY_AFTER_S = 10

/**
 * Held for the whole of a suggestion, not only while it reads: the material of
 * up to SUGGEST_MAX_RESOURCES files stays in memory until its completions end.
 */
const suggestSemaphore = new Semaphore(
  SUGGEST_MAX_CONCURRENT,
  SUGGEST_QUEUE_MAX,
  SUGGEST_QUEUE_WAIT_MS,
  {
    full: 'Too many AI suggestions at once; please retry shortly',
    timedOut: 'Timed out waiting to generate a suggestion; please retry shortly',
    retryAfterSeconds: SUGGEST_RETRY_AFTER_S,
  }
)

const suggestCallerLimit = new CallerLimit(
  'Your other AI suggestions are still being generated; wait for one to finish',
  SUGGEST_RETRY_AFTER_S
)

/**
 * Run `fn` holding a turn to generate a suggestion, queueing for one and
 * refusing with 429 past the caller's share or a full queue.
 */
export async function withSuggestSlot<T>(
  fn: () => Promise<T>,
  { userId, signal }: { userId: string; signal?: AbortSignal }
): Promise<T> {
  const releaseCaller = suggestCallerLimit.enter({ userId }, SUGGEST_CALLER_MAX)
  try {
    await suggestSemaphore.acquire(signal)
    try {
      // The wait takes time, and the caller granted a turn may have left during it
      if (signal?.aborted) throw new RequestAbandonedError()
      return await fn()
    } finally {
      suggestSemaphore.release()
    }
  } finally {
    releaseCaller()
  }
}
