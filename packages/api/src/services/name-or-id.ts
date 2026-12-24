import { eq, or, type SQL } from 'drizzle-orm'
import type { group, organization, packageTable } from '@kukan/db'
import { NotFoundError, isUuid } from '@kukan/shared'

/**
 * The rows a name or an ID may refer to, and so the rows that make a name taken:
 * one equal to a row's ID would stand for that row. A UUID that is no
 * row's ID stays a valid name, as catalogs imported from CKAN carry them.
 */
export function matchesNameOrId(
  table: typeof packageTable | typeof organization | typeof group,
  nameOrId: string
): SQL | undefined {
  return isUuid(nameOrId)
    ? or(eq(table.id, nameOrId), eq(table.name, nameOrId))
    : eq(table.name, nameOrId)
}

/**
 * Ahead of a permanent deletion: asked for by an ID whose own row is gone, the
 * lookup may have found a row that carries the ID as its name instead.
 */
export function assertFoundById(entity: string, nameOrId: string, found: { id: string }) {
  if (isUuid(nameOrId) && found.id !== nameOrId.toLowerCase()) {
    throw new NotFoundError(entity, nameOrId)
  }
}
