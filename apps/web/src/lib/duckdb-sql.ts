export interface ColumnFilter {
  column: string
  operator: 'eq' | 'neq' | 'contains' | 'starts_with' | 'ends_with'
  value: string
}

export interface SortState {
  column: string
  direction: 'ASC' | 'DESC'
}

export interface DuckDBQueryParams {
  sort?: SortState
  filters?: ColumnFilter[]
  searchKeyword?: string
  page: number
  pageSize: number
}

export function parquetFileName(resourceId: string): string {
  return `preview_${resourceId}.parquet`
}

/** Escape for DuckDB standard string literals ('...'). Only single quotes need escaping. */
export function escapeSQL(value: string): string {
  return value.replace(/'/g, "''")
}

/** Escape for ILIKE patterns with ESCAPE '$'. Escapes $, %, _ in the pattern. */
export const LIKE_ESCAPE_CHAR = '$'
export function escapeLike(value: string): string {
  // '$$$$' in replace() produces literal '$$' (JS replace special: $$ → $)
  return escapeSQL(value).replace(/\$/g, '$$$$').replace(/%/g, '$%').replace(/_/g, '$_')
}

export function quoteColumn(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * What `SELECT` reads the file with: every column, a shape as its GeoJSON text
 * (ADR-066) — what the hyparquet reader hands back as an object, and what the
 * table summarizes either way. Its WKB would arrive as bytes.
 */
export function selectList(shapes: string[] = []): string {
  if (shapes.length === 0) return '*'
  const replaced = shapes.map((c) => `ST_AsGeoJSON(${quoteColumn(c)}) AS ${quoteColumn(c)}`)
  return `* REPLACE (${replaced.join(', ')})`
}

/**
 * @param shapes - columns holding a shape, left out of the filters and the
 *   keyword search: cast to text, a shape is its WKB bytes.
 */
export function buildWhereClause(
  columns: string[],
  filters?: ColumnFilter[],
  searchKeyword?: string,
  shapes: string[] = []
): string {
  const conditions: string[] = []
  const shapeSet = new Set(shapes)
  const columnSet = new Set(columns.filter((c) => !shapeSet.has(c)))

  if (filters) {
    for (const f of filters) {
      if (!columnSet.has(f.column) || !f.value) continue
      const col = quoteColumn(f.column)
      const val = escapeSQL(f.value)
      switch (f.operator) {
        case 'eq':
          conditions.push(`CAST(${col} AS VARCHAR) = '${val}'`)
          break
        case 'neq':
          conditions.push(`CAST(${col} AS VARCHAR) != '${val}'`)
          break
        case 'contains':
          conditions.push(
            `CAST(${col} AS VARCHAR) ILIKE '%${escapeLike(f.value)}%' ESCAPE '${LIKE_ESCAPE_CHAR}'`
          )
          break
        case 'starts_with':
          conditions.push(
            `CAST(${col} AS VARCHAR) ILIKE '${escapeLike(f.value)}%' ESCAPE '${LIKE_ESCAPE_CHAR}'`
          )
          break
        case 'ends_with':
          conditions.push(
            `CAST(${col} AS VARCHAR) ILIKE '%${escapeLike(f.value)}' ESCAPE '${LIKE_ESCAPE_CHAR}'`
          )
          break
      }
    }
  }

  if (searchKeyword) {
    const escaped = escapeLike(searchKeyword)
    const colConditions = [...columnSet].map(
      (c) => `CAST(${quoteColumn(c)} AS VARCHAR) ILIKE '%${escaped}%' ESCAPE '${LIKE_ESCAPE_CHAR}'`
    )
    conditions.push(`(${colConditions.join(' OR ')})`)
  }

  return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
}

export function buildQuery(
  fileName: string,
  columns: string[],
  params: DuckDBQueryParams,
  shapes: string[] = []
): { dataSQL: string; countSQL: string } {
  const where = buildWhereClause(columns, params.filters, params.searchKeyword, shapes)
  const { sort } = params
  // A shape has no order (its WKB would sort as bytes)
  const orderBy =
    sort && columns.includes(sort.column) && !shapes.includes(sort.column)
      ? `ORDER BY ${quoteColumn(sort.column)} ${sort.direction === 'DESC' ? 'DESC' : 'ASC'}`
      : ''
  const offset = params.page * params.pageSize

  const dataSQL = `SELECT ${selectList(shapes)} FROM '${fileName}' ${where} ${orderBy} LIMIT ${params.pageSize} OFFSET ${offset}`
  const countSQL = `SELECT COUNT(*) AS cnt FROM '${fileName}' ${where}`

  return { dataSQL, countSQL }
}
