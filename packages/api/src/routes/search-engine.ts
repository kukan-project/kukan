/**
 * `engine=`: which keyword search answers, for the comparison of ADR-061
 * stage 1 (docs/specs/jp/phase-search-postgresql.md §8.1). Shared by
 * `/api/v1/packages` and `/api/v1/passages`.
 */

import { z } from 'zod'
import type { Context } from 'hono'
import { ServiceUnavailableError, SysadminRequiredError, ValidationError } from '@kukan/shared'
import type { Analyze } from '@kukan/text-analysis'
import type { PgRoute } from '../services/search/pg/keyword'
import { pgSearchEnabled, pgSearchWrites } from '../services/search/pg-search-write'
import type { AppContext } from '../context'

export const engineParam = z.enum(['opensearch', 'postgres']).optional()
type SearchEngine = z.infer<typeof engineParam>

/**
 * The analyser to search PostgreSQL with, where `engine=postgres`; none for
 * OpenSearch. Only a sysadmin chooses, not with `my_org` (layer 1 holds only
 * the public datasets), and PostgreSQL only where the site writes the search
 * tables.
 */
export async function engineAnalyzer(
  c: Context<{ Variables: AppContext }>,
  engine: SearchEngine,
  myOrg = false
): Promise<Analyze | undefined> {
  if (!engine) return undefined
  if (!c.get('user')?.sysadmin)
    throw new SysadminRequiredError('Only sysadmin can choose the engine')
  if (myOrg) throw new ValidationError('engine is not supported with my_org')
  if (engine === 'opensearch') return undefined
  const pg = await pgSearchWrites(c.get('db'))
  if (pg) return pg.analyze
  // Enabled and still none: the analyser failed to build, and the log says why
  if (pgSearchEnabled())
    throw new ServiceUnavailableError('The search tables cannot be read: no analyser')
  throw new ValidationError('engine=postgres needs PG_SEARCH_PARALLEL on this site')
}

/** What the comparison reads: which engine, how long from `started`, and the route PostgreSQL took */
export function measured(
  engine: SearchEngine,
  started: number,
  route: PgRoute | null | undefined
): { engine: NonNullable<SearchEngine>; tookMs: number; route: PgRoute | null } | undefined {
  return engine && { engine, tookMs: Math.round(performance.now() - started), route: route ?? null }
}
