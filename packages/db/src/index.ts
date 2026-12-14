/**
 * KUKAN Database Package
 * Drizzle ORM schema and database client
 */

// Database client
export * from './client'

// All schema tables
export * from './schema'

// Keyword search dictionary
export { MAX_TERM_CHARS, knownTermIds, termIds } from './search-terms'

// Migration utility
export { runMigrations, isLockTimeout, MIGRATIONS_FOLDER } from './migrate'
