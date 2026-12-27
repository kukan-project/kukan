import type { Messages } from './deep-merge'

/**
 * Which messages each area's client components are sent.
 *
 * What `NextIntlClientProvider` is given is written into every page's HTML, and
 * the dashboard's wording is most of the total. The root layout sends what the
 * public pages use; the auth and dashboard layouts add theirs with
 * `AddMessages`. Server components are not affected: `getTranslations` reads
 * everything.
 *
 * `__tests__/client-messages.test.ts` follows the pages' imports and fails when
 * one uses a namespace it is not sent.
 */

/** Top-level namespaces the client components of the public pages, the header included, use. */
export const PUBLIC_NAMESPACES = [
  'common',
  'dataset',
  'error',
  'license',
  'password',
  'problem',
  'resource',
  'resourceAbstract',
  'search',
  'validation',
] as const

/** The part of `resource` only the dashboard uses, and the largest one. */
export const DASHBOARD_ONLY_RESOURCE_KEY = 'columnSettings'

/** Added on the auth pages, to what the root layout sends. */
export const AUTH_NAMESPACES = ['auth'] as const

function split(messages: Messages): { sent: Messages; rest: Messages } {
  const sent: Messages = {}
  const rest: Messages = {}
  for (const [namespace, value] of Object.entries(messages)) {
    const isPublic = (PUBLIC_NAMESPACES as readonly string[]).includes(namespace)
    ;(isPublic ? sent : rest)[namespace] = value
  }
  const { [DASHBOARD_ONLY_RESOURCE_KEY]: dashboardOnly, ...resource } = sent.resource as Messages
  sent.resource = resource
  rest.resource = { [DASHBOARD_ONLY_RESOURCE_KEY]: dashboardOnly }
  return { sent, rest }
}

/** For the root layout. */
export function publicMessages(messages: Messages): Messages {
  return split(messages).sent
}

/** For the auth layout, to add to the root's. */
export function authMessages(messages: Messages): Messages {
  return Object.fromEntries(AUTH_NAMESPACES.map((namespace) => [namespace, messages[namespace]]))
}

/** For the dashboard layout, to add to the root's: everything the root leaves out. */
export function dashboardMessages(messages: Messages): Messages {
  return split(messages).rest
}
