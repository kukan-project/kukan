/**
 * KUKAN Authentication Middleware
 * Validates session cookies and API tokens (Bearer, or X-KUKAN-API-Key; and for
 * the CKAN-compatible API, a bare Authorization token or X-CKAN-API-Key)
 *
 * A header that newly carries a token must also be masked in the WAF's logs
 * and samples (CREDENTIAL_HEADERS in infra/lib/constructs/waf.ts), and keep
 * the request out of the edge cache (hasApiToken in
 * infra/lib/cf-functions/viewer-request.js).
 */

import type { Context, MiddlewareHandler, Next } from 'hono'
import {
  ForbiddenError,
  UnauthorizedError,
  SESSION_COOKIE_NAME,
  SysadminRequiredError,
} from '@kukan/shared'
import type { Auth } from '../auth/auth'
import { ApiTokenService } from '../services/api-token-service'

/** Whether the request carries a session cookie — under the `__Secure-` prefix on HTTPS. */
export function hasSessionCookie(c: Context): boolean {
  // The unprefixed name is contained in the prefixed one, so one test finds either
  return (c.req.header('cookie') ?? '').includes(SESSION_COOKIE_NAME)
}

/** Sign the request in as the user `rawToken` belongs to, when it is a live token. */
async function authenticateToken(c: Context, rawToken: string): Promise<void> {
  try {
    const tokenUser = await new ApiTokenService(c.get('db')).validate(rawToken)
    if (tokenUser) {
      c.set('user', {
        id: tokenUser.id,
        email: tokenUser.email,
        name: tokenUser.name,
        displayName: tokenUser.displayName,
        sysadmin: tokenUser.sysadmin,
        authMethod: 'token',
      })
    }
  } catch (err) {
    c.get('logger').warn({ err }, 'API token validation error')
  }
}

/**
 * Optional authentication - adds user to context if authenticated.
 * Checks session cookie first, then the API token: Bearer in `Authorization`,
 * or `X-KUKAN-API-Key` where a site's basic auth holds `Authorization`.
 */
export function optionalAuth(auth: Auth) {
  return async (c: Context, next: Next) => {
    // 1. Check for Better Auth session cookie
    if (hasSessionCookie(c)) {
      try {
        const session = await auth.api.getSession({
          headers: c.req.raw.headers,
        })

        if (session?.user) {
          // Block deleted/inactive users even if session exists
          if (session.user.state !== 'active') {
            return next()
          }
          c.set('user', {
            id: session.user.id,
            email: session.user.email,
            name: session.user.name || session.user.email,
            displayName: session.user.displayName ?? null,
            sysadmin: session.user.role === 'sysadmin',
            authMethod: 'session',
            sessionId: session.session.id,
          })
          return next()
        }
      } catch (err) {
        c.get('logger').warn({ err }, 'Invalid session')
      }
    }

    // 2. Check for API token in Authorization header, then X-KUKAN-API-Key
    const authHeader = c.req.header('Authorization')
    const rawToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : c.req.header('X-KUKAN-API-Key')
    if (rawToken) await authenticateToken(c, rawToken)

    await next()
  }
}

/**
 * The token forms CKAN clients send, for the CKAN-compatible API: the bare
 * token in `Authorization` (ckanapi) or `X-CKAN-API-Key`. Runs after
 * {@link optionalAuth}, so only a request it left signed out is read again.
 *
 * Bare means no scheme: a site behind basic auth has `Authorization: Basic …`
 * on every request, and its CKAN clients send the token in `X-CKAN-API-Key`.
 */
export function ckanTokenAuth() {
  return async (c: Context, next: Next) => {
    if (!c.get('user')) {
      const header = c.req.header('Authorization')?.trim()
      const rawToken =
        header && !/\s/.test(header) ? header : c.req.header('X-CKAN-API-Key') || undefined
      if (rawToken) await authenticateToken(c, rawToken)
    }
    await next()
  }
}

/**
 * Refuses a request signed in with an API token, for what must stay with a
 * session: anything a leaked token could use to outlive its own expiry and
 * revocation (tokens, accounts, opening registration), and the catalog wipe.
 * The catalog's own operations, purges included, are what a token is for and
 * stay within its owner's role, as any of the owner's requests do.
 */
export function refuseApiToken(detail: string): MiddlewareHandler {
  return async (c, next) => {
    if (c.get('user')?.authMethod === 'token') throw new ForbiddenError(detail)
    await next()
  }
}

/**
 * For what a leaked token must not do: user management, the catalog wipe, the
 * IdP. The dashboard calls these with a session.
 */
export const sessionOnly = refuseApiToken(
  'This operation is available only from a signed-in session'
)

/**
 * Required authentication - returns 401 if not authenticated
 */
export function requireAuth(auth: Auth) {
  return async (c: Context, next: Next) => {
    await optionalAuth(auth)(c, async () => {
      const user = c.get('user')
      if (!user) {
        throw new UnauthorizedError()
      }
      await next()
    })
  }
}

/**
 * Require sysadmin role
 */
export function requireSysadmin(auth: Auth) {
  return async (c: Context, next: Next) => {
    await requireAuth(auth)(c, async () => {
      const user = c.get('user')
      if (!user?.sysadmin) {
        throw new SysadminRequiredError('Sysadmin role required')
      }
      await next()
    })
  }
}
