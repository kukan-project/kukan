/**
 * Refuse a state-changing request a browser says came from another site.
 *
 * The session cookie is SameSite=Lax, which keeps it off a cross-site POST but
 * not off one from a sibling subdomain — the next site of a multi-site
 * deployment, or another app on the same registrable domain — and a POST with
 * no body needs no Content-Type a preflight would catch. The web app and the API
 * share one origin (ADR-012), so a browser that sends the cookie from anywhere
 * else is not the app. Only a request with the session cookie is judged.
 *
 * Browsers send `Sec-Fetch-Site` over HTTPS and to localhost only, so on a
 * plain-HTTP site `Origin`, which they send with every write, answers instead:
 * it has to be one Better Auth lets sign in, or there is no session to use.
 * A client that sends neither is not a browser and passes.
 */
import type { Context, Next } from 'hono'
import { ForbiddenError } from '@kukan/shared'
import { hasSessionCookie } from './auth'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * `trustedOrigins`: the site's own origin, and the callers TRUSTED_ORIGINS lets in.
 */
export function refuseCrossSite(trustedOrigins: string[]) {
  return async (c: Context, next: Next) => {
    if (SAFE_METHODS.has(c.req.method) || !hasSessionCookie(c)) return next()
    const site = c.req.header('Sec-Fetch-Site')
    const origin = c.req.header('Origin')
    const fromElsewhere = site
      ? site === 'same-site' || site === 'cross-site'
      : origin !== undefined
    if (!fromElsewhere || trustedOrigins.includes(origin ?? '')) return next()
    throw new ForbiddenError('Cross-site request refused')
  }
}
