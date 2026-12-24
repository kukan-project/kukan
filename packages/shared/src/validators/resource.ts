/**
 * KUKAN Resource Validators
 */

import { z } from 'zod'
import { VALIDATION_MESSAGES } from './messages'
import {
  METADATA_LINE_MAX_CHARS,
  METADATA_URL_MAX_CHARS,
  RESOURCE_DESCRIPTION_MAX_CHARS,
  RESOURCE_EXTRAS_MAX_CHARS,
  extrasSchema,
} from './metadata-limits'
import type { ColumnSettings } from '../column-settings'
import { OVERRIDABLE_COLUMN_ROLES, parseSettledType } from '../pipeline-types'
import { checkUrlSafety } from '../url'
import { TYPE_REVIEW_CHOICES } from '../type-changes'

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/

/**
 * A media type, which is served back as the download's Content-Type header, so
 * only what a header can carry. Not held to `type/subtype`: the edit form sends
 * the stored value back, and one a catalog came with ("CSV") would refuse every
 * edit.
 */
const mediaType = z
  .string()
  .max(200)
  .regex(/^[\x20-\x7e]*$/, VALIDATION_MESSAGES.printableAscii)

/** Validate that url is a valid http(s) URL when urlType is not 'upload' */
function refineUrl(data: { url?: string | null; urlType?: string | null }, ctx: z.RefinementCtx) {
  if (!data.url || data.urlType === 'upload') return

  // The URL parser drops tabs and line breaks rather than rejecting them, so a
  // value carrying one would be stored as typed and break the download redirect
  if (CONTROL_CHAR.test(data.url) || !z.url().safeParse(data.url).success) {
    ctx.addIssue({ code: 'custom', message: VALIDATION_MESSAGES.invalidUrl, path: ['url'] })
    return
  }

  // One list, two checks — the policy, and why it is shared, live in `../url`.
  const unsafe = checkUrlSafety(data.url)
  if (unsafe) {
    ctx.addIssue({
      code: 'custom',
      // Branching on `reason` rather than the message: the wording is the
      // shared module's to change, and this side has its own to keep.
      message:
        unsafe.reason === 'protocol'
          ? VALIDATION_MESSAGES.httpOnly
          : VALIDATION_MESSAGES.privateAddress,
      path: ['url'],
    })
  }
}

/** A section label as stored: segments trimmed, empties dropped, `/`-joined; nothing left means null (ADR-050). */
export function normalizeSection(value: string | null | undefined): string | null {
  if (value == null) return null
  const segments = value
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
  return segments.length > 0 ? segments.join('/') : null
}

const sectionLabel = z
  .string()
  .max(METADATA_LINE_MAX_CHARS, VALIDATION_MESSAGES.tooLong)
  .nullable()
  .transform(normalizeSection)

/**
 * The first section name that heads more than one run, or null when every name
 * labels one contiguous run (ADR-050). Runs, not rows: members of a section
 * share its label, so only a *return* of a name after other labels counts.
 */
export function splitSection(labels: readonly (string | null | undefined)[]): string | null {
  const seen = new Set<string>()
  let previous: string | null = null
  for (const raw of labels) {
    const label = raw ?? null
    if (label !== null && label !== previous) {
      if (seen.has(label)) return label
      seen.add(label)
    }
    previous = label
  }
  return null
}

/**
 * What the health checker called its state before it had a column of its own
 * (migration 0035). A deploy runs the new worker beside the old one, which
 * writes them back, so the checker's write and the public projection both take
 * them off (`scrubbedExtras` in `@kukan/db`). Refused as caller keys, so that
 * scrub never eats something a person chose.
 */
export const LEGACY_HEALTH_EXTRAS_KEYS = [
  'healthEtag',
  'healthLastModified',
  'healthError',
  'healthHttpStatus',
  'healthLastFullFetchAt',
] as const

/**
 * The resource fields CKAN itself defines. The CKAN-compatible API spreads
 * `extras` onto the resource's top level, as CKAN does, so a key spelled like
 * one of these would either shadow the real field or vanish behind it.
 */
const CKAN_RESOURCE_FIELDS = [
  'id',
  'package_id',
  'url',
  'url_type',
  'description',
  'format',
  'hash',
  'name',
  'resource_type',
  'mimetype',
  'mimetype_inner',
  'cache_url',
  'cache_last_updated',
  'size',
  'created',
  'last_modified',
  'metadata_modified',
  'position',
  'state',
  'upload',
  'datastore_active',
  'tracking_summary',
] as const

/**
 * Keys a resource's `extras` may not take: the above, and `section`, which the
 * CKAN-compatible API puts on the same top level (ADR-050).
 */
