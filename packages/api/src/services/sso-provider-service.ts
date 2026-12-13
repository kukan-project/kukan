/**
 * The site's OIDC IdP (ADR-076 §1): one `sso_provider` row, written here from
 * the admin screens in the SSO plugin's own shape. The plugin reads the row at
 * every sign-in; its endpoints that would write it are blocked
 * (auth-surface.ts), since they let only the registering user change a
 * provider.
 */

import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { computeDiscoveryUrl, discoverOIDCConfig, DiscoveryError } from '@better-auth/sso'
import { account, ssoProvider, type Database, type Transaction } from '@kukan/db'
import { createCache, ValidationError } from '@kukan/shared'
import { SYSTEM_SETTING_CACHE_TTL_MS } from '../config'
import { writeAudit, type AuditActor } from './audit'

const DEFAULT_SCOPES = ['openid', 'email', 'profile']

const httpUrl = z.url({ protocol: /^https?$/ })

export const ssoProviderInputSchema = z.object({
  issuer: httpUrl,
  clientId: z.string().trim().min(1).max(500),
  /** Required when there is no saved secret to keep: a new IdP or a new app registration */
  clientSecret: z.string().min(1).max(2000).optional(),
  label: z.string().trim().min(1).max(100),
  scopes: z
    .array(z.string().regex(/^\S+$/))
    .min(1)
    .max(30)
    .refine((scopes) => scopes.includes('openid'), { message: 'The scopes must include openid' })
    .default(DEFAULT_SCOPES),
  emailClaim: z.string().trim().min(1).max(200).default('email'),
  /** Off by default: on once the IdP has the redirect URI (ADR-076 §1) */
  enabled: z.boolean().default(false),
  /** Password sign-in for sysadmins only, while SSO is on (ADR-076 §8) */
  passwordSysadminOnly: z.boolean().default(false),
  /**
   * Read the claims from the discovered UserInfo endpoint rather than the ID
   * token (ADR-076 §2). Off by default: the plugin reads only one of the two,
   * and claims such as Entra ID's groups are in the ID token alone. Entered
   * endpoints decide by whether a UserInfo endpoint was entered.
   */
  claimsFromUserInfo: z.boolean().default(false),
  /**
   * Email domains whose IdP-verified addresses sign in to the local user with
   * that email (ADR-076 §4). Empty: nobody is linked by email.
   */
  linkDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)
    )
    .max(50)
    .default([]),
  /** For an IdP discovery cannot reach (ADR-076 §2); null runs discovery */
  endpoints: z
    .object({
      authorization: httpUrl,
      token: httpUrl,
      jwks: httpUrl,
      userInfo: httpUrl.optional(),
    })
    .nullable()
    .default(null),
})
export type SsoProviderInput = z.input<typeof ssoProviderInputSchema>

/** What the plugin parses from `oidc_config` (its own register endpoint writes the same keys) */
interface OidcConfig {
  issuer: string
  clientId: string
  clientSecret: string
  authorizationEndpoint: string
  tokenEndpoint: string
  tokenEndpointAuthentication: 'client_secret_basic' | 'client_secret_post'
  jwksEndpoint: string
  userInfoEndpoint?: string
  discoveryEndpoint: string
  pkce: boolean
  scopes: string[]
  mapping: { email: string }
  overrideUserInfo: boolean
  /** Set when the endpoints were entered rather than discovered (ADR-076 §2) */
  skipDiscovery?: boolean
}

interface StoredProvider {
  id: string
  providerId: string
  label: string
  enabled: boolean
  passwordSysadminOnly: boolean
  linkDomains: string[]
  config: OidcConfig
}

