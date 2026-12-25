/**
 * Sign-in through the site's OIDC IdP (ADR-076).
 *
 * The IdP is a row KUKAN writes from the admin screens
 * (services/sso-provider-service.ts); the plugin reads it at every sign-in.
 * Its endpoints that would register one are blocked in auth-surface.ts.
 */

import { sso } from '@better-auth/sso'
import { APIError } from 'better-auth/api'
import type { Database } from '@kukan/db'
import { PACKAGE_NAME_MAX_LENGTH, PACKAGE_NAME_MIN_LENGTH } from '@kukan/shared'
import { isBootstrapActive } from '../services/bootstrap'
import { userNameTaken } from '../services/user-service'
import type { SsoProviderService } from '../services/sso-provider-service'
import { entraUpn, type SsoLinkService } from '../services/sso-link-service'

/**
 * The one callback every IdP returns to, under Better Auth's base path. Shared
 * rather than per provider, so the URI registered at the IdP survives a new
 * provider ID (ADR-076 §1); the plugin reads the provider from the OAuth state.
 */
export const SSO_CALLBACK_PATH = '/sso/callback'

/** Where an SSO sign-in starts and where it comes back, under the base path */
export const SSO_PATHS: readonly string[] = ['/sign-in/sso', SSO_CALLBACK_PATH]

export function ssoPlugin(links: SsoLinkService) {
  return sso({
    redirectURI: SSO_CALLBACK_PATH,
    // Who a first sign-in is: by email only where allowed, else a reservation (ADR-076 §4)
    resolveUser: (input) => links.resolve(input),
    // An option of our patch to the plugin (patches/@better-auth__sso@*.patch)
    fallbackEmail: entraUpn,
    // KUKAN's organizations are its own tables, not the organization plugin's
    organizationProvisioning: { disabled: true },
  })
}

/** The button is hidden while SSO is off; a direct request is refused too (ADR-076 §1). */
export async function refuseSsoWhileOff(
  ssoProviders: SsoProviderService,
  path: string | undefined
): Promise<void> {
  if (!path || !SSO_PATHS.includes(path)) return
  if (!(await ssoProviders.signIn())) {
    throw new APIError('FORBIDDEN', {
      message: 'Single sign-on is turned off',
      code: 'SSO_DISABLED',
    })
  }
}

/**
 * A user name for someone signing in through SSO for the first time: the email's
 * local part, made to fit `userNameSchema`, numbered when taken. The IdP's
 * `name` is a display name ("Taro Yamada") and goes to `displayName` instead.
 */
export async function ssoUserName(db: Database, email: string): Promise<string> {
  const base = userNameBase(email)
  if (!(await userNameTaken(db, base))) return base
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const candidate = base.slice(0, PACKAGE_NAME_MAX_LENGTH - suffix.length) + suffix
    if (!(await userNameTaken(db, candidate))) return candidate
  }
}

export function userNameBase(email: string): string {
  const slug = (email.split('@')[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, PACKAGE_NAME_MAX_LENGTH)
  // Too short, or nothing left (a local part in another script)
  return slug.length >= PACKAGE_NAME_MIN_LENGTH ? slug : `user-${slug}`.replace(/-$/, '')
}

/**
 * Before a user is created through SSO: never during bootstrap, which would end
 * it without a sysadmin, and never promoted (ADR-076 §5). The first sysadmin
 * signs up with a password or comes from the CLI.
 */
export async function refuseSsoDuringBootstrap(db: Database): Promise<void> {
  if (await isBootstrapActive(db)) {
    throw new APIError('FORBIDDEN', {
      message: 'Initial setup is not complete. The first administrator signs up with a password.',
      code: 'SSO_BOOTSTRAP_PENDING',
    })
  }
}
