/**
 * KUKAN User Validators
 * CKAN-compatible user validation schemas
 */

import { z } from 'zod'
import { slugNameSchema } from './package'

export const userNameSchema = slugNameSchema

/** User roles */
export const USER_ROLES = ['user', 'sysadmin'] as const
export type UserRole = (typeof USER_ROLES)[number]
export const userRoleSchema = z.enum(USER_ROLES)

/** Lowercased, as Better Auth stores an address and looks it up at sign-in */
export const userEmailSchema = z.email().max(200).toLowerCase()

/**
 * What a sysadmin sets on a user, creating or changing one. `role` takes no
 * default here: `.partial()` would keep it, and an update naming no role would
 * then demote a sysadmin.
 */
export const userFieldsSchema = z.object({
  name: userNameSchema,
  email: userEmailSchema,
  displayName: z.string().max(200).optional(),
  role: userRoleSchema,
})