/** The settings as the admin screen shows them: never the secret */
export interface SsoProviderView {
  providerId: string
  issuer: string
  clientId: string
  label: string
  /** Saving does not turn SSO on; the sysadmin does (ADR-076 §1) */
  enabled: boolean
  passwordSysadminOnly: boolean
  linkDomains: string[]
  scopes: string[]
  emailClaim: string
  /** Whether the claims are read from UserInfo rather than the ID token */
  claimsFromUserInfo: boolean
  /** Shown after saving, discovered or not, for the sysadmin to check (ADR-076 §1) */
  endpoints: { authorization: string; token: string; jwks: string; userInfo?: string }
  /** Entered in the screen rather than discovered (ADR-076 §2) */
  endpointsEntered: boolean
}

/** What the sign-in needs to link a user (ADR-076 §4) */
export interface SsoLinking {
  providerId: string
  linkDomains: string[]
}

/**
 * @param db The app's `authAwareDb`, so the SSO sign-in reads the IdP on its
 *   transaction's connection
 */
export class SsoProviderService {
  /** { value } wrapper so "no IdP" is cached too */
  private cache = createCache({ max: 1, ttlMs: SYSTEM_SETTING_CACHE_TTL_MS })

  constructor(private db: Database) {}

  private async current(): Promise<StoredProvider | null> {
    const cached = this.cache.get('provider') as { value: StoredProvider | null } | undefined
    if (cached) return cached.value
    // One row per site; the oldest wins should a second ever appear
    const [row] = await this.db
      .select()
      .from(ssoProvider)
      .orderBy(asc(ssoProvider.created))
      .limit(1)
    const value = row?.oidcConfig ? toStored(row) : null
    this.cache.set('provider', { value })
    return value
  }

  /** The sign-in screen's button, or null when the site has no IdP turned on */
  async signIn(): Promise<{ providerId: string; label: string } | null> {
    const provider = await this.current()
    return provider?.enabled ? { providerId: provider.providerId, label: provider.label } : null
  }

  /** How the site lets people sign in now, for the admin user list's filter */
  async signInRules(): Promise<{
    ssoProviderId: string | null
    passwordSysadminOnly: boolean
  }> {
    const provider = await this.current()
    return {
      ssoProviderId: provider?.providerId ?? null,
      passwordSysadminOnly: !!provider?.enabled && provider.passwordSysadminOnly,
    }
  }

  /** What an SSO sign-in may be linked by (ADR-076 §4), or null without an IdP */
  async linking(): Promise<SsoLinking | null> {
    const provider = await this.current()
    return provider && { providerId: provider.providerId, linkDomains: provider.linkDomains }
  }

  /**
   * Whether password sign-in is for sysadmins only now (ADR-076 §8): only
   * while SSO is on, whatever was saved, so turning SSO off or deleting it
   * lets everyone back in.
   */
  async passwordSysadminOnly(): Promise<boolean> {
    const provider = await this.current()
    return !!provider?.enabled && provider.passwordSysadminOnly
  }

  /**
   * Origins the plugin may fetch from at a non-public address (ADR-076 §2):
   * only what the sysadmin entered, the issuer and any endpoints typed in. An
   * origin only discovery named still has to be public, so a wrong or
   * tampered discovery document cannot point KUKAN at an internal service.
   */
  async origins(): Promise<string[]> {
    const provider = await this.current()
    if (!provider) return []
    const { config } = provider
    const entered = config.skipDiscovery
      ? [
          config.authorizationEndpoint,
          config.tokenEndpoint,
          config.jwksEndpoint,
          config.userInfoEndpoint,
        ]
      : []
    const urls = [config.issuer, ...entered]
    return [
      ...new Set(urls.filter((url): url is string => !!url).map((url) => new URL(url).origin)),
    ]
  }

  async get(): Promise<SsoProviderView | null> {
    const provider = await this.current()
    return provider && toView(provider)
  }

