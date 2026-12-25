import { describe, it, expect, beforeEach } from 'vitest'
import { createMockDb } from '../test-helpers/mock-db'
import { isBootstrapActive, resetBootstrapCache } from '../../services/bootstrap'

describe('isBootstrapActive', () => {
  beforeEach(() => {
    resetBootstrapCache()
  })

  it('is active while the user table is empty and keeps re-checking', async () => {
    const { db, addResult } = createMockDb()
    addResult([{ value: 0 }])
    expect(await isBootstrapActive(db)).toBe(true)

    // An empty table is never cached — the next call queries again
    addResult([{ value: 1 }])
    expect(await isBootstrapActive(db)).toBe(false)
  })

  it('caches the existence of users and skips further queries', async () => {
    const { db, addResult } = createMockDb()
    addResult([{ value: 3 }])
    expect(await isBootstrapActive(db)).toBe(false)

    // No queued result: a DB round-trip would yield an empty result set,
    // so a false return proves the cached path was taken
    expect(await isBootstrapActive(db)).toBe(false)
  })
})
