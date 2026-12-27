'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kukan/ui'
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  type AuditAction,
  type AuditEntityType,
} from '@kukan/shared'
import { DashboardLink } from '@/components/dashboard-link'
import { StackedDateTime } from '@/components/date-time'
import { AuditChanges } from '@/components/dashboard/audit-changes'
import {
  DayRange,
  FilterBadge,
  FilterSelect,
  useDayRange,
} from '@/components/dashboard/log-filters'
import { LogUser } from '@/components/dashboard/log-user'
import { PageHeader } from '@/components/dashboard/page-header'
import { PaginationControls } from '@/components/dashboard/pagination-controls'
import { RefreshButton } from '@/components/dashboard/refresh-button'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import { AUDIT_LOG_PATH, auditChangesHref, auditTarget, type AuditLogItem } from '@/lib/audit-log'
import { buildQuery } from '@/lib/query'

/**
 * The audit log (ADR-085 §5), for looking only: who changed what, and when.
 * `?user=<name>` and `?target=<id>` in the address narrow it to one person, to
 * one target.
 */
export default function AdminAuditChangesPage() {
  const t = useTranslations('dashboard.auditLog')
  const ts = useTranslations('dashboard.sidebar')
  const tc = useTranslations('common')
  const searchParams = useSearchParams()
  const userName = searchParams.get('user')
  const target = searchParams.get('target')

  const [searchQuery, setSearchQuery] = useState('')
  const debouncedQuery = useDebouncedValue(searchQuery)
  const [targetQuery, setTargetQuery] = useState('')
  const debouncedTarget = useDebouncedValue(targetQuery)
  const [entityType, setEntityType] = useState<AuditEntityType | null>(null)
  const [action, setAction] = useState<AuditAction | null>(null)
  const period = useDayRange()

  const query = buildQuery({
    user: userName ?? undefined,
    q: userName ? undefined : debouncedQuery,
    target: target ?? debouncedTarget.trim(),
    entityType: entityType ?? undefined,
    action: action ?? undefined,
    ...period.query,
  })

  const {
    items,
    loading,
    error,
    fetchPage,
    offset,
    attemptedOffset,
    total,
    pageSize,
    totalPages,
    currentPage,
  } = usePaginatedFetch<AuditLogItem>(`/api/v1/admin/audit-log${query ? `?${query}` : ''}`)

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('title')} parent={{ href: AUDIT_LOG_PATH, label: ts('adminAuditLog') }}>
        <RefreshButton
          onClick={() => fetchPage(attemptedOffset)}
          disabled={loading}
          spinning={loading}
        />
      </PageHeader>
      <p className="-mt-3 text-sm text-muted-foreground">{t('description')}</p>

      <div className="flex flex-wrap items-center gap-3">
        {userName ? (
          <FilterBadge
            label={t('filteredUser', { name: userName })}
            clearHref={auditChangesHref({ target })}
            clearLabel={t('clearUser')}
          />
        ) : (
          <Input
            placeholder={t('searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-72"
            aria-label={t('searchPlaceholder')}
          />
        )}
        {target ? (
          <FilterBadge
            label={t('filteredTarget', {
              name: nameOf(target, items) ?? target,
            })}
            clearHref={auditChangesHref({ user: userName })}
            clearLabel={t('clearTarget')}
          />
        ) : (
          <Input
            placeholder={t('targetPlaceholder')}
            value={targetQuery}
            onChange={(e) => setTargetQuery(e.target.value)}
            className="w-72"
            aria-label={t('targetPlaceholder')}
          />
        )}
        <FilterSelect
          value={entityType}
          onChange={setEntityType}
          options={AUDIT_ENTITY_TYPES}
          optionLabel={(option) => t(`entity.${option}`)}
          anyLabel={t('entityAny')}
          label={t('entityLabel')}
          className="w-44"
        />
        <FilterSelect
          value={action}
          onChange={setAction}
          options={AUDIT_ACTIONS}
          optionLabel={(option) => t(`action.${option}`)}
          anyLabel={t('actionAny')}
          label={t('actionLabel')}
          className="w-52"
        />
        <DayRange days={period.days} fromLabel={t('from')} toLabel={t('to')} />
      </div>

      {loading && !items.length ? (
        <p className="py-12 text-center text-muted-foreground">{tc('loading')}</p>
      ) : error ? (
        <div className="flex flex-col items-center gap-2 py-12">
          <p className="text-muted-foreground">{tc('fetchError')}</p>
          <Button variant="outline" size="sm" onClick={() => fetchPage(attemptedOffset)}>
            {tc('retry')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="py-12 text-center text-muted-foreground">{t('empty')}</p>
      ) : (
        <>
          <Table className="min-w-[960px] table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead className="w-[130px]">{t('colTime')}</TableHead>
                <TableHead className="w-[190px]">{t('colActor')}</TableHead>
                <TableHead className="w-[170px]">{t('colAction')}</TableHead>
                <TableHead>{t('colTarget')}</TableHead>
                <TableHead>{t('colDetails')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((entry) => (
                <TableRow key={entry.id} className="align-top">
                  <TableCell className="text-sm text-muted-foreground">
                    <StackedDateTime value={entry.createdAt} />
                  </TableCell>
                  <TableCell>
                    <Actor entry={entry} target={target} />
                  </TableCell>
                  <TableCell className="whitespace-normal text-sm">
                    {t(`action.${entry.action}`)}
                  </TableCell>
                  <TableCell>
                    <Target entry={entry} user={userName} />
                  </TableCell>
                  <TableCell className="whitespace-normal text-sm">
                    <AuditChanges entry={entry} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <PaginationControls
            offset={offset}
            total={total}
            pageSize={pageSize}
            totalPages={totalPages}
            currentPage={currentPage}
            onPageChange={fetchPage}
          />
        </>
      )}
    </div>
  )
}

function Actor({ entry, target }: { entry: AuditLogItem; target: string | null }) {
  const t = useTranslations('dashboard.auditLog')
  const method = entry.changes?.authMethod
  if (!entry.userName) {
    return (
      <span className="whitespace-normal text-sm text-muted-foreground">
        {method === 'system' || method === 'cli' ? t(`actor.${method}`) : t('purgedUser')}
      </span>
    )
  }
  return (
    <>
      <LogUser
        name={entry.userName}
        email={entry.userEmail}
        href={auditChangesHref({ user: entry.userName, target })}
        title={t('showUser', { name: entry.userName })}
      />
      {(method === 'token' || method === 'sso') && (
        <Badge variant="outline" className="mt-1">
          {t(`method.${method}`)}
        </Badge>
      )}
    </>
  )
}

/** What these entries call an id: its name today, or the one its purge kept */
function nameOf(id: string, items: AuditLogItem[]): string | null {
  for (const entry of items) {
    const about = auditTarget(entry)
    const name = entry.names[id] ?? (about.id === id ? about.name : null)
    if (name) return name
  }
  return null
}

function Target({ entry, user }: { entry: AuditLogItem; user: string | null }) {
  const t = useTranslations('dashboard.auditLog')
  const { id, name } = auditTarget(entry)
  const shown = name ?? id
  return (
    <>
      <div className="text-sm text-muted-foreground">{t(`entity.${entry.entityType}`)}</div>
      {id && shown && (
        <DashboardLink
          href={auditChangesHref({ user, target: id })}
          title={t('showTarget', { name: shown })}
          className={
            name
              ? 'block truncate font-medium hover:underline'
              : 'block truncate font-mono text-xs hover:underline'
          }
        >
          {shown}
        </DashboardLink>
      )}
    </>
  )
}
