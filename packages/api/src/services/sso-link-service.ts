/**
 * Which local user an SSO sign-in is (ADR-076 §4): the plugin's `resolveUser`
 * asks at every sign-in, and sysadmins reserve and unlink from the user list.
 *
 * `resolve` runs inside the plugin's sign-in transaction and is given a
 * database that queries through it (auth-transaction.ts): a consumed
 * reservation and the access it ends roll back with a sign-in that fails.
 */

import { and, eq, gt, lte, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { SSOUserResolution, SSOUserResolutionInput } from '@better-auth/sso'
import {
  account,
  ssoLinkRefusal,
  ssoLinkReservation,
  user,
  type Database,
  type Transaction,
} from '@kukan/db'
import { ConflictError, NotFoundError, ValidationError } from '@kukan/shared'
import { noteIdpVerifiedEmail } from '../auth/auth-transaction'
import { USER_INACTIVE } from '../auth/inactive-user'
import { writeAudit, type AuditActor } from './audit'
import type { SsoLinking, SsoProviderService } from './sso-provider-service'
import { revokeAccess } from './user-service'

/** How long a reservation waits for its sign-in */
const SSO_RESERVATION_TTL_MS = 14 * 24 * 60 * 60 * 1000

const reject = (code: string, message: string): SSOUserResolution => ({
  action: 'reject',
  code,
  message,
})

// The refusal codes the sign-in page explains (`?error=<code>`)
const linkRequired = reject('SSO_LINK_REQUIRED', 'A sysadmin needs to link this account')
const inactive = reject(USER_INACTIVE, 'This account is not active')

/**
 * Why a sign-in returning the local user's email would not link to them
 * without a reservation, or null when it would: the domain must be listed,
 * and the user's own address known to be theirs, since a self-registered one
 * may be someone else's (ADR-076 §4)
 */
function emailLinkRefusal(
  linking: SsoLinking | null,
  local: { email: string; emailVerified: boolean }
): Extract<SsoRefusalReason, 'domain-not-listed' | 'local-unverified'> | null {
  if (!linking?.linkDomains.includes(local.email.split('@')[1] ?? '')) return 'domain-not-listed'
  return local.emailVerified ? null : 'local-unverified'
}

/**
 * Whether linking ends the access the user has now: an unverified address may
 * have been registered by someone else first; never a sysadmin's, who may be
 * the only one left with a password (ADR-076 §4, §8)
 */
function revokesAccess(target: { emailVerified: boolean; role: string | null }): boolean {
  return !target.emailVerified && target.role !== 'sysadmin'
}

/** Entra ID's v2.0 issuer: one tenant of the public cloud */
const ENTRA_ISSUER = /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/

/**
 * The UPN Entra ID signed into the ID token, for a user with no `email`
 * (ADR-076 §4). Its domain is one the tenant has verified, or the tenant's
 * own onmicrosoft.com; other IdPs promise nothing of what they put in `upn`.
 * A guest's (`…#EXT#@…`) is no email address and is not taken.
 */
export function entraUpn(verifiedIdTokenClaims: Record<string, unknown>): string | undefined {
  const { iss, upn } = verifiedIdTokenClaims
  if (typeof iss !== 'string' || !ENTRA_ISSUER.test(iss)) return undefined
  return z.email().safeParse(upn).data
}

/**
 * Whether the IdP vouches for `email`: `email_verified`, or Entra ID's
 * `xms_edov` (the domain's owner verified), on the `email` claim itself. Not
 * `preferred_username`, which users and admins can change (ADR-076 §4).
 */
function idpVerifiedEmail(claims: Record<string, unknown>, email: string): boolean {
  if (typeof claims.email !== 'string' || claims.email.toLowerCase() !== email) return false
  return isTrue(claims.email_verified) || isTrue(claims.xms_edov)
}

function isTrue(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1'
}

/** Why a sign-in was not linked to a local user, for the sysadmin to see (ADR-076 §7) */
type SsoRefusalReason =
  'idp-unverified' | 'domain-not-listed' | 'local-unverified' | 'linked-to-another' | 'inactive'

export class SsoLinkService {
  /**
   * @param db Inside a sign-in, its transaction (auth-transaction.ts)
   * @param refusals Outside it: a refusal rolls the sign-in back, its record must stay
   */
  constructor(
    private db: Database,
    private ssoProviders: SsoProviderService,
    private refusals: Database = db
  ) {}

  /** The plugin's `resolveUser`: link, let it create the user, or refuse */
  async resolve(input: SSOUserResolutionInput): Promise<SSOUserResolution> {
    const linking = await this.ssoProviders.linking()
    if (input.protocol !== 'oidc' || !linking) return { action: 'continue' }

    const [known] = await this.db
      .select({ state: user.state })
      .from(account)
      .innerJoin(user, eq(user.id, account.userId))
      .where(
        and(
          eq(account.providerId, input.providerId),
          eq(account.accountId, input.accountKey.accountId)
        )
      )
      .limit(1)
    if (known) {
      return known.state === 'active' ? { action: 'continue' } : inactive
    }

    const email = input.providerUser.email.toLowerCase()
    // With an `email` claim, only the IdP's word on that claim counts
    const noEmailClaim = !input.verifiedIdTokenClaims.email && !input.providerClaims.email
    const verified =
      idpVerifiedEmail(input.verifiedIdTokenClaims, email) ||
      idpVerifiedEmail(input.providerClaims, email) ||
      (noEmailClaim && entraUpn(input.verifiedIdTokenClaims)?.toLowerCase() === email)
    // For the user this sign-in creates, if it does
    if (verified) noteIdpVerifiedEmail(email)

    const [reservation] = await this.db
      .select({ userId: ssoLinkReservation.userId, createdBy: ssoLinkReservation.createdBy })
      .from(ssoLinkReservation)
      .where(and(eq(ssoLinkReservation.email, email), gt(ssoLinkReservation.expires, sql`now()`)))
      .limit(1)
    const [local] = await this.db
      .select({ id: user.id, email: user.email, emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.email, email))
      .limit(1)
    const target = reservation?.userId ?? local?.id
    // Nobody to link to: a new user (ADR-076 §5)
    if (!target) return { action: 'continue' }
    if (!verified) return this.refuse(target, 'idp-unverified')
    if (reservation) {
      // Consumed before linking, so one withdrawn meanwhile links no one; a
      // refused link rolls the consumption back
      const [consumed] = await this.db
        .delete(ssoLinkReservation)
        .where(
          and(
            eq(ssoLinkReservation.userId, reservation.userId),
            eq(ssoLinkReservation.email, email),
            gt(ssoLinkReservation.expires, sql`now()`)
          )
        )
        .returning({ id: ssoLinkReservation.id })
      if (!consumed) return linkRequired
      return this.link(reservation.userId, input.providerId, email, {
        by: 'reservation',
        reservedBy: reservation.createdBy,
      })
    }
    // No reservation, so the target is `local`
    const refusal = emailLinkRefusal(linking, local!)
    if (refusal) return this.refuse(target, refusal)
    return this.link(target, input.providerId, email, { by: 'email' })
  }

  /**
   * Refuse the sign-in and keep why against the user it was meant for, for the
   * user list to show. Outside the sign-in's transaction, which the refusal
   * rolls back; not awaited, so the write waits for a connection without
   * holding up the sign-in's own. A lost write costs only the hint.
   */
  private refuse(userId: string, reason: SsoRefusalReason): SSOUserResolution {
    const values = { userId, reason, refused: new Date() }
    void this.refusals
      .insert(ssoLinkRefusal)
      .values(values)
      .onConflictDoUpdate({ target: ssoLinkRefusal.userId, set: values })
      .catch(() => {})
    return reason === 'inactive' ? inactive : linkRequired
  }

  /**
   * Link this sign-in to an existing user. Whoever registered the address
   * before them keeps nothing: the user's password, sessions and API tokens
   * go, unless the address was verified; never a sysadmin's, who may be the
   * only one left with a password (ADR-076 §4, §8). With that access gone, the
   * address counts as verified if it is the one the IdP vouched for (`email`),
   * not merely one the reservation named. `this.db` is the sign-in's
   * transaction, so all of it rolls back with a sign-in that fails.
   */
  private async link(
    userId: string,
    providerId: string,
    email: string,
    how: Record<string, unknown>
  ): Promise<SSOUserResolution> {
    const [target] = await this.db
      .select({
        state: user.state,
        role: user.role,
        email: user.email,
        emailVerified: user.emailVerified,
      })
      .from(user)
      .where(eq(user.id, userId))
      // Not `update`: the refusal written outside this transaction references the row
      .for('no key update')
    if (target?.state !== 'active') return this.refuse(userId, 'inactive')
    // Linked already to another identity: this sign-in is someone else
    if (await this.hasLink(this.db, userId, providerId)) {
      return this.refuse(userId, 'linked-to-another')
    }

    const revoke = revokesAccess(target)
    if (revoke) {
      await this.db
        .delete(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, 'credential')))
      await revokeAccess(this.db, userId)
      if (target.email === email) {
        await this.db
          .update(user)
          .set({ emailVerified: true, updatedAt: new Date() })
          .where(eq(user.id, userId))
      }
    }
    await this.db.delete(ssoLinkRefusal).where(eq(ssoLinkRefusal.userId, userId))
    await writeAudit(
      this.db,
      { id: userId, authMethod: 'sso' },
      {
        entityType: 'user',
        action: 'sso-link',
        changes: { userId, providerId, ...how, accessRevoked: revoke },
      }
    )
    return { action: 'link', userId, profile: 'preserve' }
  }

  private async hasLink(db: Database | Transaction, userId: string, providerId: string) {
    const [link] = await db
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, providerId)))
      .limit(1)
    return !!link
  }

  /**
   * What the user list says about a user's next SSO sign-in: why it would not
   * link by email without a reservation (null: it would), whether linking ends
   * the access the user has now, and why the last one was refused, if it was
   */
  async status(userId: string) {
    const linking = await this.ssoProviders.linking()
    const [target] = await this.db
      .select({
        email: user.email,
        role: user.role,
        emailVerified: user.emailVerified,
        refused: ssoLinkRefusal.refused,
        reason: ssoLinkRefusal.reason,
      })
      .from(user)
      .leftJoin(ssoLinkRefusal, eq(ssoLinkRefusal.userId, user.id))
      .where(eq(user.id, userId))
      .limit(1)
    if (!target) throw new NotFoundError('User', userId)
    return {
      autoLinkRefusal: emailLinkRefusal(linking, target),
      revokesAccess: revokesAccess(target),
      lastRefusal: target.refused
        ? { at: target.refused, reason: target.reason as SsoRefusalReason }
        : null,
    }
  }

  /**
   * Reserve the next SSO sign-in returning `email` (lowercased by the route's
   * schema) for this user, replacing any before
   */
  async reserve(userId: string, email: string, actor: AuditActor): Promise<void> {
    const linking = await this.ssoProviders.linking()
    if (!linking) throw new ValidationError('No IdP is set up')
    await this.db.transaction(async (tx) => {
      const [target] = await tx
        .select({ state: user.state })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
      if (!target) throw new NotFoundError('User', userId)
      if (target.state !== 'active') throw new ValidationError('The user is not active')
      if (await this.hasLink(tx, userId, linking.providerId)) {
        throw new ConflictError('The user is already linked; unlink first')
      }
      // Another user's expired reservation no longer holds the address
      await tx
        .delete(ssoLinkReservation)
        .where(
          and(
            eq(ssoLinkReservation.email, email),
            ne(ssoLinkReservation.userId, userId),
            lte(ssoLinkReservation.expires, sql`now()`)
          )
        )
      const [other] = await tx
        .select({ userId: ssoLinkReservation.userId })
        .from(ssoLinkReservation)
        .where(and(eq(ssoLinkReservation.email, email), ne(ssoLinkReservation.userId, userId)))
        .limit(1)
      if (other) throw new ConflictError('Another user has a reservation for this email')
      const expires = new Date(Date.now() + SSO_RESERVATION_TTL_MS)
      const values = { userId, email, expires, createdBy: actor.id, updated: new Date() }
      await tx
        .insert(ssoLinkReservation)
        .values(values)
        .onConflictDoUpdate({ target: ssoLinkReservation.userId, set: values })
      await writeAudit(tx, actor, {
        entityType: 'user',
        action: 'sso-reserve',
        changes: { userId, email, expires: expires.toISOString() },
      })
    })
  }

  /** Withdraw the user's reservation */
  async cancelReservation(userId: string, actor: AuditActor): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [removed] = await tx
        .delete(ssoLinkReservation)
        .where(eq(ssoLinkReservation.userId, userId))
        .returning({ email: ssoLinkReservation.email })
      if (!removed) return false
      await writeAudit(tx, actor, {
        entityType: 'user',
        action: 'sso-reserve-cancel',
        changes: { userId, email: removed.email },
      })
      return true
    })
  }

  /**
   * Undo a wrong link (ADR-076 §4): the user's link to the IdP goes, and so do
   * their sessions and API tokens, which whoever signed in by mistake may hold.
   * The user, their memberships and their password stay.
   */
  async unlink(userId: string, actor: AuditActor): Promise<boolean> {
    const linking = await this.ssoProviders.linking()
    if (!linking) return false
    return this.db.transaction(async (tx) => {
      const removed = await tx
        .delete(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, linking.providerId)))
        .returning({ id: account.id })
      if (removed.length === 0) return false
      await revokeAccess(tx, userId)
      await writeAudit(tx, actor, {
        entityType: 'user',
        action: 'sso-unlink',
        changes: { userId, providerId: linking.providerId },
      })
      return true
    })
  }
}
