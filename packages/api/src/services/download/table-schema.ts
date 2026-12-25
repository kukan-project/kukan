/**
 * A CSV's columns as a Table Schema, with what a reader needs to open the file
 * the way the catalog did: its encoding and dialect (ADR-080 decision 8).
 *
 * The schema describes the file as published, not the table KUKAN made of it.
 * So where the catalog accepts more than the standard's default form — a date
 * written `2026/1/5`, `1,234`, a `-` for no value — the field says so; a type
 * alone would have every such value fail.
 *
 * @see https://datapackage.org/standard/table-schema/
 * @see https://datapackage.org/standard/table-dialect/
 */
import {
  charOf,
  ISO_8601_TIMESTAMP,
  isCsvFormat,
  type ResourceColumn,
  type ResourceSchema,
} from '@kukan/shared'
import { ianaEncoding } from '@kukan/shared/encoding-node'
import { isQueryable, shownPrimaryKey, type QueryTarget } from '../pipeline/pipeline-service'

export interface TableDescriptor {
  type: 'table'
  encoding?: string
  dialect?: Record<string, unknown>
  schema: Record<string, unknown>
}

/** The spellings DuckDB reads as a boolean, in the cases people write them in. */
const spellings = (words: string[]) =>
  words.flatMap((w) => [...new Set([w, w[0]!.toUpperCase() + w.slice(1), w.toUpperCase()])])
const TRUE_VALUES = spellings(['true', 't', 'yes', 'y', '1'])
const FALSE_VALUES = spellings(['false', 'f', 'no', 'n', '0'])

/** The format of a date: the one it was read with, or `any` where that was not recorded. */
function dateFormat(format: string | undefined): string | undefined {
  // ISO 8601 as the catalog reads it allows a space for the `T`, which the default does not
  if (!format || format === ISO_8601_TIMESTAMP) return 'any'
  return format === '%Y-%m-%d' ? undefined : format
}

function fieldType(
  column: ResourceColumn,
  layout: ResourceSchema['layout']
): Record<string, unknown> {
  // A settled column has its own; the file's is what the inferred ones were read with
  const inferred = column.settled ? undefined : layout
  // Only a settled number is read with its thousands separated
  const grouped = column.settled && { groupChar: ',' }
  switch (column.type) {
    case 'integer':
      return { type: 'integer', ...grouped }
    case 'float':
    case 'decimal':
      return { type: 'number', ...grouped }
    case 'boolean':
      return { type: 'boolean', trueValues: TRUE_VALUES, falseValues: FALSE_VALUES }
    case 'date':
      return { type: 'date', format: dateFormat(column.dateFormat ?? inferred?.dateFormat) }
    case 'timestamp':
      return {
        type: 'datetime',
        format: dateFormat(column.dateFormat ?? inferred?.timestampFormat),
      }
    default:
      return { type: 'string' }
  }
}

function field(column: ResourceColumn, layout: ResourceSchema['layout']): Record<string, unknown> {
  return {
    name: column.name,
    ...fieldType(column, layout),
    // The commonest marks, all that is kept of them; '' is the default this replaces
    ...(column.noValueMarks && { missingValues: ['', ...column.noValueMarks.examples] }),
    // Settled by a person, by the catalog's own name: `number` is two of its types.
    // A date whose format was left undecided is still read as text, not on its type
    ...(column.settled && !column.dateFormatUndecided && { 'kukan:settled': column.type }),
  }
}

/** Undefined where the file reads under the standard's defaults. */
function dialect(format: string, schema: ResourceSchema): Record<string, unknown> | undefined {
  const { dialect: read, layout, droppedLines } = schema
  const tsv = format === 'tsv'
  const delimiter = charOf(read?.delimiter ?? (tsv ? '\t' : ','))
  const quote = charOf(read?.quote)
  const escape = charOf(read?.escape)
  const found = {
    // Said of every TSV: a tool may take the tab from the format
    ...(delimiter && (tsv || delimiter !== ',') && { delimiter }),
    ...(quote && quote !== '"' && { quoteChar: quote }),
    // Escaped by doubling the quote is the default
    ...(escape && escape !== (quote ?? '"') && { escapeChar: escape }),
    ...(layout?.headerRow === null && { header: false }),
    ...(layout?.headerRow && layout.headerRow > 1 && { headerRows: [layout.headerRow] }),
    // Notes the table was read without, as far as their lines were kept
    ...(droppedLines?.length && { commentRows: droppedLines }),
  }
  return Object.keys(found).length > 0 ? found : undefined
}

/**
 * The encoding under a name that reads all of the file. What a decoder calls
 * Shift_JIS is Windows-31J (WHATWG), which has the `①` and `髙` that files saved
 * from Excel hold; the stricter set of that name fails on them.
 */
function encodingName(encoding: string): string {
  const name = ianaEncoding(encoding)
  return name === 'shift_jis' ? 'windows-31j' : name
}

/** Null where the file is not a CSV or TSV the catalog has read as a table, as it is now. */
export function tableDescriptor(
  format: string | null,
  target: QueryTarget
): TableDescriptor | null {
  if (!format || !isCsvFormat(format) || !isQueryable(target)) return null
  const { layout, columns } = target.schema
  return {
    type: 'table',
    encoding: target.encoding ? encodingName(target.encoding) : undefined,
    dialect: dialect(format.toLowerCase(), target.schema),
    schema: {
      $schema: 'https://datapackage.org/profiles/2.0/tableschema.json',
      // A shape is made from the location columns, and is not in the file
      fields: columns.filter((c) => c.type !== 'geometry').map((c) => field(c, layout)),
      primaryKey: shownPrimaryKey(target) ?? undefined,
    },
  }
}
