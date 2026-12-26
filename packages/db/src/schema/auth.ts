/**
 * Better Auth Required Tables
 * session, account, verification, rate_limit tables for Better Auth + admin plugin
 */

import {
  pgTable,
  bigserial,
  uuid,
  text,
  varchar,
  timestamp,
  index,
  integer,
  bigint,
  boolean,
} from 'drizzle-orm/pg-core'
import { user } from './user'

export const session = pgTable('session', {
  id: text('id').primaryKey(),
  userId: text('userId')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  token: text('token').notNull().unique(),
  ipAddress: text('ipAddress'),
  userAgent: text('userAgent'),
  // Better Auth admin plugin field
  impersonatedBy: text('impersonatedBy'),
  createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
})

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    userId: text('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accountId: text('accountId').notNull(),
    providerId: text('providerId').notNull(),
    accessToken: text('accessToken'),
    refreshToken: text('refreshToken'),
    idToken: text('idToken'),
    accessTokenExpiresAt: timestamp('accessTokenExpiresAt', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refreshTokenExpiresAt', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_account_userId').on(table.userId),
    // How every SSO sign-in finds its identity's user
    index('idx_account_provider_account').on(table.providerId, table.accountId),
  ]
)

export const verification = pgTable('verification', {
  id: uuid('id').primaryKey().defaultRandom(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Better Auth's rate-limit counters (`rateLimit.storage: 'database'`), kept
 * here rather than in process memory so that every web task or environment
 * counts the same attempts. Better Auth reads and writes the rows itself and
 * prunes expired ones, so they carry no created/updated timestamps.
 */
export const rateLimit = pgTable('rate_limit', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  // Epoch milliseconds, as Better Auth compares them
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
})

/**
 * The site's IdP, in the SSO plugin's shape (ADR-076 §1). KUKAN writes the one
 * row itself from the admin screens: the plugin's own endpoints, blocked in
 * auth-surface.ts, let only the registering user change a provider. `userId`
 * stays null so the row belongs to no particular sysadmin. `oidc_config` is
 * the plugin's JSON, client secret included in plain text.
 */
export const ssoProvider = pgTable('sso_provider', {
  id: text('id').primaryKey(),
  issuer: text('issuer').notNull(),
  oidcConfig: text('oidc_config'),
  samlConfig: text('saml_config'),
  userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
  providerId: text('provider_id').notNull().unique(),
  organizationId: text('organization_id'),
  domain: text('domain').notNull(),
  // KUKAN's own: what the sign-in button names ("Sign in with <label>"). The
  // default is for Better Auth, which refuses a required column it never writes
  label: text('label').notNull().default('SSO'),
  // KUKAN's own: saving does not turn SSO on; the sysadmin does, once the IdP
  // has the redirect URI (ADR-076 §1)
  enabled: boolean('enabled').notNull().default(false),
  // KUKAN's own: password sign-in for sysadmins only, in effect only while SSO
  // is on so that turning SSO off never locks everyone out (ADR-076 §8)
  passwordSysadminOnly: boolean('password_sysadmin_only').notNull().default(false),
  // KUKAN's own: email domains whose verified addresses may sign in to the
  // local user with that email (ADR-076 §4). Empty: no linking by email
  linkDomains: text('link_domains').array().notNull().default([]),
  created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  updated: timestamp('updated', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * A sysadmin's word that the next SSO sign-in returning `email`, verified by the
 * IdP, is this local user (ADR-076 §4). Consumed by that sign-in; one per user
 * and one per email, so a sign-in never has two to choose from.
 */
export const ssoLinkReservation = pgTable('sso_link_reservation', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id')
    .notNull()
    .unique()
    .references(() => user.id, { onDelete: 'cascade' }),
  email: text('email').notNull().unique(),
  expires: timestamp('expires', { withTimezone: true }).notNull(),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  updated: timestamp('updated', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Why the user's last SSO sign-in was not linked to them (ADR-076 §7), for the
 * user list to show. One row per user, replaced by the next refusal and
 * cleared by a link. The refused person is not this user, so not audit_log,
 * which names who acted.
 */
export const ssoLinkRefusal = pgTable('sso_link_refusal', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  reason: text('reason').$type<SsoRefusalReason>().notNull(),
  refused: timestamp('refused', { withTimezone: true }).defaultNow().notNull(),
})

/** Why a sign-in failed: kept in the record, never told to whoever tried (ADR-084 §3) */
export type SignInFailureReason =
  'unknown-user' | 'wrong-password' | 'password-not-allowed' | SsoRefusalReason

/** Why an SSO sign-in was not taken for a local user (ADR-076 §7) */
export type SsoRefusalReason =
  'idp-unverified' | 'domain-not-listed' | 'local-unverified' | 'linked-to-another' | 'inactive'

/**
 * Sign-ins, failed sign-ins and sign-outs (ADR-084). Append-only, and apart from
 * audit_log: anyone can fail to sign in any number of times, so these expire
 * (SIGN_IN_LOG_RETENTION_DAYS) and do not bury the record of changes.
 */
export const signInLog = pgTable(
  'sign_in_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    event: varchar('event', { length: 20 })
      .$type<'sign-in' | 'sign-in-failed' | 'sign-out'>()
      .notNull(),
    // Null for a sign-out
    method: varchar('method', { length: 20 }).$type<'password' | 'sso'>(),
    // Failures only
    reason: varchar('reason', { length: 30 }).$type<SignInFailureReason>(),
    // Null for an address that is nobody's, and once the user is purged
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_sign_in_log_created').on(table.createdAt),
    index('idx_sign_in_log_user').on(table.userId, table.createdAt),
  ]
)
