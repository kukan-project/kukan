/**
 * The record of sign-ins, failed sign-ins and sign-outs (ADR-084). Written from
 * Better Auth's hooks, so every way in passes through here; requests the rate
 * limit stops never reach a hook and are not recorded.
 */

import type { BetterAuthOptions } from 'better-auth'
import { getIP, isAPIError } from 'better-auth/api'
import { eq } from 'drizzle-orm'
import { signInLog, user, type Database } from '@kukan/db'
import { USER_INACTIVE } from './inactive-user'
import { PASSWORD_SIGN_IN_PATH } from './password-sign-in'
import { notedRefusal, type Refusal } from './sign-in-refusal'
import { SIGN_UP_PATH } from './sign-up'
import { SSO_CALLBACK_PATH } from './sso'

const SIGN_OUT_PATH = '/sign-out'

/** Longer than any browser's; the header is the client's to fill */
const USER_AGENT_MAX_LENGTH = 512

/** What the hooks are given, as far as it is read here */
interface HookContext {
  path?: string
  headers?: Headers
  body?: unknown
  context: {
    returned?: unknown
    options: BetterAuthOptions
    logger: { error: (message: string, ...args: unknown[]) => void }
  }
}

type Entry = Pick<typeof signInLog.$inferInsert, 'event' | 'method' | 'reason' | 'userId'>

/** Sign-in goes on when the record cannot be written (ADR-084 §4) */
async function record(
  db: Database,
  ctx: HookContext,
  entry: Entry | Promise<Entry>
): Promise<void> {
  try {
    await db.insert(signInLog).values({
      ...(await entry),
      ipAddress: (ctx.headers && getIP(ctx.headers, ctx.context.options)) || null,
      userAgent: ctx.headers?.get('user-agent')?.slice(0, USER_AGENT_MAX_LENGTH) || null,
    })
  } catch (err) {
    // The driver's error: Drizzle's own carries the query's parameters, the address typed among them
    const cause = err instanceof Error ? (err.cause ?? err.name) : err
    ctx.context.logger.error('Could not record a sign-in event', cause)
  }
}

/** After a session is created: a sign-in, unless something else re-created it (a password change) */
export async function recordSignIn(
  db: Database,
  { userId }: { userId: string },
  ctx: HookContext | null
): Promise<void> {
  const method =
    ctx?.path === SSO_CALLBACK_PATH
      ? 'sso'
      : ctx?.path === PASSWORD_SIGN_IN_PATH || ctx?.path === SIGN_UP_PATH
        ? 'password'
        : undefined
  if (ctx && method) await record(db, ctx, { event: 'sign-in', method, userId })
}

/** After a session is deleted: a sign-out, if its user asked for it while it was live */
export async function recordSignOut(
  db: Database,
  { userId, expiresAt }: { userId: string; expiresAt: Date },
  ctx: HookContext | null
): Promise<void> {
  if (ctx?.path !== SIGN_OUT_PATH || expiresAt <= new Date()) return
  await record(db, ctx, { event: 'sign-out', userId })
}

/** After any request: a failed sign-in, if it was one */
export async function recordFailedSignIn(db: Database, ctx: HookContext): Promise<void> {
  const refusal = notedRefusal()
  if (ctx.path === SSO_CALLBACK_PATH) {
    if (refusal) {
      await record(db, ctx, { event: 'sign-in-failed', method: 'sso', ...refusal })
    }
    return
  }
  if (ctx.path !== PASSWORD_SIGN_IN_PATH) return

  // Not a malformed request, nor the server's own failure
  const code = isAPIError(ctx.context.returned) ? ctx.context.returned.body?.code : undefined
  if (code !== 'INVALID_EMAIL_OR_PASSWORD' && code !== USER_INACTIVE) return
  const failure = async (): Promise<Entry> => {
    // Looked up even when already noted, so that the time taken does not tell a sysadmin's address
    const found = await passwordRefusal(db, ctx.body, code)
    return { event: 'sign-in-failed', method: 'password', ...(refusal ?? found) }
  }
  await record(db, ctx, failure())
}

/**
 * The address itself is not kept when it is nobody's: people type a password
 * into that field (ADR-084 §3).
 */
async function passwordRefusal(db: Database, body: unknown, code: string): Promise<Refusal> {
  const { email } = body as { email: string }
  const [found] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email.toLowerCase()))
    .limit(1)
  if (!found) return { userId: null, reason: 'unknown-user' }
  return { userId: found.id, reason: code === USER_INACTIVE ? 'inactive' : 'wrong-password' }
}
