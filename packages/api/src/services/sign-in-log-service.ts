/**
 * Reading the record of sign-ins (ADR-084 §6). It is written from the auth
 * hooks (auth/sign-in-log.ts); nothing here or elsewhere edits it.
 */

import { and, desc, eq, gte, lt, type SQL } from 'drizzle-orm'
import { signInLog, user, type Database } from '@kukan/db'
import type { PaginationParams, SignInEvent } from '@kukan/shared'
import { ofUsers, type LogUserFilter } from './log-user-filter'

export interface SignInLogFilters extends LogUserFilter {
  event?: SignInEvent
  /** From this instant on */
  from?: Date
  /** Up to, not including, this instant */
  to?: Date
}

export class SignInLogService {
  constructor(private db: Database) {}

  /** Newest first */
  async list({ offset = 0, limit = 20, ...filters }: PaginationParams & SignInLogFilters) {
    const where = this.filtered(filters)
    // Counted apart from the page, which the index then serves without reading
    // every row that matches: failed sign-ins can run to millions
    const [items, total] = await Promise.all([
      this.db
        .select({
          id: signInLog.id,
          event: signInLog.event,
          method: signInLog.method,
          reason: signInLog.reason,
          // Null for an address that is nobody's, and for a purged user
          userId: signInLog.userId,
          userName: user.name,
          userEmail: user.email,
          ipAddress: signInLog.ipAddress,
          userAgent: signInLog.userAgent,
          createdAt: signInLog.createdAt,
        })
        .from(signInLog)
        .leftJoin(user, eq(user.id, signInLog.userId))
        .where(where)
        .orderBy(desc(signInLog.createdAt), desc(signInLog.id))
        .limit(limit)
        .offset(offset),
      this.db.$count(signInLog, where),
    ])
    return { items, total, offset, limit }
  }

  private filtered(filters: SignInLogFilters): SQL | undefined {
    return and(
      ofUsers(this.db, signInLog.userId, filters),
      filters.event && eq(signInLog.event, filters.event),
      filters.from && gte(signInLog.createdAt, filters.from),
      filters.to && lt(signInLog.createdAt, filters.to)
    )
  }
}
