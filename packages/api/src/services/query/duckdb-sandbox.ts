/**
 * Sandboxed DuckDB execution for server-side resource queries (ADR-032 Part B).
 *
 * Each call uses a throwaway in-memory DuckDB instance. The preview Parquet is
 * materialized into a table named `data` while external access is still on, then the
 * instance is locked down so the user SQL can touch nothing but that in-memory table:
 *   - enable_external_access = false  (no files, URLs, httpfs, COPY)
 *   - autoinstall/autoload_known_extensions = false  (no extension fetch/load)
 *   - memory_limit / threads  (resource bounds)
 *   - lock_configuration = true  (user SQL cannot SET its way back out)
 * Results are capped by row count and serialized byte size; a wall-clock timeout
 * interrupts the connection (DuckDB has no statement_timeout).
 */

import { ValidationError, RequestTimeoutError } from '@kukan/shared'
import {
  forgetEnvironmentCredentials,
  loadDuckdbExtensions,
  openDuckdb,
  rowObjectsJson,
  sealDuckdb,
  sqlIdentifier,
  sqlLiteral,
} from '@kukan/lake'
import type { DuckDBConnection, DuckDBPreparedStatement, Json } from '@duckdb/node-api'
import { assertReadOnlySql, READ_ONLY_MESSAGE, SINGLE_STATEMENT_MESSAGE } from './sql-guard'
import { WEB_DUCKDB_MAX_SPILL_BYTES } from '../../config'

export interface SandboxLimits {
  maxRows: number
  maxBytes: number
  timeoutMs: number
  memoryLimitMb: number
  threads: number
}

/** Shared with the parent that kills a query past it, so both read the same. */
export function timeoutMessage(timeoutMs: number): string {
  return `Query exceeded the time limit of ${timeoutMs} ms`
}

export const PIVOT_IN_LIST_MESSAGE =
  "PIVOT needs an explicit IN (…) list of values here, e.g. PIVOT data ON col IN ('a', 'b') USING sum(v)"

export const SQL_TEXT_FUNCTION_MESSAGE =
  'Functions that run SQL given as text, such as query(), are not allowed'

export interface SandboxResult {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  truncated: boolean
}

/**
 * Largest number of leading items (rows, or column names) whose JSON serialization
 * stays within maxBytes, and the bytes counted. Item by item, never the whole set at
 * once: that string can pass V8's length limit.
 */
function withinByteLimit(items: unknown[], maxBytes: number): { count: number; bytes: number } {
  let bytes = 2 // the enclosing "[]"
  try {
    for (let i = 0; i < items.length; i++) {
      bytes += Buffer.byteLength(JSON.stringify(items[i])) + (i > 0 ? 1 : 0) // + comma
      if (bytes > maxBytes) return { count: i, bytes }
    }
  } catch (err) {
    rethrowTooLarge(err)
  }
  return { count: items.length, bytes }
}

/**
 * Answer a string past V8's length limit as the caller's to fix: a value DuckDB
 * hands over (TextDecoder throws ERR_STRING_TOO_LONG) or a row's JSON
 * (JSON.stringify throws a RangeError).
 */
function rethrowTooLarge(err: unknown): never {
  if (
    (err as { code?: unknown } | null)?.code === 'ERR_STRING_TOO_LONG' ||
    (err instanceof RangeError && err.message === 'Invalid string length')
  ) {
    throw new ValidationError('Query result is too large to return; select fewer or shorter values')
  }
  throw err
}

/** First line of an error message, for surfacing a DuckDB failure to the caller. */
function firstLine(err: unknown): string {
  return String(err instanceof Error ? err.message : err).split('\n')[0]
}

