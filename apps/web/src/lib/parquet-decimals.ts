import type { FileMetaData, SchemaElement } from 'hyparquet'

/**
 * DECIMAL columns of the preview Parquet, read to every digit.
 *
 * hyparquet turns a DECIMAL into a JS number by dividing its unscaled integer,
 * which past 2^53 (sixteen digits and up) has already been rounded: a
 * `DECIMAL(17,15)` of `32.964722222222230` comes back `32.964722222222235`. It
 * has no parser to hand the conversion to, so the preview reads those columns
 * as their unscaled integers — the footer passed to it without the DECIMAL
 * mark — and spells them here, as the DuckDB-WASM explorer spells the same
 * file's.
 */

/** A DECIMAL's unscaled digits as the number they spell, trailing fraction zeros dropped. */
export function decimalText(unscaled: string, scale: number): string {
  if (scale === 0) return unscaled
  const negative = unscaled.startsWith('-')
  const digits = (negative ? unscaled.slice(1) : unscaled).padStart(scale + 1, '0')
  const fraction = digits.slice(-scale).replace(/0+$/, '')
  return `${negative ? '-' : ''}${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ''}`
}

/** The physical types a DECIMAL comes back from unconverted as its integer: not BYTE_ARRAY, which reads as text. */
const UNSCALED_TYPES = new Set(['INT32', 'INT64', 'FIXED_LEN_BYTE_ARRAY'])

const isDecimal = (element: SchemaElement) =>
  !element.num_children &&
  UNSCALED_TYPES.has(element.type ?? '') &&
  (element.converted_type === 'DECIMAL' || element.logical_type?.type === 'DECIMAL')

/**
 * The footer to read with, its DECIMAL columns unmarked so that they come back
 * as their unscaled integers, and each such column's scale by name.
 */
export function withUnscaledDecimals(metadata: FileMetaData): {
  metadata: FileMetaData
  scales: Map<string, number>
} {
  const scales = new Map<string, number>()
  const schema = metadata.schema.map((element) => {
    if (!isDecimal(element)) return element
    scales.set(element.name, element.scale ?? 0)
    const { converted_type: _converted, logical_type: _logical, ...rest } = element
    return rest
  })
  return { metadata: scales.size > 0 ? { ...metadata, schema } : metadata, scales }
}

/** An unscaled value as its digits: a number or bigint, or big-endian two's complement bytes. */
function unscaledDigits(value: unknown): string {
  if (!(value instanceof Uint8Array)) return String(value)
  let n = 0n
  for (const byte of value) n = n * 256n + BigInt(byte)
  const bits = BigInt(value.length * 8)
  if (value.length > 0 && n >= 1n << (bits - 1n)) n -= 1n << bits
  return n.toString()
}

/** Rows read under {@link withUnscaledDecimals}, their DECIMAL values spelled out. */
export function spellDecimals(
  rows: Record<string, unknown>[],
  scales: Map<string, number>
): Record<string, unknown>[] {
  if (scales.size === 0) return rows
  return rows.map((row) => {
    const out = { ...row }
    for (const [name, scale] of scales) {
      const value = row[name]
      if (value != null) out[name] = decimalText(unscaledDigits(value), scale)
    }
    return out
  })
}
