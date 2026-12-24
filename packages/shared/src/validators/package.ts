/**
 * KUKAN Package (Dataset) Validators
 */

import { z } from 'zod'
import { canonicalLicenseId } from '../licenses'
import { VALIDATION_MESSAGES } from './messages'
import {
  EXTRAS_MAX_CHARS,
  METADATA_LINE_MAX_CHARS,
  METADATA_TEXT_MAX_CHARS,
  METADATA_URL_MAX_CHARS,
  extrasSchema,
} from './metadata-limits'
import { createResourceBodySchema } from './resource'

/** package.name (URL slug) contract — single source for the schema below and
 *  for callers that generate names (e.g. AI slug suggestions) */
export const PACKAGE_NAME_PATTERN = /^[a-z0-9._-]+$/
export const PACKAGE_NAME_MIN_LENGTH = 2
export const PACKAGE_NAME_MAX_LENGTH = 100

/** The package-name contract as a predicate — one definition for the API
 *  service, scripts, and anything else that must agree with the schema. */
export function isValidPackageName(name: string): boolean {
  return (
    name.length >= PACKAGE_NAME_MIN_LENGTH &&
    name.length <= PACKAGE_NAME_MAX_LENGTH &&
    PACKAGE_NAME_PATTERN.test(name) &&
    !PATHLESS_NAMES.has(name)
  )
}

/** Names a URL resolves away as a path segment, which no slug may be: see {@link slugNameSchema}. */
const PATHLESS_NAMES: ReadonlySet<string> = new Set(['..'])

/**
 * A tag is reached at `/tag/<name>`, the name as one path segment. Empty, `.`
 * and `..` cannot be one: `/tag/` names no tag, and the URL resolves the two
 * dot segments away (encoded as `%2E` too), opening another page.
 */
export const PATHLESS_TAG_NAMES: readonly string[] = ['', '.', '..']
/**
 * The separators of the tag input (parseTags) and of the list API's tags field,
 * as in CKAN; a name holding one comes back as two tags. A character class, so
 * the sitemap's SQL can test saved names with the same pattern.
 */
export const TAG_SEPARATOR_CLASS = '[,、]'

/** The `tag.name` column's width */
export const TAG_NAME_MAX_CHARS = 200

export const tagNameSchema = z
  .string()
  .max(TAG_NAME_MAX_CHARS, VALIDATION_MESSAGES.tagTooLong)
  .refine((name) => !PATHLESS_TAG_NAMES.includes(name), VALIDATION_MESSAGES.tagName)
  .refine((name) => !new RegExp(TAG_SEPARATOR_CLASS).test(name), VALIDATION_MESSAGES.tagComma)

/** Every row of a dataset list carries its tags, so they are part of its size */
export const MAX_TAGS_PER_PACKAGE = 500

const packageTagsSchema = z
  .array(z.object({ name: tagNameSchema }))
  .max(MAX_TAGS_PER_PACKAGE, VALIDATION_MESSAGES.tooManyTags)

/**
 * How many resources one create may carry. A bound on the one transaction
 * and the fan-out that follows it, not a limit on a dataset: more are added
 * one at a time, up to {@link MAX_ACTIVE_RESOURCES}. Above the largest dataset
 * seen so far by a wide margin.
 */
export const MAX_RESOURCES_PER_PACKAGE = 500

/**
 * How many active resources a dataset may hold. Its detail reads them all, so
 * adding another past this is refused; a dataset already over it keeps what it
 * has, and every other edit.
 */
export const MAX_ACTIVE_RESOURCES = 1_000

const packageResourcesSchema = z.array(createResourceBodySchema).max(MAX_RESOURCES_PER_PACKAGE)

/**
 * The slug-style `name` that packages, organizations, groups and users share.
 * Not `..`: a name is a path segment (`/dataset/<name>`), and the URL resolves
 * that one away, as it does for a tag ({@link PATHLESS_TAG_NAMES}).
 */
export const slugNameSchema = z
  .string()
  .min(PACKAGE_NAME_MIN_LENGTH)
  .max(PACKAGE_NAME_MAX_LENGTH)
  .regex(PACKAGE_NAME_PATTERN, VALIDATION_MESSAGES.nameFormat)
  .refine((name) => !PATHLESS_NAMES.has(name), VALIDATION_MESSAGES.nameDots)

