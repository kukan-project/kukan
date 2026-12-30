'use client'

import { useLocale, useTranslations } from 'next-intl'
import { formatDateTime, useRenderTimeZone } from '@/components/date-time'
import type { AuditLogItem } from '@/lib/audit-log'

/** Shown elsewhere in the row, or of no use to a reader */
const NOT_LISTED = new Set([
  'authMethod',
  'providerId',
  'replacedProviderId',
  'purgedUserId',
  'purgedName',
  'key',
  'sso',
  'name',
  'host',
])

const DATE_KEYS = new Set(['publishedAt', 'expiresAt', 'expires'])
/** Whose values are words of KUKAN's own */
const WORD_KEYS = new Set(['role', 'state'])

/** Whose values are ids. Only these are looked up: a reason is a person's own text */
const NAMED_KEYS = new Set(['ownerOrg', 'packageId', 'userId'])

/** `previous`, or `previousRole`: the value before of `value`, or `role` */
const previousKey = (key: string) =>
  key === 'value' ? 'previous' : `previous${key[0].toUpperCase()}${key.slice(1)}`

/** What an audit log entry kept of the change, in words */
export function AuditChanges({ entry }: { entry: AuditLogItem }) {
  const t = useTranslations('dashboard.auditLog')
  const locale = useLocale()
  const timeZone = useRenderTimeZone()
  const changes = entry.changes ?? {}

  // A key with no words yet is shown as it is written
  const label = (key: string) => (t.has(`change.${key}`) ? t(`change.${key}`) : key)

  const show = (key: string, value: unknown): string => {
    if (value === null || value === undefined || value === '') return t('none')
    if (typeof value === 'boolean') return t(value ? 'yes' : 'no')
    if ((key === 'fields' || key === 'events') && Array.isArray(value)) {
      return new Intl.ListFormat(locale, { type: 'unit' }).format(
        value.map((field) => (t.has(`field.${field}`) ? t(`field.${field}`) : String(field)))
      )
    }
    if (key === 'resourceIds' && Array.isArray(value)) return t('count', { count: value.length })
    if (typeof value === 'object') return JSON.stringify(value)
    const text = String(value)
    if (WORD_KEYS.has(key) && t.has(`word.${text}`)) return t(`word.${text}`)
    if (DATE_KEYS.has(key)) return formatDateTime(text, locale, timeZone)
    if (NAMED_KEYS.has(key)) return entry.names[text] ?? text
    return text
  }

  const lines = Object.keys(changes).filter(
    (key) =>
      !NOT_LISTED.has(key) &&
      !key.startsWith('previous') &&
      // The user a row is about is its target already
      !(key === 'userId' && entry.entityType === 'user')
  )
  if (lines.length === 0) return <span className="text-muted-foreground">–</span>

  return (
    <dl className="flex flex-col gap-0.5">
      {lines.map((key) => {
        const before = previousKey(key)
        const value = show(key, changes[key])
        const text =
          before in changes
            ? t('changed', { before: show(key, changes[before]), after: value })
            : value
        return (
          <div key={key} className="line-clamp-3" title={text}>
            <dt className="mr-2 inline text-muted-foreground">{label(key)}</dt>
            <dd className="inline break-words">{text}</dd>
          </div>
        )
      })}
    </dl>
  )
}
