/** The record of sign-ins (ADR-084): what a row can say, for the table, the API and the screen */

export const SIGN_IN_EVENTS = ['sign-in', 'sign-in-failed', 'sign-out'] as const
export type SignInEvent = (typeof SIGN_IN_EVENTS)[number]

export type SignInMethod = 'password' | 'sso'

/** Why an SSO sign-in was not taken for a local user (ADR-076 §7) */
export const SSO_REFUSAL_REASONS = [
  'idp-unverified',
  'domain-not-listed',
  'local-unverified',
  'linked-to-another',
  'inactive',
] as const
export type SsoRefusalReason = (typeof SSO_REFUSAL_REASONS)[number]

/** Why a sign-in failed: kept in the record, never told to whoever tried (ADR-084 §3) */
export const SIGN_IN_FAILURE_REASONS = [
  'unknown-user',
  'wrong-password',
  'password-not-allowed',
  ...SSO_REFUSAL_REASONS,
] as const
export type SignInFailureReason = (typeof SIGN_IN_FAILURE_REASONS)[number]
