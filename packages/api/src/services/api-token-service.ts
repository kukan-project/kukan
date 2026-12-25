/**
 * KUKAN API Token Service
 * Create, list, revoke, and validate API tokens
 */

import { randomBytes, createHash } from 'node:crypto'
import { eq, and } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { apiToken, session, user } from '@kukan/db'
import { NotFoundError, UnauthorizedError, isUuid } from '@kukan/shared'
import { writeAudit, type AuditActor } from './audit'

const TOKEN_PREFIX = 'kukan_'
const TOKEN_BYTES = 32

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString('hex')
}

export interface CreateApiTokenInput {
  name?: string
  expiresAt?: Date
}

/** How far `last_used` may lag; the screens show the date */
const LAST_USED_STEP_MS = 60_000

export class ApiTokenService {
  constructor(private db: Database) {}

  /**
   * Create a new API token for a user.
   * Returns the raw token (only shown once) and the token metadata.
   *
   * `sessionId` is the session the request was authenticated with, which may
   * have been revoked since. Locking its row makes a later revocation wait and
   * then delete this token too.
   */
  async create(actor: AuditActor, sessionId: string, input: CreateApiTokenInput) {
    const rawToken = generateToken()
    const tokenHash = hashToken(rawToken)

    const created = await this.db.transaction(async (tx) => {
      const [live] = await tx
        .select({ id: session.id })
        .from(session)
        .where(eq(session.id, sessionId))
        .for('share')
      if (!live) throw new UnauthorizedError()

      const [row] = await tx
        .insert(apiToken)
        .values({
          userId: actor.id,
          name: input.name || null,
          tokenHash,
          expiresAt: input.expiresAt || null,
        })
        .returning()
      await writeAudit(tx, actor, {
        entityType: 'api_token',
        entityId: row.id,
        action: 'create',
        changes: { userId: actor.id, name: row.name, expiresAt: row.expiresAt },
      })
      return row
    })

    return {
      id: created.id,
      name: created.name,
      token: rawToken, // Only returned at creation time
      expiresAt: created.expiresAt,
      created: created.created,
    }
  }

  /**
   * List all active tokens for a user (without hashes).
   */
  async listByUser(userId: string) {
    const tokens = await this.db
      .select({
        id: apiToken.id,
        name: apiToken.name,
        lastUsed: apiToken.lastUsed,
        expiresAt: apiToken.expiresAt,
        created: apiToken.created,
      })
      .from(apiToken)
      .where(eq(apiToken.userId, userId))

    return tokens
  }

  /**
   * Revoke (delete) an API token.
   */
  async revoke(tokenId: string, actor: AuditActor) {
    if (!isUuid(tokenId)) throw new NotFoundError('API Token', tokenId)
    await this.db.transaction(async (tx) => {
      const [revoked] = await tx
        .delete(apiToken)
        .where(and(eq(apiToken.id, tokenId), eq(apiToken.userId, actor.id)))
        .returning({ name: apiToken.name })

      if (!revoked) {
        throw new NotFoundError('API Token', tokenId)
      }

      await writeAudit(tx, actor, {
        entityType: 'api_token',
        entityId: tokenId,
        action: 'revoke',
        changes: { userId: actor.id, name: revoked.name },
      })
    })

    return { success: true }
  }

  /**
   * Validate a raw API token. Returns the user if valid, null otherwise.
   */
  async validate(rawToken: string) {
    const tokenHash = hashToken(rawToken)

    const [result] = await this.db
      .select({
        tokenId: apiToken.id,
        userId: apiToken.userId,
        expiresAt: apiToken.expiresAt,
        email: user.email,
        name: user.name,
        displayName: user.displayName,
        role: user.role,
        state: user.state,
        banned: user.banned,
        lastUsed: apiToken.lastUsed,
      })
      .from(apiToken)
      .innerJoin(user, eq(apiToken.userId, user.id))
      .where(eq(apiToken.tokenHash, tokenHash))
      .limit(1)

    if (!result) {
      return null
    }

    // Block deleted/inactive users
    if (result.state !== 'active') {
      return null
    }

    // Block banned users (Better Auth admin plugin). Better Auth enforces bans
    // only on the session path (signIn.before hook), so without this check a
    // banned user keeps full access through any pre-existing API token. Fail
    // closed on the flag rather than honoring banExpires here: the ban_expires
    // column is an integer with an ambiguous unit, and Better Auth's session
    // path clears `banned` when a temporary ban lapses.
    if (result.banned) {
      return null
    }

    // Check expiration
    if (result.expiresAt && result.expiresAt < new Date()) {
      return null
    }

    // To the minute: a write on every request would have a client's parallel
    // calls wait for each other on the token's row
    if (!result.lastUsed || Date.now() - result.lastUsed.getTime() > LAST_USED_STEP_MS) {
      await this.db
        .update(apiToken)
        .set({ lastUsed: new Date() })
        .where(eq(apiToken.id, result.tokenId))
    }

    return {
      id: result.userId,
      email: result.email,
      name: result.name,
      displayName: result.displayName,
      sysadmin: result.role === 'sysadmin',
    }
  }
}
