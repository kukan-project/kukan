/**
 * KUKAN Query Service (ADR-032 Part B)
 *
 * Runs a read-only SQL query against a resource's preview Parquet. Access and
 * limits live here so the route and MCP tool stay thin.
 */

import { ValidationError, createLogger, type Logger } from '@kukan/shared'
import type { Database } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { ResourceService } from '../resource-service'
import { PipelineService, isQueryable } from '../pipeline/pipeline-service'
import type { AuthUser } from '../../auth/permissions'
import { runQueryInProcess } from './query-process'
import { assertReadOnlySql } from './sql-guard'
import { withDuckdbSlot } from './duckdb-slot'
import {
  QUERY_MAX_ROWS,
  QUERY_MAX_BYTES,
  QUERY_TIMEOUT_MS,
  QUERY_MEMORY_LIMIT_MB,
  QUERY_THREADS,
  QUERY_MAX_SQL_LENGTH,
  QUERY_LOG_SQL_LENGTH,
  QUERY_SOURCE_URL_EXPIRES_S,
} from '../../config'

/** `sql` as the query log records it: cut to {@link QUERY_LOG_SQL_LENGTH}, with
 *  the full length alongside so a cut one is recognizable as such. */
export function sqlLogFields(sql: string): { sql: string; sqlLength: number } {
  const cut = sql.length > QUERY_LOG_SQL_LENGTH ? `${sql.slice(0, QUERY_LOG_SQL_LENGTH)}…` : sql
  return { sql: cut, sqlLength: sql.length }
}

function assertQuerySql(sql: string): void {
  if (sql.length > QUERY_MAX_SQL_LENGTH) {
    throw new ValidationError(`SQL query exceeds the maximum length of ${QUERY_MAX_SQL_LENGTH}`)
  }
  assertReadOnlySql(sql)
}

export interface QueryResult {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  truncated: boolean
  elapsedMs: number
}

export class QueryService {
  private readonly log: Logger

  constructor(
    private readonly db: Database,
    private readonly storage: StorageAdapter,
    logger?: Logger
  ) {
    this.log = logger ?? createLogger({ name: 'api' })
  }

  /**
   * Execute `sql` against the resource's preview Parquet (queryable as table `data`).
   * Throws NotFoundError (visibility), ValidationError (not queryable / bad SQL /
   * timeout), or TooManyRequestsError (concurrency).
   *
   * `opts.signal` is the request's own, where there is one: a query whose caller
   * hung up stops and gives up the shared DuckDB slot instead of running to the
   * end for nobody.
   *
   * `opts.ip` is where an anonymous request came from (`middleware/client-ip.ts`),
   * and with `user` says who is asking: each caller gets a bounded share of the
   * slot (`duckdb-slot.ts`). Without either, the request is not counted.
   */
  async query(
    resourceId: string,
    sql: string,
    user?: AuthUser,
    { signal, ip }: { signal?: AbortSignal; ip?: string } = {}
  ): Promise<QueryResult> {
    // Validate the SQL before any expensive work (the read and the materialize). The REST
    // route bounds length via zValidator, but the MCP tool does not — enforce both here.
    assertQuerySql(sql)

    // Visibility check (private resources require org membership — ADR-017).
    await new ResourceService(this.db).getByIdWithAccessCheck(resourceId, user)
    return this.run(resourceId, sql, { userId: user?.id, ip }, signal)
  }

  /**
   * {@link query} without the visibility check, for the worker's abstract
   * (ADR-053), which writes for private packages too and has already decided
   * what it may read. No route or MCP tool calls this: a request reaches only
   * {@link query}, which checks the caller.
   */
  async queryForPipeline(resourceId: string, sql: string): Promise<QueryResult> {
    assertQuerySql(sql)
    return this.run(resourceId, sql, {})
  }

  private async run(
    resourceId: string,
    sql: string,
    caller: { userId?: string; ip?: string },
    signal?: AbortSignal
  ): Promise<QueryResult> {
    // Resolve the preview Parquet + validated schema in one read.
    const target = await new PipelineService(this.db).getQueryTarget(resourceId)
    if (!isQueryable(target)) {
      throw new ValidationError(
        'Resource is not queryable: no table preview is available (only resources interpreted as a table — CSV/TSV, an Excel sheet read as a table, or JSON/GeoJSON records — can be queried)'
      )
    }

    const previewKey = target.previewKey

    // Bound concurrency to keep total DuckDB memory within the container.
    const run = async () => {
      const startedAt = Date.now()
      // Read where it lives, through a signed URL rather than a copy on this
      // disk or `readUrl`'s `s3://`. The reasoning is on `materialize`. In a
      // process of its own, so a query too big for the container is what dies.
      const result = await runQueryInProcess(
        await this.storage.getSignedUrl(previewKey, { expiresIn: QUERY_SOURCE_URL_EXPIRES_S }),
        sql,
        {
          maxRows: QUERY_MAX_ROWS,
          maxBytes: QUERY_MAX_BYTES,
          timeoutMs: QUERY_TIMEOUT_MS,
          memoryLimitMb: QUERY_MEMORY_LIMIT_MB,
          threads: QUERY_THREADS,
        },
        { signal }
      )

      const elapsedMs = Date.now() - startedAt
      this.log.info(
        {
          component: 'query',
          resourceId,
          ...sqlLogFields(sql),
          elapsedMs,
          rowCount: result.rowCount,
          truncated: result.truncated,
        },
        'resource query'
      )
      return { ...result, elapsedMs }
    }
    return withDuckdbSlot(run, signal, caller)
  }
}