/**
 * Materialize the preview into `data`, from wherever it is.
 *
 * **Read straight out of object storage where that is where it lives.** The
 * bytes came from there either way; fetching them with the SDK only added a
 * write of up to 100 MB to the container's disk and a read back off it. No user
 * SQL runs in this window — it is checked and executed after the lockdown below
 * — so what is open here is reachable by nothing but this statement.
 *
 * **The URL carries its own authorization, and `aws` is never loaded.** The
 * extension that backs `PROVIDER credential_chain` also registers
 * `load_aws_credentials()`, which is not a filesystem call: it survives
 * `enable_external_access = false` and answers with the task role's key id and
 * session token (measured). A signed URL needs no secret at all, so the
 * function the lockdown cannot reach is never in the instance.
 */
async function materialize(
  conn: { run(sql: string): Promise<unknown> },
  location: string,
  timeoutMs: number
): Promise<void> {
  // On by default, and `duckdb_external_file_cache()` lists what was read by its
  // whole signed URL, to the user SQL that runs next.
  await conn.run('SET enable_external_file_cache = false')
  if (/^https?:\/\//.test(location)) {
    await loadDuckdbExtensions(conn, ['httpfs'])
    // User SQL runs here next, and the URL carries its own authorization, so
    // what `httpfs` took from the environment goes (the reasoning is on
    // `forgetEnvironmentCredentials`). This read goes to the deployment's own
    // object store, never through an egress proxy.
    await forgetEnvironmentCredentials(conn)
    // **`conn.interrupt()` does not reach a blocked HTTP request.** Measured
    // against an endpoint that accepts and never replies, the read outlived the
    // sandbox's deadline eightfold and was ended by httpfs's own retries, with
    // the one concurrency slot held throughout. These bound **one request** —
    // in seconds, not milliseconds — so the statement is bounded by the
    // deadline plus one request's worst case, and `lock_configuration` freezes
    // them a few lines below.
    await conn.run(`SET http_timeout = ${Math.max(1, Math.floor(timeoutMs / 3000))}`)
    await conn.run('SET http_retries = 1')
  }
  try {
    await conn.run(`CREATE TABLE data AS SELECT * FROM read_parquet(${sqlLiteral(location)})`)
  } catch (err) {
    // **The location is a bearer capability, and DuckDB puts it in the error.**
    // A missing object or a transient 503 produces `File '<the whole signed
    // URL>' …`, which the MCP tool hands back to its caller as the tool's text
    // and the error handler writes to the log. Sixty seconds of read access to
    // that object, to anyone who can make the read fail. Taken out here rather
    // than at each sink, so a new sink cannot reintroduce it.
    //
    // No `cause`: the original's `stack` carries the URL too, and pino logs it.
    // Dropping it is the point, not an oversight.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(redacting(err, location))
  }
}

/**
 * The failure, with every copy of the URL replaced by what it was for. DuckDB
 * also quotes the statement after `LINE n:`, cutting the URL short with `...`
 * where no whole copy is left to match, so the quote goes, and with it every
 * line after the first.
 */
function redacting(err: unknown, location: string): string {
  const message = err instanceof Error ? err.message : String(err)
  const [first] = message.split(/LINE \d+:/)[0].split('\n')
  return first.split(location).join('<the preview URL>')
}

/** The query nodes a statement that only reads is made of, as `json_serialize_sql` names them. */
const READING_NODES = new Set([
  'SELECT_NODE',
  'SET_OPERATION_NODE',
  'RECURSIVE_CTE_NODE',
  'CTE_NODE',
])

/**
 * Table functions that run SQL, or a function they are given the name of, out of
 * a string. The parse tree holds that string as a value, so what it runs is not
 * in the nodes checked.
 */
const RUNS_TEXT = /^(query|json_execute_serialized_sql)$|external_resource/i

/**
 * Refuse a statement with a node that writes anywhere in it, or with a call
 * whose own statement the tree does not show ({@link RUNS_TEXT}).
 *
 * DuckDB types `WITH x AS (DELETE … RETURNING *) SELECT …` as a SELECT, and an
 * INSERT, UPDATE or COPY TO in a CTE the same, so the statement type does not
 * say the statement only reads. Its own parse tree does, and names of nodes
 * cannot be forged from inside it: a string or an identifier is serialized with
 * its quotes escaped. A tree that does not serialize is refused as well.
 */
