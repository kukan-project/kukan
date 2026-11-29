import { useEffect, useState, useCallback, useRef } from 'react'
import type { AsyncDuckDB, AsyncDuckDBConnection, DuckDBBundles } from '@duckdb/duckdb-wasm'
import { clientFetch } from '@/lib/client-api'
import { parquetFileName, buildQuery, selectList, type DuckDBQueryParams } from '@/lib/duckdb-sql'
import { formatCell } from '@/lib/format-utils'
import { tablePreviewUrl } from '@/lib/paths'
import type { DisplayRow } from '@/lib/table-cells'

type ArrowTable = Awaited<ReturnType<AsyncDuckDBConnection['query']>>

// --- Types ---

export type { ColumnFilter, SortState, DuckDBQueryParams } from '@/lib/duckdb-sql'

interface UseDuckDBOptions {
  resourceId: string
  enabled: boolean
}

interface UseDuckDBResult {
  ready: boolean
  loading: boolean
  queryLoading: boolean
  error: string | null
  columns: string[]
  totalRows: number
  filteredRows: number
  rows: DisplayRow[]
  query: (params: DuckDBQueryParams) => Promise<void>
}

// --- Singleton DuckDB instance ---

/** Where the build serves DuckDB's extensions, as `<version>/<platform>/<name>.duckdb_extension.wasm` */
const DUCKDB_EXTENSIONS_PATH = '/vendor/duckdb-extensions'

let dbInstance: AsyncDuckDB | null = null
let dbInitPromise: Promise<AsyncDuckDB> | null = null

/** The page's one DuckDB-WASM instance, started on first use. */
export async function getDB(): Promise<AsyncDuckDB> {
  if (dbInstance) return dbInstance
  if (dbInitPromise) return dbInitPromise

  dbInitPromise = (async () => {
    const duckdb = await import('@duckdb/duckdb-wasm')

    // Emitted as build assets rather than copied into `public/`, so the 34 MB
    // these two files weigh gets what every other asset already has: a
    // content-hashed name under `/_next/static/`, `immutable` caching, and a
    // 404 that Next marks `no-store`.
    //
    // Served from `public/` none of that holds. The path is fixed, so it cannot
    // be immutable without pinning stale bytes; and a URL for a version the
    // container never shipped — ordinary during a rolling deploy — falls to the
    // catch-all page, which answers 200 with HTML. Under an `immutable` header
    // that answer is what the edge and every browser keep, for a year.
    //
    // The base build only, not the threaded one: that needs the page to be
    // cross-origin isolated (COOP/COEP), which would stop the third-party
    // frames, tiles and scripts the pages carry, for little on data this small.
    // The base build loads `wasm_eh` extensions, the platform the build serves
    // (vendor/duckdb-extensions/manifest.json); the threaded one wants others.
    const bundles: DuckDBBundles = {
      base: {
        mainModule: new URL('@duckdb/duckdb-wasm/dist/duckdb-base.wasm', import.meta.url).href,
        mainWorker: new URL(
          '@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js',
          import.meta.url
        ).href,
      },
    }

    const bundle = await duckdb.selectBundle(bundles)
    const worker = new Worker(bundle.mainWorker!)
    const logger = new duckdb.ConsoleLogger()
    const db = new duckdb.AsyncDuckDB(logger, worker)
    await db.instantiate(bundle.mainModule)
    // The extensions a query loads (parquet, json, icu) from this origin, where
    // the build put them (scripts/fetch-duckdb-extensions.mjs), not DuckDB's
    // own repository: out of reach on a closed network, and a third party
    await db.open({ extensionRepository: new URL(DUCKDB_EXTENSIONS_PATH, location.href).href })

    dbInstance = db
    return db
  })().catch((err) => {
    // Allow retry on next call if WASM loading fails (e.g. network hiccup)
    dbInitPromise = null
    throw err
  })

  return dbInitPromise
}

// --- SQL helpers ---

