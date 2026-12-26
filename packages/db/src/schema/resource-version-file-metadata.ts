/**
 * KUKAN Resource Version File Metadata Schema
 * The metadata embedded in a version's file (ADR-081): one row per version
 * read. Apart from `resource_version`, whose rows public APIs read: a person's
 * name or a location must not reach them by being a column there.
 */

import { pgTable, uuid, text, varchar, boolean, jsonb, timestamp } from 'drizzle-orm/pg-core'
import type { FileMetadataFailure, FileMetadataField } from '@kukan/shared'
import { resourceVersion } from './resource-version'

export const resourceVersionFileMetadata = pgTable('resource_version_file_metadata', {
  // Deleted by the version's purge as well: the tombstone row stays, so the
  // cascade alone would leave what the purge is to make unobtainable
  versionId: uuid('version_id')
    .primaryKey()
    .references(() => resourceVersion.id, { onDelete: 'cascade' }),
  status: varchar('status', { length: 20 }).$type<'read' | 'failed'>().notNull(),
  /** Why it could not be read; null where it was. */
  reason: varchar('reason', { length: 50 }).$type<FileMetadataFailure>(),
  fields: jsonb('fields').$type<FileMetadataField[]>().notNull().default([]),
  truncated: boolean('truncated').notNull().default(false),
  warning: text('warning'),
  created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  updated: timestamp('updated', { withTimezone: true }).defaultNow().notNull(),
})