async function assertSelectNodesOnly(conn: DuckDBConnection, userSql: string): Promise<void> {
  const tree = await conn.runAndReadAll('SELECT json_serialize_sql($1::VARCHAR)', [userSql])
  const json = String(tree.getRows()[0]?.[0] ?? '')
  const nodes = [...json.matchAll(/"type":"([A-Z_]*NODE)"/g)].map((m) => m[1]!)
  if (nodes.length === 0 || nodes.some((node) => !READING_NODES.has(node))) {
    // A PIVOT without IN (…) is no tree either: a CREATE TYPE, then the query
    const pivot = nodes.length === 0 && /\bpivot\b/i.test(userSql)
    throw new ValidationError(pivot ? PIVOT_IN_LIST_MESSAGE : READ_ONLY_MESSAGE)
  }
  const functions = [...json.matchAll(/"function_name":"([^"]*)"/g)].map((m) => m[1]!)
  if (functions.some((name) => RUNS_TEXT.test(name))) {
    throw new ValidationError(SQL_TEXT_FUNCTION_MESSAGE)
  }
}

/** The statement's result columns, and which of them hold a shape (`GEOMETRY`). */
async function resultColumns(
  prepared: DuckDBPreparedStatement
): Promise<{ name: string; shape: boolean }[]> {
  const { DuckDBTypeId } = await import('@duckdb/node-api')
  return Array.from({ length: prepared.columnCount }, (_, i) => ({
    name: prepared.columnName(i),
    shape: prepared.columnTypeId(i) === DuckDBTypeId.GEOMETRY,
  }))
}

/**
 * The query with each shape column turned into GeoJSON, in DuckDB rather than
 * by reading WKB here (ADR-066 §決定 4). Wrapped around the statement as DuckDB
 * prints it back from its own parse — no trailing `;` or comment to close the
 * parenthesis over, which the text as sent may have. The columns are taken by
 * position and given their names back, so a name the result repeats still
 * names each of its columns, as it would unwrapped.
 *
 * A shape inside a list or a struct is left as it is: only a column's own type
 * is looked at.
 */
async function asGeoJson(
  conn: DuckDBConnection,
  userSql: string,
  columns: { name: string; shape: boolean }[]
): Promise<string> {
  const reader = await conn.runAndReadAll(
    'SELECT json_deserialize_sql(json_serialize_sql($1::VARCHAR))',
    [userSql]
  )
  const statement = String(reader.getRows()[0]?.[0] ?? '')
  const aliases = columns.map((_, i) => `c${i}`)
  const select = columns.map(({ name, shape }, i) =>
    shape
      ? `ST_AsGeoJSON(${aliases[i]}) AS ${sqlIdentifier(name)}`
      : `${aliases[i]} AS ${sqlIdentifier(name)}`
  )
  return `SELECT ${select.join(', ')} FROM (${statement}) AS q(${aliases.join(', ')})`
}

