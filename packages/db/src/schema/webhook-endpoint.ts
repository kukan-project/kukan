/**
 * KUKAN Webhook Endpoint Schema
 * Where the site sends its events (ADR-089), each with the events it takes
 */

import { pgTable, uuid, text, boolean, timestamp } from 'drizzle-orm/pg-core'
import type { WebhookEventType, WebhookResult } from '@kukan/shared'

export const webhookEndpoint = pgTable('webhook_endpoint', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** What the site calls it; null shows the URL */
  label: text('label'),
  url: text('url').notNull(),
  /** Plain text, since every delivery signs with it; returned only when it is made */
  secret: text('secret').notNull(),
  events: text('events').array().$type<WebhookEventType[]>().notNull(),
  enabled: boolean('enabled').notNull(),
  /** The last delivery that was answered or given up on, a test's included */
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
  lastResult: text('last_result').$type<WebhookResult>(),
  created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  updated: timestamp('updated', { withTimezone: true }).defaultNow().notNull(),
})
