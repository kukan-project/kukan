/**
 * KUKAN Better Auth Configuration
 */

import { sql } from 'drizzle-orm'
import { betterAuth, generateId } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { admin } from 'better-auth/plugins'
import { adminAc } from 'better-auth/plugins/admin/access'
import type { Database } from '@kukan/db'
import { auditLog } from '@kukan/db'
import { PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH, trustedOrigins, type Env } from '@kukan/shared'
import { claimBootstrapPromotion } from '../services/bootstrap'
import { checkPasswordPolicy } from './password-policy'
import { enforceSignUpName, refuseTakenName } from './sign-up-name'
import { inactiveUser } from './inactive-user'
import { SsoProviderService } from '../services/sso-provider-service'
import { SsoLinkService } from '../services/sso-link-service'
import { adapterDatabase, authAwareDb, idpVerifiedInTransaction } from './auth-transaction'
import { writeAudit } from '../services/audit'
import { dropSessionWithoutPassword, refusePasswordForNonSysadmins } from './password-sign-in'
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
  // Links the before-hook promotion decision to the after-hook audit write.
  // Safe as a closure flag: bootstrap promotes at most one user per process.
  let bootstrapPromotion = false
  // For the hooks that run inside the adapter's transactions
  const txDb = authAwareDb(db)
  return betterAuth({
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
        enforceSignUpName(ctx.path, ctx.body)
        await checkPasswordPolicy(ctx)
        await refuseSsoWhileOff(ssoProviders, ctx.path)
        return refusePasswordForNonSysadmins(db, ssoProviders, ctx.path, ctx.body)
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
          // First sign-up on an empty user table becomes sysadmin (ADR-038);
          // the claim's unique key makes this race-safe under concurrent
          // sign-ups. The admin plugin's before hook merges with priority to
          // incoming data, so this wins regardless of hook execution order.
          before: async (userData, ctx) => {
            // The IdP's `name` is a display name; KUKAN's `name` is a unique
            // slug. No bootstrap claim: SSO never makes the first sysadmin.
            // The plugin's callback, the one path where it creates users
            if (ctx?.path === SSO_CALLBACK_PATH) {
              await refuseSsoDuringBootstrap(txDb)
              const name = await ssoUserName(txDb, userData.email)
              // An address the IdP vouched for, not one a self-registrant chose:
              // SSO matches it by email again once the link is gone (ADR-076 §4)
              return {
                data: {
                  ...userData,
                  name,
                  displayName: userData.name || null,
                  emailVerified: idpVerifiedInTransaction(userData.email),
                },
              }
            }
            // Ahead of the claim: a refused creation must not hold it until it goes stale
            await refuseTakenName(txDb, userData.name)
            const claim = await claimBootstrapPromotion(txDb)
            if (claim === 'claimed') {
              bootstrapPromotion = true
              // ADR-038 trusts the first registrant, their address included:
              // SSO matches it by email (ADR-076 §4)
              return { data: { ...userData, role: 'sysadmin', emailVerified: true } }
            }
            // While a fresh claim is in flight, creating this user would end
            // bootstrap without a sysadmin if the claim holder died mid-creation.
            // Reject; the claim completes or goes stale within a minute.
            if (claim === 'in-progress') {
              throw new APIError('CONFLICT', {
                message: 'Initial setup is in progress. Please retry in a minute.',
              })
            }
            return undefined
          },
          after: async (createdUser, ctx) => {
            if (ctx?.path === SSO_CALLBACK_PATH) {
              // After the sign-in's transaction commits, so the row is there to refer to
              await writeAudit(
                db,
                { id: createdUser.id, authMethod: 'sso' },
                {
                  entityType: 'user',
                  action: 'create',
                  changes: { userId: createdUser.id, role: 'user', sso: true },
                }
              )
              return
            }
            // The role check keeps a concurrent non-promoted creation from
            // consuming the flag before the promoted user's hook runs
            if (!bootstrapPromotion || createdUser.role !== 'sysadmin') return
            bootstrapPromotion = false
            // entityId is uuid; Better Auth user IDs are text, so store in changes instead
            await db.insert(auditLog).values({
              entityType: 'user',
              entityId: sql`gen_random_uuid()`,
              action: 'create',
              userId: createdUser.id,
              changes: { userId: createdUser.id, role: 'sysadmin', bootstrap: true },
            })
          },
        },
      },
      session: {
        create: {
          after: async (created, ctx) => dropSessionWithoutPassword(db, ctx?.path, created),
        },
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
}

export type Auth = ReturnType<typeof createAuth>
