/**
 * The term dictionary of keyword search on PostgreSQL (ADR-061 §決定 2;
 * docs/specs/jp/phase-search-postgresql.md §4.1)
 */

import { sql } from 'drizzle-orm'
import type { Database, Transaction } from './client'

type Row = { id: number; lexeme: string }

/** Longer lexemes are left out: the unique index takes 2,704 bytes at most (spec §4.1) */
export const MAX_TERM_CHARS = 255

/**
 * The ID of each lexeme, adding the ones the dictionary does not have yet.
 * Every write of terms goes through here; search only reads the dictionary.
 * A lexeme over {@link MAX_TERM_CHARS} gets no ID: the callers drop it.
 *
 * Looks up first and inserts only what is missing: an insert that meets a
 * conflict has already drawn an ID from the sequence, and a rebuild that
 * offered every known term again would draw hundreds of millions of int4 IDs.
 * Missing terms go in sorted, so two writers adding the same ones wait on each
 * other instead of deadlocking. A term another transaction added meanwhile is
 * skipped by the insert and visible only to the next statement (READ
 * COMMITTED), hence the last read. Call it under READ COMMITTED (REPEATABLE
 * READ fails on that term) and outside the transaction that writes the IDs
 * (spec §4.1).
 */
export async function termIds(
  db: Database | Transaction,
  lexemes: Iterable<string>
): Promise<Map<string, number>> {
  const ids = new Map<string, number>()
  const add = (rows: Row[]) => rows.forEach((row) => ids.set(row.lexeme, row.id))
  const missing = (terms: string[]) => terms.filter((term) => !ids.has(term))

  const all = [...new Set(lexemes)].filter((t) => t.length <= MAX_TERM_CHARS).sort()
  if (all.length === 0) return ids
  add(await lookUp(db, all))

  const toAdd = missing(all)
  if (toAdd.length === 0) return ids
  const { rows } = await db.execute<Row>(sql`
    INSERT INTO search_term (lexeme)
    SELECT lexeme FROM unnest(${sql.param(toAdd)}::text[]) WITH ORDINALITY AS t(lexeme, n)
    ORDER BY n
    ON CONFLICT (lexeme) DO NOTHING
    RETURNING id, lexeme`)
  add(rows)

  const taken = missing(toAdd)
  if (taken.length > 0) add(await lookUp(db, taken))
  return ids
}

/** The IDs of the lexemes the dictionary has, adding none: what a search reads (spec §4.1) */
export async function knownTermIds(
  db: Database | Transaction,
  lexemes: Iterable<string>
): Promise<Map<string, number>> {
  const all = [...new Set(lexemes)].filter((t) => t.length <= MAX_TERM_CHARS)
  if (all.length === 0) return new Map()
  return new Map((await lookUp(db, all)).map((row) => [row.lexeme, row.id]))
}

async function lookUp(db: Database | Transaction, lexemes: string[]): Promise<Row[]> {
  const { rows } = await db.execute<Row>(sql`
    SELECT id, lexeme FROM search_term WHERE lexeme = ANY(${sql.param(lexemes)}::text[])`)
  return rows
}
