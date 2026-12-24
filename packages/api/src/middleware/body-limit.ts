/**
 * KUKAN Body-Limit Middleware
 */

import type { Context, Next } from 'hono'
import { PayloadTooLargeError } from '@kukan/shared'

/** Far above any body the API takes in JSON; a file goes through the upload route */
export const MAX_BODY_BYTES = 1024 * 1024

/** Streamed rather than read whole, under the upload's own cap (MAX_UPLOAD_SIZE) */
const UPLOAD_PATH = /^\/api\/v1\/resources\/[^/]+\/upload$/

/**
 * Only what the upload route streams: anything else sent there is refused
 * before its body is read, and retireConnection speaks for multipart alone.
 */
function isUpload(c: Context): boolean {
  return (
    c.req.method === 'POST' &&
    UPLOAD_PATH.test(c.req.path) &&
    (c.req.header('content-type') ?? '').toLowerCase().startsWith('multipart/form-data')
  )
}

function tooLarge(c: Context): never {
  // The rest of the body is never read: see retireConnection
  c.header('Connection', 'close')
  throw new PayloadTooLargeError(`Request body exceeds ${MAX_BODY_BYTES} bytes`)
}

/**
 * Refuse a request body over MAX_BODY_BYTES with 413 — apply to `/api/*` ahead
 * of every route.
 *
 * A route reads its body whole before it looks at anything else: a validator
 * parses it before the handler checks who is asking, and Better Auth and the
 * MCP transport take it as it comes. Bounded here, an anonymous request cannot
 * make any of them hold more than this. A declared length is refused unread; a
 * chunked body is counted as it arrives and refused once it passes the cap.
 */
export async function limitBody(c: Context, next: Next) {
  const raw = c.req.raw
  if (isUpload(c) || !raw.body) return next()

  const length = c.req.header('content-length')
  if (length !== undefined && !c.req.header('transfer-encoding')) {
    if (Number(length) > MAX_BODY_BYTES) tooLarge(c)
    return next()
  }

  // Copied into one buffer as it arrives: kept as they came, small chunks would
  // each cost an object far larger than the bytes the cap counts
  let body = Buffer.alloc(0)
  let size = 0
  for await (const chunk of raw.body) {
    const end = size + chunk.byteLength
    if (end > MAX_BODY_BYTES) tooLarge(c)
    if (end > body.length) {
      const grown = Buffer.alloc(Math.min(Math.max(end, body.length * 2), MAX_BODY_BYTES))
      body.copy(grown)
      body = grown
    }
    body.set(chunk, size)
    size = end
  }
  // Built from its parts, not as `new Request(raw, init)` (what hono/body-limit
  // does): Next.js passes a Request of another class than the global one, and
  // the constructor cannot read that one's internals
  c.req.raw = new Request(raw.url, {
    method: raw.method,
    headers: raw.headers,
    body: size > 0 ? body.subarray(0, size) : undefined,
    signal: raw.signal,
  })
  return next()
}
