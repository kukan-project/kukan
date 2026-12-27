/**
 * KUKAN Better Auth Configuration
 */

import { betterAuth, generateId } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthMiddleware } from 'better-auth/api'
import { admin } from 'better-auth/plugins'
import { adminAc } from 'better-auth/plugins/admin/access'
import type { Database } from '@kukan/db'
import { PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH, trustedOrigins, type Env } from '@kukan/shared'
import { checkPasswordPolicy } from './password-policy'
import { checkSignUp, claimSignUp, SIGN_UP_PATH } from './sign-up'
import { inactiveUser } from './inactive-user'
import { SsoProviderService } from '../services/sso-provider-service'
import { SsoLinkService } from '../services/sso-link-service'
import { adapterDatabase, authAwareDb, idpVerifiedInTransaction } from './auth-transaction'
import { writeAudit } from '../services/audit'
import { auditPasswordChange } from './password-change'
import { PASSWORD_SIGN_IN_PATH, refusePasswordForNonSysadmins } from './password-sign-in'
import { recordFailedSignIn, recordSignIn, recordSignOut } from './sign-in-log'
import { withRefusalNotes } from './sign-in-refusal'
import {
  refuseSsoDuringBootstrap,
  refuseSsoWhileOff,
  SSO_CALLBACK_PATH,
  SSO_PATHS,
  ssoPlugin,
  ssoUserName,
} from './sso'

// Better Auth's default base path, which KUKAN mounts at (app.ts)
const SSO_TRUSTING_PATHS = new Set(SSO_PATHS.map((path) => `/api/auth${path}`))

/**
 * Sign-ins per client address, counted for each method (password, SSO) apart:
 * only the password one is a guess. Better Auth's default of three in ten
 * seconds turns people away where an office shares one address. The window
 * stays short because Better Auth (1.7) resets a count only once a whole
 * window passes with no request, so a longer one would let a steady stream of
 * sign-ins pile up; the password strength rule, and on AWS the WAF, still
 * slow guessing.
 */
export const SIGN_IN_RATE_LIMIT = { window: 10, max: 10 }

