/** The audit log (ADR-085): what a row can say, for the table, the API and the screen */

export const AUDIT_ENTITY_TYPES = [
  'package',
  'resource',
  'resource_version',
  'organization',
  'group',
  'announcement',
  'user',
  'api_token',
  'sso_provider',
  'webhook_endpoint',
  'system_setting',
  'catalog',
] as const
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number]

export const AUDIT_ACTIONS = [
  'create',
  'update',
  'publish',
  'revert',
  'delete',
  'restore',
  'purge_request',
  'purge',
  'type_review',
  'member_add',
  'member_update',
  'member_remove',
  'revoke',
  'regenerate-secret',
  'set-password',
  'change-password',
  'sso-link',
  'sso-reserve',
  'sso-reserve-cancel',
  'sso-unlink',
  'delete_all',
  'scan_release',
] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]