export const RESERVED_RESOURCE_EXTRAS_KEYS: ReadonlySet<string> = new Set([
  ...LEGACY_HEALTH_EXTRAS_KEYS,
  ...CKAN_RESOURCE_FIELDS,
  'section',
])

/** As a dataset's `extras`, less the reserved keys — refused rather than dropped, so a caller hears of it. */
const resourceExtrasSchema = extrasSchema(RESOURCE_EXTRAS_MAX_CHARS).superRefine((extras, ctx) => {
  for (const key of Object.keys(extras)) {
    if (RESERVED_RESOURCE_EXTRAS_KEYS.has(key)) {
      ctx.addIssue({ code: 'custom', message: VALIDATION_MESSAGES.reservedKey, path: [key] })
    }
  }
})

const resourceFieldsSchema = z.object({
  packageId: z.uuid(),
  url: z.string().max(METADATA_URL_MAX_CHARS, VALIDATION_MESSAGES.tooLong).nullish(),
  urlType: z.enum(['upload']).nullish(),
  name: z.string().max(METADATA_LINE_MAX_CHARS, VALIDATION_MESSAGES.tooLong).nullish(),
  description: z
    .string()
    .max(RESOURCE_DESCRIPTION_MAX_CHARS, VALIDATION_MESSAGES.tooLong)
    .nullish(),
  format: z.string().max(100).nullish(),
  mimetype: mediaType.nullish(),
  resourceType: z.string().max(50).nullish(),
  // Absent leaves the stored label alone; null clears it (ADR-050)
  section: sectionLabel.optional(),
  // Replaced whole on update, absent clearing it, as CKAN's resource_update and a dataset's PUT do
  extras: resourceExtrasSchema.optional(),
})

// `size` and `hash` are deliberately absent: the pipeline measures the stored
// object and owns both. Version create gates on the hash and records it
// against the bytes it copies (ADR-043), so a caller-supplied value would
// decide whether versions are ever created.

export const createResourceSchema = resourceFieldsSchema.superRefine(refineUrl)

/** Without packageId — used for nested resource creation under a package route */
export const createResourceBodySchema = resourceFieldsSchema
  .omit({ packageId: true })
  .superRefine(refineUrl)

/** PUT update: same as createResourceBodySchema */
export const updateResourceSchema = createResourceBodySchema

export type CreateResourceInput = z.infer<typeof createResourceSchema>
export type UpdateResourceInput = z.infer<typeof updateResourceSchema>

// Upload flow schemas

export const uploadUrlSchema = z.object({
  filename: z.string().min(1).max(500),
  contentType: mediaType.min(1),
  format: z.string().max(100).optional(),
})

export type UploadUrlInput = z.infer<typeof uploadUrlSchema>

export const uploadCompleteSchema = z.object({
  size: z.number().int().positive().optional(),
})

export type UploadCompleteInput = z.infer<typeof uploadCompleteSchema>

/**
 * A version number as the int4 `resource_version.version` column can hold it.
 * `z.int32()` rather than `.int().positive()`: `Number.isInteger(1e300)` is
 * true, and past the column's range the comparison is a PostgreSQL error
 * instead of the 400 it is.
 */
export const versionNumberSchema = z.int32().min(1)

/**
 * A revert states where it is putting the content, and what it saw (ADR-044 §4).
 *
 * Absolute rather than relative, because "step back one" run twice is not run
 * once: the second pass steps off what the first restored. Naming the
 * destination makes a resend land in the same place, which is the whole of
 * idempotency here — no operation ledger, nothing remembered between attempts.
 *
 * That alone would let a request delayed past a newer upload retract content
 * its caller never saw, so the generation it was looking at comes with it.
 * Idempotency and concurrency control are separate questions and get separate
 * fields: the destination answers "have I already done this", the generation
 * answers "is this still the thing I was shown".
 */
export const revertResourceSchema = z.object({
  /** Version to put the live content on, or null to leave the resource empty —
   *  which is a destination like any other, and idempotent for the same reason. */
  restoreTo: versionNumberSchema.nullable(),
  /** `live_revision` as served with the pipeline status. A UUID, and validated
   *  as one: the takeover compares it as `::uuid`, so anything else is a
   *  PostgreSQL error rather than the 400 it is. */
  ifLiveRevision: z.uuid(),
})

export type RevertResourceInput = z.infer<typeof revertResourceSchema>

/** A review of what a version's reading needs looked at (ii-c §8.4): a choice per column it names. */
export const typeReviewBodySchema = z.object({
  choices: z.record(z.string(), z.enum(TYPE_REVIEW_CHOICES)),
})

/**
 * Reprocess options. Absent means an ordinary run — fetch included.
 *
 * `rebuildOnly` is the safe repair after a revert: it regenerates the
 * derivatives from the object the resource already holds, so a resource
 * reverted because its URL served the wrong thing does not have that content
 * fetched back (ADR-044 §4).
 */