export function createAuth(
  db: Database,
  clientIpHeader: Env['CLIENT_IP_HEADER'],
  ssoProviders: SsoProviderService = new SsoProviderService(authAwareDb(db))
) {
  const staticOrigins = [
    ...trustedOrigins(process.env.TRUSTED_ORIGINS),
    // Auto-trust Vercel preview URLs (*.vercel.app)
    ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL}`] : []),
  ]
  // For the hooks that run inside the adapter's transactions
  const txDb = authAwareDb(db)
  const auth = betterAuth({
    database: drizzleAdapter(adapterDatabase(db), {
      provider: 'pg',
      // The SSO plugin's resolveUser runs only inside a real transaction (ADR-076 §3)
      transaction: true,
    }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      // Stated rather than left to the default, because the strength hook skips
      // anything longer and relies on this check to refuse it
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === SIGN_UP_PATH) await checkSignUp(db, ctx.body)
        await checkPasswordPolicy(ctx)
        if (SSO_PATHS.includes(ctx.path)) await refuseSsoWhileOff(ssoProviders)
        if (ctx.path === PASSWORD_SIGN_IN_PATH) {
          return refusePasswordForNonSysadmins(db, ssoProviders, ctx.body)
        }
        return undefined
      }),
      after: createAuthMiddleware(async (ctx) => {
        await recordFailedSignIn(db, ctx)
        await auditPasswordChange(db, ctx)
      }),
    },
    user: {
      additionalFields: {
        // Better Auth drops columns it was not told about, so a displayName
        // handed to createUser never reached the row without this. `input:
        // false` keeps the declaration from also opening /api/auth/update-user,
        // where any signed-in user could otherwise name themselves anything;
        // KUKAN's own admin API decides who may set it. Server-side creation is
        // unaffected.
        displayName: { type: 'string', required: false, input: false },
        // Declared so sessions carry it, for inactiveUser() and optionalAuth to
        // refuse a user no longer active; an undeclared column reads as
        // undefined. `input: false` keeps sign-up from setting it.
        state: { type: 'string', required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Each path a user is created on. The admin plugin's before hook merges
          // with priority to incoming data, so a role set here wins regardless
          // of hook execution order.
          before: async (userData, ctx) => {
            // The plugin's callback, the one path where it creates users. The
            // IdP's `name` is a display name; KUKAN's `name` is a unique slug.
            if (ctx?.path === SSO_CALLBACK_PATH) {
              await refuseSsoDuringBootstrap(txDb)
              const name = await ssoUserName(txDb, userData.email)
              return {
                data: {
                  ...userData,
                  name,
                  displayName: userData.name || null,
                  // SSO matches the address again once the link is gone (ADR-076 §4)
                  emailVerified: idpVerifiedInTransaction(userData.email),
                },
              }
            }
            if (ctx?.path === SIGN_UP_PATH) {
              await claimSignUp(txDb)
              // ADR-038 trusts the first user, their address included: SSO
              // matches it by email (ADR-076 §4)
              return { data: { ...userData, role: 'sysadmin', emailVerified: true } }
            }
            // The admin API, whose route has set the rest
            return undefined
          },
          // After the creation commits, so the row is there to refer to. A user
          // the admin API creates is audited by its route, under who did it.
          after: async ({ id }, ctx) => {
            const audit = (authMethod: 'sso' | 'session', changes: Record<string, unknown>) =>
              writeAudit(
                db,
                { id, authMethod },
                { entityType: 'user', action: 'create', changes: { userId: id, ...changes } }
              )
            if (ctx?.path === SSO_CALLBACK_PATH) await audit('sso', { role: 'user', sso: true })
            if (ctx?.path === SIGN_UP_PATH) {
              await audit('session', { role: 'sysadmin', bootstrap: true })
            }
          },
        },
      },
      // After the commit, as above; a refused sign-in rolls back and is no session
      session: {
        create: { after: (created, ctx) => recordSignIn(db, created, ctx) },
        delete: { after: (deleted, ctx) => recordSignOut(db, deleted, ctx) },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    // The IdP's origins only where the plugin checks (sign-in) and fetches
    // (callback) the token, keys and user info: the same list also decides
    // redirect targets and the Origin check elsewhere (ADR-076 §2)
    trustedOrigins: async (request) =>
      request && SSO_TRUSTING_PATHS.has(new URL(request.url).pathname)
        ? [...staticOrigins, ...(await ssoProviders.origins())]
        : staticOrigins,
    rateLimit: {
      enabled: true,
      // Process memory would give each web task (or Web Functions environment)
      // its own count, multiplying the limit by however many are running
      storage: 'database',
      customRules: { '/sign-in/*': SIGN_IN_RATE_LIMIT },
    },
    advanced: {
      // EDGE_CLIENT_IP_HEADER (@kukan/shared) behind CloudFront
      ipAddress: { ipAddressHeaders: [clientIpHeader] },
      database: {
        // verification.id is a uuid column, unlike the other auth tables. Nothing
        // wrote to it until the SSO plugin kept its OAuth state there.
        generateId: ({ model, size }) =>
          model === 'verification' ? crypto.randomUUID() : generateId(size),
      },
    },
    plugins: [
      // Used for its schema fields (role/banned) and defaultRole only; the
      // plugin's HTTP endpoints are blocked by the authSurface middleware,
      // which says why.
      admin({
        defaultRole: 'user',
        adminRoles: ['sysadmin'],
        roles: {
          sysadmin: adminAc,
        },
      }),
      inactiveUser(),
      ssoPlugin(new SsoLinkService(txDb, ssoProviders, db)),
    ],
  })
  // Assigned, not spread into a new object, whose type tsc could not name
  const { handler } = auth
  auth.handler = (request) => withRefusalNotes(() => handler(request))
  return auth
}

export type Auth = ReturnType<typeof createAuth>
