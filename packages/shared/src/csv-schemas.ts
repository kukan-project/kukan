/**
 * The Zod schema of `csv-records.ts`, in a file of its own so that a page that
 * only numbers records does not load Zod (see `pipeline-schemas.ts`).
 */

import { z } from 'zod'

/**
 * The dialect a CSV was read under, as DuckDB sniffed it (`reject_scans`).
 *
 * Anything but a single character means the file has none of that kind — the
 * sniffer reports absence as sentinels like `(empty)`. One shape for the three
 * places that pass it around: the worker persists it on the schema, the API
 * serves it, and the gutter counts records under it.
 */
export const csvDialectSchema = z.object({
  delimiter: z.string(),
  quote: z.string().nullable(),
  escape: z.string().nullable(),
})
export type CsvDialect = z.infer<typeof csvDialectSchema>
