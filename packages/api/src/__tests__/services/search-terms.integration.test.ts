/**
 * Integration tests for the keyword search dictionary (ADR-061 §決定 2).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { termIds } from '@kukan/db'
import { getTestDb, cleanDatabase, closeTestDb } from '../test-helpers/test-db'

const db = getTestDb()

beforeEach(async () => {
  await cleanDatabase()
})

afterAll(async () => {
  await closeTestDb()
})

describe('termIds', () => {
  it('adds new terms and keeps the IDs of known ones', async () => {
    const first = await termIds(db, ['人口', '統計', '人口'])
    expect([...first.keys()].sort()).toEqual(['人口', '統計'])

    const second = await termIds(db, ['統計', '世帯'])
    expect(second.get('統計')).toBe(first.get('統計'))
    expect(second.get('世帯')).toBeTypeOf('number')

    const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM search_term`)
    expect(rows[0]).toEqual({ n: 3 })
  })

  it('agrees between writers adding overlapping terms at once', async () => {
    const words = Array.from({ length: 200 }, (_, i) => `語${i}`)
    const results = await Promise.all([
      termIds(db, words),
      termIds(db, [...words].reverse()),
      termIds(db, words.slice(50, 150)),
    ])
    for (const word of words.slice(50, 150)) {
      expect(new Set(results.map((ids) => ids.get(word))).size).toBe(1)
    }
    expect(results[0].size).toBe(200)
  })

  it('draws no IDs for terms it already has', async () => {
    const known = await termIds(db, ['人口', '統計', '世帯'])
    const again = await termIds(db, ['人口', '統計', '世帯', '面積'])
    expect(again.get('面積')).toBe(Math.max(...known.values()) + 1)
  })

  it('gives no ID to a lexeme too long for the dictionary', async () => {
    const ids = await termIds(db, ['a'.repeat(3000), '人口'])
    expect([...ids.keys()]).toEqual(['人口'])
  })

  it('asks nothing of the database for no terms', async () => {
    expect((await termIds(db, [])).size).toBe(0)
  })
})