/** Arrow type ids for the temporal columns (apache-arrow `Type.Date` / `Type.Timestamp`). */
const ARROW_DATE = 8
const ARROW_TIMESTAMP = 10
/** And for DECIMAL, whose value prints as its unscaled integer (`1.5` as `15`). */
const ARROW_DECIMAL = 7

/** A DECIMAL's unscaled digits as the number they spell, trailing fraction zeros dropped as the hyparquet preview shows them. */
export function decimalText(unscaled: string, scale: number): string {
  if (scale === 0) return unscaled
  const negative = unscaled.startsWith('-')
  const digits = (negative ? unscaled.slice(1) : unscaled).padStart(scale + 1, '0')
  const fraction = digits.slice(-scale).replace(/0+$/, '')
  return `${negative ? '-' : ''}${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ''}`
}

/**
 * Arrow rows as display strings. Shares `formatCell` with the hyparquet preview:
 * both read the same Parquet, and a column typed one way must not read two ways
 * on screen (ADR-046 gave the preview real DATE and TIMESTAMP columns).
 *
 * Arrow hands DATE and TIMESTAMP values back as epoch milliseconds, not `Date`,
 * so left alone they would render as raw numbers where the hyparquet reader
 * shows `2026-08-23 12:00:00`. Rebuilt into `Date` here so `formatCell` reads
 * them the one way.
 */
export function arrowToStringRows(result: ArrowTable, columns: string[]): DisplayRow[] {
  // Which of the two they are is carried through, not just that they are
  // temporal: a TIMESTAMP at midnight has a time of day to show and a DATE
  // does not, and the value alone cannot tell them apart.
  const temporal = new Map(
    result.schema.fields
      .filter((f) => f.typeId === ARROW_DATE || f.typeId === ARROW_TIMESTAMP)
      .map((f) => [f.name, f.typeId === ARROW_DATE ? ('date' as const) : ('datetime' as const)])
  )
  const scales = new Map(
    result.schema.fields
      .filter((f) => f.typeId === ARROW_DECIMAL)
      .map((f) => [f.name, (f.type as unknown as { scale: number }).scale])
  )
  return result.toArray().map((row: Record<string, unknown>) => {
    const obj: DisplayRow = {}
    for (const col of columns) {
      const value = row[col]
      const type = temporal.get(col)
      const scale = scales.get(col)
      obj[col] =
        value == null
          ? null
          : scale !== undefined
            ? decimalText(String(value), scale)
            : type && typeof value === 'number'
              ? formatCell(new Date(value), type)
              : formatCell(value, type)
    }
    return obj
  })
}

// --- Hook ---

