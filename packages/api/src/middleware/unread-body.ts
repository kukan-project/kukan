/**
 * KUKAN Unread Body Middleware
 */

import type { Context, Next } from 'hono'

/**
 * Cancel a body that will not be sent — apply globally via app.use().
 *
 * Hono runs a HEAD through the GET handler and then drops the body, and Next
 * does not touch the body of a client that hung up before the handler returned.
 * Neither cancels it, so whatever feeds it (a storage read, an OData page's
 * slot) would stay open until its own timeout.
 */
export async function releaseUnreadBody(c: Context, next: Next) {
  await next()
  if (c.req.method === 'HEAD' || c.req.raw.signal.aborted) {
    // Rejects when the body had already failed; there is nobody left to tell
    c.res.body?.cancel().catch(() => {})
  }
}
