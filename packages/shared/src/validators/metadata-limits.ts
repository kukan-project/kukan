/**
 * How large one row's metadata may be.
 *
 * Lists and detail pages read whole rows, many at a time, so a row's size is
 * bounded where it is written. Set far above what a catalog holds in practice:
 * a value written before the limits is held to them when its row is next
 * saved, so they must not be numbers a real one meets.
 */

import { z } from 'zod'
import { VALIDATION_MESSAGES } from './messages'

/** A title, a name, a section, a person or organization in charge, an email address */
export const METADATA_LINE_MAX_CHARS = 2_000

export const METADATA_URL_MAX_CHARS = 8_000

/** The description of a dataset, an organization or a category (Markdown) */
export const METADATA_TEXT_MAX_CHARS = 30_000

/** A resource's description: smaller, since a detail page reads every resource's */
export const RESOURCE_DESCRIPTION_MAX_CHARS = 10_000

/** `extras`, measured as JSON */
export const EXTRAS_MAX_CHARS = 50_000
export const RESOURCE_EXTRAS_MAX_CHARS = 20_000

export const extrasSchema = (maxChars: number) =>
  z
    .record(z.string(), z.unknown())
    .refine(
      (extras) => JSON.stringify(extras).length <= maxChars,
      VALIDATION_MESSAGES.extrasTooLarge
    )