  /**
   * Save the IdP. A new issuer or client ID is a new app registration, so it
   * gets a new provider ID and the old one's links go with its row (ADR-076
   * §1): accounts are keyed by (provider ID, sub), and `account` has no
   * foreign key to the row, so they are deleted here explicitly.
   */
  async save(raw: SsoProviderInput, actor: AuditActor): Promise<SsoProviderView> {
    const input = ssoProviderInputSchema.parse(raw)
    this.cache.clear()
    const existing = await this.current()
    const sameRegistration =
      !!existing &&
      existing.config.issuer === input.issuer &&
      existing.config.clientId === input.clientId
    const clientSecret =
      input.clientSecret ?? (sameRegistration ? existing.config.clientSecret : null)
    if (!clientSecret) throw new ValidationError('A client secret is required for a new IdP')

    const endpoints = await resolveEndpoints(input, sameRegistration ? existing.config : null)
    if (!input.endpoints && !input.claimsFromUserInfo) delete endpoints.userInfoEndpoint
    const config: OidcConfig = {
      ...endpoints,
      issuer: input.issuer,
      clientId: input.clientId,
      clientSecret,
      pkce: true,
      scopes: input.scopes,
      mapping: { email: input.emailClaim },
      overrideUserInfo: false,
      ...(input.endpoints && { skipDiscovery: true }),
    }
    const row = {
      issuer: input.issuer,
      oidcConfig: JSON.stringify(config),
      label: input.label,
      enabled: input.enabled,
      passwordSysadminOnly: input.passwordSysadminOnly,
      linkDomains: [...new Set(input.linkDomains)],
      // Required by the plugin's table; used only to route a sign-in that names
      // an email instead of a provider, which KUKAN never makes
      domain: new URL(input.issuer).hostname,
      updated: new Date(),
    }

    const saved = await this.db.transaction(async (tx) => {
      if (sameRegistration) {
        await tx.update(ssoProvider).set(row).where(eq(ssoProvider.id, existing.id))
        await writeAudit(tx, actor, {
          entityType: 'sso_provider',
          entityId: existing.id,
          action: 'update',
          changes: { ...auditFields(input), providerId: existing.providerId },
        })
        return { id: existing.id, providerId: existing.providerId }
      }
      const created = { id: randomUUID(), providerId: `oidc-${randomUUID()}` }
      await tx.insert(ssoProvider).values({ ...row, ...created })
      const unlinked = existing ? await dropProvider(tx, existing) : 0
      await writeAudit(tx, actor, {
        entityType: 'sso_provider',
        entityId: created.id,
        action: 'create',
        changes: {
          ...auditFields(input),
          providerId: created.providerId,
          ...(existing && { replacedProviderId: existing.providerId, unlinkedAccounts: unlinked }),
        },
      })
      return created
    })

    this.cache.clear()
    return toView({ ...saved, ...row, config })
  }

  /** Delete the IdP. The links go too, as with a new app registration. */
  async remove(actor: AuditActor): Promise<boolean> {
    this.cache.clear()
    const existing = await this.current()
    if (!existing) return false
    await this.db.transaction(async (tx) => {
      const unlinked = await dropProvider(tx, existing)
      await writeAudit(tx, actor, {
        entityType: 'sso_provider',
        entityId: existing.id,
        action: 'delete',
        changes: {
          providerId: existing.providerId,
          issuer: existing.config.issuer,
          unlinkedAccounts: unlinked,
        },
      })
    })
    this.cache.clear()
    return true
  }
}

/**
 * Delete a provider row and its links, returning how many links went. Its
 * accounts are deleted by name: `account` has no foreign key to the row.
 */
async function dropProvider(tx: Transaction, provider: StoredProvider): Promise<number> {
  const unlinked = await tx
    .delete(account)
    .where(eq(account.providerId, provider.providerId))
    .returning({ id: account.id })
  await tx.delete(ssoProvider).where(eq(ssoProvider.id, provider.id))
  return unlinked.length
}

/**
 * The endpoints as entered, or from the issuer's discovery document. Every
 * URL passes the check here: the issuer is the sysadmin's to choose, and a new
 * IdP is not in `trustedOrigins` yet. What discovery named on another origin
 * is checked at sign-in instead, where only entered origins are trusted
 * (ADR-076 §1). When discovery fails for the IdP already saved, its stored
 * endpoints stand in, so the IdP being down does not stop the sysadmin from
 * turning SSO off.
 */
