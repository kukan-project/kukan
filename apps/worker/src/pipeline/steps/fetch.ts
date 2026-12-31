/**
 * KUKAN Pipeline — Fetch Step
 * Downloads resource data and streams it directly to Storage (from external URL)
 * or verifies it exists (for uploads already in Storage).
 */

import { createHash, randomUUID } from 'crypto'
import { Transform, Readable, pipeline } from 'stream'
import {
  KukanError,
  PayloadTooLargeError,
  NotFoundError,
  ValidationError,
  createLogger,
  getStorageKey,
  isHtmlFormat,
  normalizeHostname,
  rootCauseMessage,
  urlForLog,
} from '@kukan/shared'
import { HopRefusedError, NoResponseError, discardBody, safeFetch } from '@/safe-fetch'
import { HASH_PREFIX, digestStream } from '@kukan/shared/hash-node'
import { mayBeFramed } from '@/framing'
import type { PipelineContext } from '../run/types'
import {
  FETCH_TIMEOUT_MS,
  FETCH_TURN_SPACING_S,
  MAX_FETCH_SIZE,
  MAX_REDIRECT_WAITS,
} from '@/config'

const log = createLogger({ name: 'worker' }).child({ component: 'fetch' })

const SIZE_LIMIT_MSG = `Resource exceeds ${MAX_FETCH_SIZE / 1024 / 1024}MB limit`

interface FetchResultData {
  /** The object this run holds; nothing else writes it (ADR-043). */
  storageKey: string
  format: string | null
  packageId: string
  hash: string
  size: number
  /** Whether the bytes came in with this run, rather than being the ones stored */
  arrived: boolean
}

export type FetchResult =
  | (FetchResultData & { status: 'fetched' })
  /**
   * A host is over its limit: come back in `inSeconds` as a run holding a turn
   * (`held-turn`), having been given one or let ahead to the next free slot.
   * `redirectWaits` when the host was one the URL redirects to: how many times
   * that has been so, this time included.
   */
  | { status: 'deferred'; inSeconds: number; redirectWaits?: number }
  /** Another run replaced the content while this one was fetching. */
  | { status: 'superseded' }

/**
 * How a run waits for a busy host. `turn`: behind the runs already waiting on
 * it. `held-turn`: the run has come back to its turn, and takes the slot if it
 * is free — or, beaten to it, a turn again rather than a retry. `next-slot`:
 * someone waits for the run, so it comes back when the slot is next free
 * rather than at the end of a line a bulk run may have made hours long — once,
 * as a `held-turn`. Retried at every free slot, a burst of such runs on one
 * host would take each slot in turn and hold every run in the line back for
 * as long as the burst lasts.
 *
 * The same for a host the URL redirects to, except that a `turn` run takes its
 * slot if it is free when it first gets there. Sent to the line instead, one
 * run refused would send every later one of a catalog behind one redirect
 * there too, with the host idle.
 */
export type FetchWait = 'turn' | 'held-turn' | 'next-slot'

/**
 * Fetch resource data into Storage.
 * - Upload resources: already in Storage, measure what landed there.
 * - External URL resources: stream to a key of this run's own, compute hash/size
 *   on the fly, then publish it as the resource's content.
 */
