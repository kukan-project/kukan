import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { auditLog } from '@kukan/db'
import { pruneAuditLog } from '../../services/audit'
import { getTestDb, cleanDatabase, closeTestDb } from '../test-helpers/test-db'

const db = getTestDb()
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)

beforeEach(cleanDatabase)
afterAll(closeTestDb)

describe('pruneAuditLog', () => {
  it('deletes the rows past their days, and none where the days are 0', async () => {
    const row = {
      entityType: 'group',
      entityId: '00000000-0000-4000-8000-000000000001',
      action: 'update',
    } as const
    await db.insert(auditLog).values([
      { ...row, changes: { fields: ['old'] }, createdAt: daysAgo(1096) },
      { ...row, changes: { fields: ['new'] }, createdAt: daysAgo(1094) },
    ])

    expect(await pruneAuditLog(db, 0)).toBe(0)
    expect(await pruneAuditLog(db, 1095)).toBe(1)
    expect(await db.select({ changes: auditLog.changes }).from(auditLog)).toEqual([
      { changes: { fields: ['new'] } },
    ])
  })
})
