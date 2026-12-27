import { and, eq, ilike, inArray, or, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { user, type Database } from '@kukan/db'
import { escapeLike } from '@kukan/shared'

export interface LogUserFilter {
  /** Part of the user's name or email */
  q?: string
  /** One user, by exact name */
  user?: string
}

/** A log's rows of these users, `userId` being the log's column for them */
export function ofUsers(
  db: Database,
  userId: PgColumn,
  { user: name, q }: LogUserFilter
): SQL | undefined {
  const pattern = q && `%${escapeLike(q)}%`
  const ids = (condition: SQL | undefined) => db.select({ id: user.id }).from(user).where(condition)
  return and(
    // `=`, not IN: names are unique, and the planner then takes the user's
    // own index rather than walking the whole record back for a quiet one
    name ? eq(userId, ids(eq(user.name, name))) : undefined,
    pattern
      ? inArray(userId, ids(or(ilike(user.name, pattern), ilike(user.email, pattern))))
      : undefined
  )
}