export async function executeFetch(
  resourceId: string,
  ctx: PipelineContext,
  rebuildOnly = false,
  wait: FetchWait = 'next-slot',
  redirectWaits = 0
): Promise<FetchResult> {
  const res = await ctx.getResource(resourceId)

  if (!res) {
    throw new NotFoundError('Resource', resourceId)
  }

  let key: string
  let measured: { hash: string; size: number }
  let framable: boolean | undefined
  const arrived = res.urlType !== 'upload' && !rebuildOnly

  // A rebuild reads the object the resource already holds, whatever its type.
  // Re-fetching an external URL would publish whatever it serves now — and a
  // resource reverted *because* that URL served the wrong thing would have the
  // retraction undone by the run queued to finish it (ADR-044 §4).
  if (!arrived) {
    // `upload-complete` moved the pointer; this measures what actually landed
    // rather than trusting the value the call carried. Version create records
    // this hash against the bytes it copies (ADR-043), so a client-supplied one
    // would decide what a version claims to hold.
    // Asked of storage before the read, as the URL branch asks Content-Length:
    // `upload-complete` measured the object when it promoted it, but the row
    // is not what is about to be read, and a hash is a full pass over the file.
    const head = res.storageKey ? await ctx.storage.head(res.storageKey) : null
    if (!res.storageKey || !head) {
      // Says only what is true from here. Whether nothing ever arrived or the
      // content was taken back is a question about the version history, which
      // the sweep asks and this does not — and it puts its answer back on the
      // row within the hour, since this message is not the one it looks for.
      throw new ValidationError(
        rebuildOnly ? 'Resource has no content to rebuild from' : 'Resource has no uploaded file'
      )
    }
    key = res.storageKey
    if (head.size > MAX_FETCH_SIZE) {
      throw new PayloadTooLargeError(SIZE_LIMIT_MSG)
    }
    measured = await digestStream(await ctx.storage.download(key))
  } else {
    if (!res.url) {
      throw new ValidationError('Resource has no file or URL')
    }

    // Rate limit: max 1 request per interval per FQDN. Normalized, so that the
    // slot this takes is the one the chain's own hops compare against.
    const fqdn = normalizeHostname(new URL(res.url).hostname)
    const freeIn = wait === 'turn' ? undefined : await ctx.acquireFetchSlot(fqdn)
    if (freeIn !== 0) {
      if (freeIn && wait === 'next-slot') {
        return { status: 'deferred', inSeconds: freeIn }
      }
      // A turn rather than a retry: runs that only retried would all come back
      // every few seconds for as long as the host is busy — with a catalog on
      // one host, every run, the whole time
      const turnIn = await ctx.reserveFetchTurn(fqdn)
      if (turnIn > 0) return { status: 'deferred', inSeconds: turnIn }
    }

    // A key of this run's own, so the resource keeps serving the object it has
    // until these bytes are complete: a DNS failure, an HTTP error, an oversize
    // response or a half-written stream leaves the previous content untouched
    // because it was never the target.
    key = getStorageKey(res.packageId, res.id, randomUUID())
    const lastTry = redirectWaits >= MAX_REDIRECT_WAITS
    let hopTurnIn = 0
    const onHost = async (hostname: string) => {
      if ((await ctx.acquireFetchSlot(hostname)) === 0) return true
      // No turn for a run that will not come back to it, nor for one let ahead
      if (lastTry || wait === 'next-slot') return false
      hopTurnIn = await ctx.reserveFetchTurn(hostname)
      return hopTurnIn === 0
    }
    try {
      ;({ framable, ...measured } = await downloadToStorage(res.url, key, ctx, onHost))
    } catch (err) {
      if (err instanceof NoResponseError) {
        log.warn(
          { resourceId, url: urlForLog(res.url), detail: rootCauseMessage(err) },
          'No response from the resource URL'
        )
        // Without the cause, which the run would record as its reason
        throw new KukanError(err.message, 'BAD_GATEWAY', 502)
      }
      // A host the chain redirected to was over its own limit. The same answer
      // as the registered host being over its limit: nothing is wrong with the
      // resource, so come back rather than record a failure against it — until
      // it has come back too often.
      if (!(err instanceof HopRefusedError)) throw err
      if (lastTry) {
        throw new KukanError(
          `Redirect target ${err.hostname} was busy each time the fetch came back; process the resource again later`,
          'BAD_GATEWAY',
          502
        )
      }
      return {
        status: 'deferred',
        inSeconds: Math.max(hopTurnIn, FETCH_TURN_SPACING_S),
        redirectWaits: redirectWaits + 1,
      }
    }
  }

  const published = await ctx.publishContent(resourceId, {
    key,
    // For an upload the pointer is already this key, so the move is a no-op and
    // only its guard matters: a newer upload having moved it means these bytes
    // are no longer the content.
    previousKey: res.urlType === 'upload' ? key : res.storageKey,
    ...measured,
    previousHash: res.hash,
  })
  if (!published) return { status: 'superseded' }
  if (framable !== undefined && isHtmlFormat(res.format)) {
    await ctx.recordFramable(resourceId, res.url!, framable)
  }

  return {
    storageKey: key,
    format: res.format,
    packageId: res.packageId,
    ...measured,
    arrived,
    status: 'fetched',
  }
}

async function downloadToStorage(
  url: string,
  storageKey: string,
  ctx: PipelineContext,
  onHost: (hostname: string) => Promise<boolean>
): Promise<{ hash: string; size: number; framable: boolean }> {
  const response = await safeFetch(
    url,
    { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    // The slot the caller took covers the host the user registered. Every host the
    // chain reaches after it takes one of its own, or the limit is watching the
    // only host an attacker does not need it to watch.
    { onHost }
  )

  // Both refusals below leave without reading the body, so both have to let go
  // of it. A 404 pins a pooled connection exactly as a hostile redirect does,
  // and the oversize branch is the one an attacker reaches on purpose: declare
  // a length nobody will accept, and the body goes on arriving on a socket the
  // shared Agent cannot hand to anyone else.
  if (!response.ok || !response.body) {
    await discardBody(response)
    throw new KukanError(
      `Failed to fetch ${urlForLog(url)}: ${response.status}`,
      'BAD_GATEWAY',
      502
    )
  }

  const contentLength = response.headers.get('content-length')
  if (contentLength && parseInt(contentLength, 10) > MAX_FETCH_SIZE) {
    await discardBody(response)
    throw new PayloadTooLargeError(SIZE_LIMIT_MSG)
  }

  const readable = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
  const hashDigest = createHash('sha256')
  let totalSize = 0

  // Transform that computes hash and checks size limit while passing data through
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalSize += buf.length
      if (totalSize > MAX_FETCH_SIZE) {
        callback(new PayloadTooLargeError(SIZE_LIMIT_MSG))
        return
      }
      hashDigest.update(buf)
      callback(null, buf)
    },
  })

  // Not `pipe`, which passes errors neither way: over the limit the response
  // would hold its socket, and a body cut off would leave the upload waiting
  const stream = pipeline(readable, meter, () => {})
  await ctx.putObject(storageKey, stream)

  return {
    hash: `${HASH_PREFIX}${hashDigest.digest('hex')}`,
    size: totalSize,
    framable: mayBeFramed(response),
  }
}