export const createPackageSchema = z.object({
  name: slugNameSchema,
  title: z.string().max(METADATA_LINE_MAX_CHARS).nullish(),
  notes: z.string().max(METADATA_TEXT_MAX_CHARS).nullish(),
  url: z.union([z.url().max(METADATA_URL_MAX_CHARS), z.literal('')]).nullish(),
  version: z.string().max(100).nullish(),
  licenseId: z.string().max(100).transform(canonicalLicenseId).nullish(),
  author: z.string().max(METADATA_LINE_MAX_CHARS).nullish(),
  authorEmail: z.union([z.email().max(METADATA_LINE_MAX_CHARS), z.literal('')]).nullish(),
  maintainer: z.string().max(METADATA_LINE_MAX_CHARS).nullish(),
  maintainerEmail: z.union([z.email().max(METADATA_LINE_MAX_CHARS), z.literal('')]).nullish(),
  ownerOrg: z.uuid(),
  private: z.boolean().default(false),
  type: z.string().max(100).default('dataset'),
  extras: extrasSchema(EXTRAS_MAX_CHARS).default({}),
  tags: packageTagsSchema.default([]),
  groups: z.array(z.object({ name: z.string() })).default([]),
  resources: packageResourcesSchema.default([]),
})

/**
 * PUT: same as create minus resources. No `.default()` — the service must see
 * which keys were sent (drafts get partial updates, active packages keep
 * full-replacement semantics; ADR-039). `ownerOrg: null` clears a draft's org.
 * `name: null` on a draft regenerates the placeholder (back to "unnamed").
 */
export const updatePackageSchema = createPackageSchema
  .omit({
    resources: true,
    private: true,
    type: true,
    extras: true,
    tags: true,
    groups: true,
    name: true,
    ownerOrg: true,
  })
  .extend({
    name: createPackageSchema.shape.name.nullable().optional(),
    ownerOrg: z.uuid().nullable().optional(),
    private: z.boolean().optional(),
    type: z.string().max(100).optional(),
    extras: extrasSchema(EXTRAS_MAX_CHARS).optional(),
    tags: packageTagsSchema.optional(),
    groups: z.array(z.object({ name: z.string() })).optional(),
  })

/**
 * Draft creation (POST /packages/drafts): every field is optional — name gets a
 * placeholder and ownerOrg stays unset until publish (ADR-039).
 */
export const createDraftPackageSchema = updatePackageSchema.extend({
  resources: packageResourcesSchema.optional(),
})

/**
 * Restore (POST /packages/:nameOrId/restore): the body is optional. Deletion is
 * an emergency measure, so `private` brings the dataset back off the site, to be
 * fixed and then published through the ordinary visibility flag.
 */
export const restorePackageSchema = z.object({ private: z.boolean().optional() })

/** Placeholder name auto-assigned to drafts; publishing requires replacing it (ADR-039) */
export const DRAFT_NAME_PLACEHOLDER_RE = /^untitled-[0-9a-f]{8}$/

/** True when the name is still the auto-generated draft placeholder (ADR-039) */
export function isDraftPlaceholderName(name: string): boolean {
  return DRAFT_NAME_PLACEHOLDER_RE.test(name)
}

export type DraftPublishBlocker = 'name' | 'org' | 'license'

/**
 * Publish preconditions for a draft (ADR-039): a real name (not the
 * placeholder), an owner organization and a license. Single source of truth
 * for the server-side publish validation and the publish button UI.
 */
export function draftPublishBlockers(pkg: {
  name: string
  ownerOrg?: string | null
  licenseId?: string | null
}): DraftPublishBlocker[] {
  const blockers: DraftPublishBlocker[] = []
  if (isDraftPlaceholderName(pkg.name)) blockers.push('name')
  if (!pkg.ownerOrg) blockers.push('org')
  if (!pkg.licenseId) blockers.push('license')
  return blockers
}

export type CreatePackageInput = z.infer<typeof createPackageSchema>
export type UpdatePackageInput = z.infer<typeof updatePackageSchema>
export type RestorePackageInput = z.infer<typeof restorePackageSchema>
export type CreateDraftPackageInput = z.infer<typeof createDraftPackageSchema>