async function resolveEndpoints(
  input: z.output<typeof ssoProviderInputSchema>,
  saved: OidcConfig | null
): Promise<
  Pick<
    OidcConfig,
    | 'authorizationEndpoint'
    | 'tokenEndpoint'
    | 'tokenEndpointAuthentication'
    | 'jwksEndpoint'
    | 'userInfoEndpoint'
    | 'discoveryEndpoint'
  >
> {
  const discoveryEndpoint = computeDiscoveryUrl(input.issuer)
  if (input.endpoints) {
    return {
      authorizationEndpoint: input.endpoints.authorization,
      tokenEndpoint: input.endpoints.token,
      tokenEndpointAuthentication: 'client_secret_basic',
      jwksEndpoint: input.endpoints.jwks,
      userInfoEndpoint: input.endpoints.userInfo,
      discoveryEndpoint,
    }
  }
  try {
    const found = await discoverOIDCConfig({ issuer: input.issuer, isTrustedOrigin: () => true })
    return {
      authorizationEndpoint: found.authorizationEndpoint,
      tokenEndpoint: found.tokenEndpoint,
      tokenEndpointAuthentication:
        found.tokenEndpointAuthentication === 'client_secret_post'
          ? 'client_secret_post'
          : 'client_secret_basic',
      jwksEndpoint: found.jwksEndpoint,
      userInfoEndpoint: found.userInfoEndpoint,
      discoveryEndpoint: found.discoveryEndpoint,
    }
  } catch (error) {
    if (error instanceof DiscoveryError) {
      if (saved && !saved.skipDiscovery) {
        return {
          authorizationEndpoint: saved.authorizationEndpoint,
          tokenEndpoint: saved.tokenEndpoint,
          tokenEndpointAuthentication: saved.tokenEndpointAuthentication,
          jwksEndpoint: saved.jwksEndpoint,
          userInfoEndpoint: saved.userInfoEndpoint,
          discoveryEndpoint: saved.discoveryEndpoint,
        }
      }
      throw new ValidationError(`Discovery failed (${error.code}): ${error.message}`)
    }
    throw error
  }
}

function toStored(row: typeof ssoProvider.$inferSelect): StoredProvider {
  return {
    id: row.id,
    providerId: row.providerId,
    label: row.label,
    enabled: row.enabled,
    passwordSysadminOnly: row.passwordSysadminOnly,
    linkDomains: row.linkDomains,
    config: JSON.parse(row.oidcConfig!) as OidcConfig,
  }
}

function toView(provider: StoredProvider): SsoProviderView {
  const { config } = provider
  return {
    providerId: provider.providerId,
    issuer: config.issuer,
    clientId: config.clientId,
    label: provider.label,
    enabled: provider.enabled,
    passwordSysadminOnly: provider.passwordSysadminOnly,
    linkDomains: provider.linkDomains,
    scopes: config.scopes,
    emailClaim: config.mapping.email,
    claimsFromUserInfo: !!config.userInfoEndpoint,
    endpoints: {
      authorization: config.authorizationEndpoint,
      token: config.tokenEndpoint,
      jwks: config.jwksEndpoint,
      ...(config.userInfoEndpoint && { userInfo: config.userInfoEndpoint }),
    },
    endpointsEntered: !!config.skipDiscovery,
  }
}

/** What the audit log keeps: the settings, never the secret, only that one was given */
function auditFields(input: z.output<typeof ssoProviderInputSchema>) {
  return {
    issuer: input.issuer,
    clientId: input.clientId,
    label: input.label,
    enabled: input.enabled,
    passwordSysadminOnly: input.passwordSysadminOnly,
    linkDomains: input.linkDomains,
    scopes: input.scopes,
    emailClaim: input.emailClaim,
    claimsFromUserInfo: input.claimsFromUserInfo,
    endpoints: input.endpoints,
    clientSecretChanged: input.clientSecret !== undefined,
  }
}