export function useDuckDB({ resourceId, enabled }: UseDuckDBOptions): UseDuckDBResult {
  const [ready, setReady] = useState(false)
  const [loading, setLoading] = useState(false)
  const [queryLoading, setQueryLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [columns, setColumns] = useState<string[]>([])
  const [shapes, setShapes] = useState<string[]>([])
  const [totalRows, setTotalRows] = useState(0)
  const [filteredRows, setFilteredRows] = useState(0)
  const [rows, setRows] = useState<DisplayRow[]>([])

  const connRef = useRef<AsyncDuckDBConnection | null>(null)
  const fileNameRef = useRef<string>('')
  const queryIdRef = useRef(0)

  // Initialize DuckDB and load Parquet file
  useEffect(() => {
    if (!enabled) {
      // Disabling demotes the caller to its non-engine rendering: stale
      // ready/error state must not survive it, and re-enabling starts over.
      setReady(false)
      setError(null)
      setLoading(false)
      return
    }

    let cancelled = false
    const abortController = new AbortController()
    const fileName = parquetFileName(resourceId)

    async function init() {
      try {
        setLoading(true)
        setError(null)

        const db = await getDB()
        if (cancelled) return

        // Close stale connection from previous mount
        try {
          await connRef.current?.close()
        } catch {
          // ignore
        }
        connRef.current = null

        if (cancelled) return

        // Fetch and register Parquet file
        const url = tablePreviewUrl(resourceId)
        const res = await clientFetch(url, { signal: abortController.signal })
        if (!res.ok) {
          throw new Error(res.status === 404 ? 'Preview not available' : `HTTP ${res.status}`)
        }
        const buffer = await res.arrayBuffer()
        if (cancelled) return

        const bytes = new Uint8Array(buffer)

        // Validate Parquet magic bytes (PAR1)
        if (
          bytes.length < 4 ||
          bytes[0] !== 0x50 ||
          bytes[1] !== 0x41 ||
          bytes[2] !== 0x52 ||
          bytes[3] !== 0x31
        ) {
          throw new Error('Preview is not a valid Parquet file')
        }

        await db.dropFile(fileName).catch(() => {})
        await db.registerFileBuffer(fileName, bytes)
        fileNameRef.current = fileName
        if (cancelled) {
          db.dropFile(fileName).catch(() => {})
          fileNameRef.current = ''
          return
        }

        // Connect and query first page + count
        const conn = await db.connect()
        if (cancelled) {
          await conn.close().catch(() => {})
          return
        }
        connRef.current = conn

        // Shapes by their type in the file, which the version's schema may not
        // have been read with (ADR-066); the first page reads them as GeoJSON
        const [described, countResult] = await Promise.all([
          conn.query(`DESCRIBE SELECT * FROM '${fileName}'`),
          conn.query(`SELECT COUNT(*) AS cnt FROM '${fileName}'`),
        ])
        const shapeColumns = described
          .toArray()
          .filter((r: { column_type: string }) => /^GEOMETRY\b/i.test(String(r.column_type)))
          .map((r: { column_name: string }) => String(r.column_name))
        const dataResult = await conn.query(
          `SELECT ${selectList(shapeColumns)} FROM '${fileName}' LIMIT 100`
        )
        if (cancelled) return

        const cols = dataResult.schema.fields.map((f) => f.name)
        const total = Number(countResult.toArray()[0].cnt)

        setColumns(cols)
        setShapes(shapeColumns)
        setTotalRows(total)
        setFilteredRows(total)
        setRows(arrowToStringRows(dataResult, cols))
        setReady(true)
        setLoading(false)
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : 'Failed to initialize DuckDB'
          if (!message.includes('abort')) {
            setError(message)
          }
          setLoading(false)
        }
      }
    }

    init()
    return () => {
      cancelled = true
      abortController.abort()
      try {
        connRef.current?.close().catch(() => {})
      } catch {
        // ignore
      }
      connRef.current = null
      // Drop file to free WASM heap — fileNameRef is instance-local,
      // so a new instance can't reuse it anyway
      if (fileNameRef.current) {
        dbInstance?.dropFile(fileNameRef.current).catch(() => {})
        fileNameRef.current = ''
      }
    }
  }, [resourceId, enabled])

  const query = useCallback(
    async (params: DuckDBQueryParams) => {
      if (!connRef.current || columns.length === 0) return

      const id = ++queryIdRef.current

      try {
        setQueryLoading(true)
        setError(null)
        const conn = connRef.current
        const { dataSQL, countSQL } = buildQuery(fileNameRef.current, columns, params, shapes)

        const [dataResult, countResult] = await Promise.all([
          conn.query(dataSQL),
          conn.query(countSQL),
        ])

        // Discard stale results if a newer query was issued
        if (id !== queryIdRef.current) return

        setRows(arrowToStringRows(dataResult, columns))
        setFilteredRows(Number(countResult.toArray()[0].cnt))
      } catch (err) {
        if (id !== queryIdRef.current) return
        setError(err instanceof Error ? err.message : 'Query failed')
      } finally {
        if (id === queryIdRef.current) {
          setQueryLoading(false)
        }
      }
    },
    [columns, shapes]
  )

  return {
    ready,
    loading,
    queryLoading,
    error,
    columns,
    totalRows,
    filteredRows,
    rows,
    query,
  }
}
