/**
 * KUKAN Organization Validators
 * CKAN-compatible organization validation schemas
 */

import { z } from 'zod'
import {
  EXTRAS_MAX_CHARS,
  METADATA_LINE_MAX_CHARS,
  METADATA_TEXT_MAX_CHARS,
  METADATA_URL_MAX_CHARS,
  extrasSchema,
} from './metadata-limits'
import { slugNameSchema } from './package'

export const createOrganizationSchema = z.object({
  name: slugNameSchema,
  title: z.string().max(METADATA_LINE_MAX_CHARS).nullish(),
  description: z.string().max(METADATA_TEXT_MAX_CHARS).nullish(),
  imageUrl: z.union([z.url().max(METADATA_URL_MAX_CHARS), z.literal('')]).nullish(),
  extras: extrasSchema(EXTRAS_MAX_CHARS).default({}),
})

export const updateOrganizationSchema = createOrganizationSchema

export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>
export type UpdateOrganizationInput = z.infer<typeof updateOrganizationSchema>
