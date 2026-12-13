/**
 * Better Auth Required Tables
 * session, account, verification, rate_limit tables for Better Auth + admin plugin
 */

import {
  pgTable,
  uuid,
  text,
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
  (table) => [index('idx_account_userId').on(table.userId)]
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
  created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  updated: timestamp('updated', { withTimezone: true }).defaultNow().notNull(),
})
