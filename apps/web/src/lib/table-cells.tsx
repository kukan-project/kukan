import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { badgeVariants, cn } from '@kukan/ui'
import type { ResourceColumn, ResourceColumnType } from '@kukan/shared'

/**
 * One colour for "this column is the key", shared by every table that says it:
 * the picker's sample, the public preview and the analysis mode. The header is
 * a tint of the brand colour, not of `muted`, because it sits on muted
 * surfaces (sticky headers, row hovers) where a muted mark would vanish.
 */
export const KEY_HEADER_CLASS = 'bg-primary/15 text-foreground'
export const KEY_CELL_CLASS = 'bg-primary/10'

/**
 * A column the reading made, not one of the file's own: a Point's coordinates
 * taken out of its shape (ADR-066), or the point made from a latitude and
 * longitude pair (ADR-073 §10). Its values are set in a lighter colour, not a
 * tint, which row hovers and the key's tint would cover.
 */
export const isAddedColumn = (column?: ResourceColumn): boolean =>
  Boolean(column?.fromShape || column?.fromLocation)
export const ADDED_CELL_CLASS = 'text-muted-foreground'

/**
 * The mark beside an added column's name, the one way every table says it. A
 * span, not the `div` the Badge is: it sits in a sort button and in text.
 */
export function AddedColumnBadge({ className }: { className?: string }) {
  const t = useTranslations('resource')
  return (
    <span
      className={cn(
        badgeVariants({ variant: 'outline' }),
        'font-normal text-muted-foreground',
        className
      )}
      title={t('addedColumnHint')}
    >
      {t('addedColumn')}
    </span>
  )
}

/**
 * A row as a table shows it: each value as display text, or null where the
 * file holds none — which an empty string, a value a file can hold, is not.
 */
export type DisplayRow = Record<string, string | null>

/**
 * A cell with no value. The label is drawn by CSS from an attribute, so it is
 * not the cell's text: copying the table leaves the cell empty rather than
 * pasting the word, and it reads apart from a value that spells the same word
 * by its colour and slant. Screen readers read the drawn label: an `aria-label`
 * here would not be, as a span has no role that takes a name.
 */
export function NullValue({ label, hint }: { label: string; hint: string }) {
  return (
    <span
      data-label={label}
      title={hint}
      className="text-muted-foreground/70 italic select-none before:content-[attr(data-label)]"
    />
  )
}

/** A number rendered the plain way — the only shape the decimal padding fits. */
const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/

function isNumericType(type: ResourceColumnType | undefined): boolean {
  return type === 'integer' || type === 'float' || type === 'decimal'
}

function fractionDigits(text: string): number {
  const dot = text.indexOf('.')
  return dot < 0 ? 0 : text.length - dot - 1
}

/**
 * How a page of rows lays its numeric columns out: which columns right-align,
 * and per float column the widest fraction on the page — the padding target
 * for {@link decimalAligned}. One helper for both table modes, so the same
 * Parquet cannot align two ways.
 */
export function numericLayout<Row>(
  columns: string[],
  schemaColumns: ResourceColumn[] | null | undefined,
  rows: Row[],
  textOf: (row: Row, col: string) => string
): { isNumeric: (col: string) => boolean; maxFractions: Map<string, number> } {
  const types = new Map((schemaColumns ?? []).map((c) => [c.name, c.type]))
  const maxFractions = new Map<string, number>()
  for (const col of columns) {
    const type = types.get(col)
    if (type !== 'float' && type !== 'decimal') continue
    let max = 0
    for (const row of rows) {
      const text = textOf(row, col)
      if (PLAIN_DECIMAL.test(text)) max = Math.max(max, fractionDigits(text))
    }
    maxFractions.set(col, max)
  }
  return { isNumeric: (col) => isNumericType(types.get(col)), maxFractions }
}

/** The one data-cell class both table modes render. */
export function dataCellClass(numeric: boolean, key: boolean): string {
  return `whitespace-nowrap px-4 py-2${numeric ? ' text-right tabular-nums' : ''}${
    key ? ` ${KEY_CELL_CLASS}` : ''
  }`
}

/**
 * The cell text, padded out to `maxFrac` fraction digits with invisible zeros.
 *
 * HTML never implemented aligning a column on its decimal point, so this is the
 * standard substitute: with `tabular-nums` every digit is the same width, and a
 * right-aligned column whose cells all *occupy* the same fraction width lines
 * up on the point. The padding is rendered but invisible, so copying a cell
 * still copies the value as it is.
 */
export function decimalAligned(text: string, maxFrac: number): ReactNode {
  if (maxFrac === 0 || !PLAIN_DECIMAL.test(text)) return text
  const pad = maxFrac - fractionDigits(text)
  if (pad === 0) return text
  return (
    <>
      {text}
      <span className="invisible">
        {text.includes('.') ? '0'.repeat(pad) : `.${'0'.repeat(pad)}`}
      </span>
    </>
  )
}