export const runPipelineSchema = z.object({
  rebuildOnly: z.boolean().optional(),
})

export type RunPipelineInput = z.infer<typeof runPipelineSchema>

/**
 * The settled column layer, as a request (spec §6.2).
 *
 * One apply, whatever it settles: §6.5's rule is that a confirm is one version
 * and one copy of the bytes, so the columns a person decided about arrive
 * together rather than one call each. ii-c adds settled types to this same
 * body, which is why it is an object rather than a bare list.
 *
 * **`primaryKey` is required and nullable, not optional.** The body is the whole
 * settled layer — a `PUT` — so "not mentioned" cannot be allowed to mean "leave
 * it alone": that would be a second spelling of "no key" beside `null`, which
 * §6.2 spent a rule removing.
 *
 * **Normalized on the way in**, so what leaves here is already the stored shape:
 * `[]` becomes no key at all, and every reader past this point has one state to
 * handle.
 */
export const columnSettingsBodySchema = z
  .object({
    primaryKey: z
      .array(z.string().min(1, VALIDATION_MESSAGES.keyColumnEmpty))
      .nullable()
      .refine((columns) => columns === null || new Set(columns).size === columns.length, {
        // Duplicates are refused rather than deduplicated: `ON t.a = s.a AND
        // t.a = s.a` is a predicate comparing one column with itself, and what
        // the person meant by naming it twice is not recoverable (spec §6.2).
        message: VALIDATION_MESSAGES.keyColumnRepeated,
      }),
    // Optional where the key is not, so a client that predates roles can still
    // set a key; a PUT replaces the whole setting, so leaving it out clears them
    roles: z.record(z.string().min(1), z.enum(OVERRIDABLE_COLUMN_ROLES)).nullable().optional(),
    // The same for settled types (Versioning ii-c §8.2): a type, or a date type
    // with one of the formats it is read with
    types: z
      .record(
        z.string().min(1),
        z.string().refine((value) => parseSettledType(value) !== null, {
          message: VALIDATION_MESSAGES.settledTypeUnknown,
        })
      )
      .nullable()
      .optional(),
  })
  .transform(({ primaryKey, roles, types }): ColumnSettings => ({
    ...(primaryKey?.length && { primaryKey: primaryKey as [string, ...string[]] }),
    ...(roles && Object.keys(roles).length > 0 && { roles }),
    ...(types && Object.keys(types).length > 0 && { types }),
  }))

export type ColumnSettingsInput = z.infer<typeof columnSettingsBodySchema>

/**
 * What an editor may change about an abstract (ADR-053 §10.2).
 *
 * **Hiding only, for now.** The decision the ADR records is two: text of one's
 * own, and hidden. The override is withheld — it sets the source and leaves
 * the material, coverage and version behind it, so the row goes on describing
 * the sentence it replaced, and every reader has to know which half of the
 * meta to disbelieve. That is to be settled before an editor can produce the
 * state.
 *
 * Hiding carries none of that. It sets one flag, claims nothing about who
 * wrote what, and is the only answer to a generated sentence that should not
 * be on the page — which is why it is not withheld alongside the other.
 * The service still takes both, because the pipeline's guard tests drive its
 * override branch; this schema is what an editor may send.
 */
export const resourceSummaryBodySchema = z
  .object({
    hidden: z.boolean(),
  })
  // `.strict()`, so an override is refused rather than dropped. Zod strips what
  // it does not know by default, which would answer `{ hidden, summary }` with
  // 200 and silently ignore half of it — the worst reading of a withheld
  // feature, since the caller is told their text was accepted.
  .strict()

export type ResourceSummaryInput = z.infer<typeof resourceSummaryBodySchema>

/** `refresh` also rewrites abstracts another model, prompt or language wrote */
export const generateSummariesSchema = z.object({ refresh: z.boolean().optional() }).optional()

/**
 * `formats` narrows the reprocess of every resource to those formats, compared
 * case-insensitively. As many as a site may have: the dashboard sends every
 * format left checked.
 */
export const enqueueAllSchema = z
  .object({ formats: z.array(z.string().trim().min(1).max(50)).min(1).max(500).optional() })
  .optional()

export const reorderResourcesSchema = z.object({
  resourceIds: z.array(z.uuid()).min(1),
  /** Every active resource's label, or none: they ride with the order because a resource update would re-enqueue the pipeline (ADR-050). */
  sections: z
    .array(
      z.object({
        resourceId: z.uuid(),
        section: sectionLabel,
      })
    )
    .optional(),
})

export type ReorderResourcesInput = z.infer<typeof reorderResourcesSchema>

/** One row's section as the reorder body carries it. */
export type ResourceSectionAssignment = NonNullable<ReorderResourcesInput['sections']>[number]