export async function runSandboxedQuery(
  location: string,
  userSql: string,
  limits: SandboxLimits
): Promise<SandboxResult> {
  // Its own spill directory from the start: materializing the table is what
  // goes out of core here, and a spill file shared with another instance
  // fails the query outright (see `useOwnTempDirectory`).
  const { conn, close } = await openDuckdb({
    memoryLimitBytes: limits.memoryLimitMb * 1_000_000,
    threads: limits.threads,
    spill: 'query',
    maxSpillBytes: WEB_DUCKDB_MAX_SPILL_BYTES,
  })
  let timer: NodeJS.Timeout | undefined
  let timedOut = false
  let prepared: DuckDBPreparedStatement | undefined
  /** By position, whether a result column holds a shape, sent as GeoJSON (ADR-066 §決定 4) */
  let shaped: boolean[] = []

  try {
    // The timeout also covers materialization: a huge or pathological Parquet must not
    // hold the connection (and the global semaphore) indefinitely.
    timer = setTimeout(() => {
      timedOut = true
      conn.interrupt()
    }, limits.timeoutMs)

    try {
      // Materialize the preview while external access is still permitted, then lock down
      // before any user SQL runs.
      await materialize(conn, location, limits.timeoutMs)
      await conn.run('SET enable_external_access = false')
      await sealDuckdb(conn)
    } catch (err) {
      // Setup faults → 500; a timeout during setup → 408.
      if (timedOut) throw new RequestTimeoutError(timeoutMessage(limits.timeoutMs))
      throw err
    }

    assertReadOnlySql(userSql)

    let reader
    try {
      // DuckDB's own reading, not the guard's lexer: `conn.run*` executes every
      // statement but the last before returning, and a CTE can lead a DELETE.
      // Nothing is executed until there is one statement and it is a SELECT.
      const statements = await conn.extractStatements(userSql)
      if (statements.count !== 1) throw new ValidationError(SINGLE_STATEMENT_MESSAGE)
      // Before `prepare`, whose binding already runs the SQL these functions hold
      await assertSelectNodesOnly(conn, userSql)
      prepared = await statements.prepare(0)
      const { StatementType } = await import('@duckdb/node-api')
      if (prepared.statementType !== StatementType.SELECT) {
        throw new ValidationError(READ_ONLY_MESSAGE)
      }
      const described = await resultColumns(prepared)
      if (described.some((c) => c.shape)) {
        shaped = described.map((c) => c.shape)
        const wrapped = await asGeoJson(conn, userSql, described)
        prepared.destroySync()
        prepared = await conn.prepare(wrapped)
      }
      // Read one past the cap so truncation is detectable without scanning everything.
      reader = await prepared.runAndReadUntil(limits.maxRows + 1)
    } catch (err) {
      if (err instanceof ValidationError) throw err
      // An interrupted statement fails with a DuckDB error
      if (timedOut) throw new RequestTimeoutError(timeoutMessage(limits.timeoutMs))
      throw new ValidationError(`Query failed: ${firstLine(err)}`)
    }
    clearTimeout(timer)
    timer = undefined

    // Deduplicated (`a`, `a:1`) to match rowObjectsJson's row keys — the
    // raw names would repeat duplicates and point consumers at missing keys.
    const columns = reader.deduplicatedColumnNames()
    // A few stay repeated all the same (`constructor`, or `a:1` beside two `a`s).
    // A row holds one value for them, which the byte limit counts once and a
    // reader going by column takes as many times as the name is there.
    if (new Set(columns).size < columns.length) {
      throw new ValidationError('Query result repeats a column name; give each column its own name')
    }
    // The names are the query's to choose, and unlike rows they cannot be cut:
    // a self-join in a few nested CTEs makes megabytes of them.
    const names = withinByteLimit(columns, limits.maxBytes)
    if (names.count < columns.length) {
      throw new ValidationError(
        'Query result has too many or too long column names to return; select fewer columns or use shorter names'
      )
    }
    const all = await rowObjectsJson(reader).catch(rethrowTooLarge)
    // `ST_AsGeoJSON` returns DuckDB's JSON, which the conversion leaves as its text
    const shapeKeys = columns.filter((_, i) => shaped[i])
    for (const row of all) {
      for (const key of shapeKeys) {
        const value = row[key]
        if (typeof value === 'string') row[key] = JSON.parse(value) as Json
      }
    }
    let truncated = all.length > limits.maxRows
    let rows = truncated ? all.slice(0, limits.maxRows) : all

    const { count } = withinByteLimit(rows, limits.maxBytes - names.bytes)
    if (count < rows.length) {
      truncated = true
      rows = rows.slice(0, count)
    }

    return { columns, rows, rowCount: rows.length, truncated }
  } finally {
    if (timer) clearTimeout(timer)
    prepared?.destroySync()
    await close()
  }
}
