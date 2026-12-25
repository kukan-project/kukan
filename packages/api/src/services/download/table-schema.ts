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
import { ISO_8601_TIMESTAMP, type ResourceColumn, type ResourceSchema } from '@kukan/shared'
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
function dateFormat({ dateFormat: format }: ResourceColumn): string | undefined {
  // ISO 8601 as the catalog reads it allows a space for the `T`, which the default does not
  if (!format || format === ISO_8601_TIMESTAMP) return 'any'
  return format === '%Y-%m-%d' ? undefined : format
}

function fieldType(column: ResourceColumn): Record<string, unknown> {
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
      return { type: 'date', format: dateFormat(column) }
    case 'timestamp':
      return { type: 'datetime', format: dateFormat(column) }
    default:
      return { type: 'string' }
  }
}

function field(column: ResourceColumn): Record<string, unknown> {
  return {
    name: column.name,
    ...fieldType(column),
    // The commonest marks, all that is kept of them; '' is the default this replaces
    ...(column.noValueMarks && { missingValues: ['', ...column.noValueMarks.examples] }),
  }
}

/** Undefined where the file reads under the standard's defaults. */
function dialect(format: string, schema: ResourceSchema): Record<string, unknown> | undefined {
  const { layout } = schema
  const read = layout ?? schema.dialect
  const delimiter = read?.delimiter ?? (format === 'tsv' ? '\t' : ',')
  // Anything but a single character is the sniffer's word for none
  const given = (char: string | null | undefined, standard: string) =>
    char?.length === 1 && char !== standard
  const found = {
    ...(given(delimiter, ',') && { delimiter }),
    ...(given(read?.quote, '"') && { quoteChar: read!.quote }),
    // Escaped by doubling the quote is the default
    ...(given(read?.escape, read?.quote ?? '"') && { escapeChar: read!.escape }),
    ...(layout?.headerRow === null && { header: false }),
    ...(layout?.headerRow && layout.headerRow > 1 && { headerRows: [layout.headerRow] }),
    // Notes the table was read without, as far as their lines were kept
    ...(schema.droppedLines?.length && { commentRows: schema.droppedLines }),
  }
  return Object.keys(found).length > 0 ? found : undefined
}

/** Null where the file is not a CSV or TSV the catalog has read as a table, as it is now. */
export function tableDescriptor(
  format: string | null,
  target: QueryTarget
): TableDescriptor | null {
  const fmt = format?.toLowerCase()
  if ((fmt !== 'csv' && fmt !== 'tsv') || !isQueryable(target)) return null
  return {
    type: 'table',
    encoding: target.encoding ? ianaEncoding(target.encoding) : undefined,
    dialect: dialect(fmt, target.schema),
    schema: {
      $schema: 'https://datapackage.org/profiles/2.0/tableschema.json',
      // A shape is made from the location columns, and is not in the file
      fields: target.schema.columns.filter((c) => c.type !== 'geometry').map(field),
      primaryKey: shownPrimaryKey(target) ?? undefined,
    },
  }
}
