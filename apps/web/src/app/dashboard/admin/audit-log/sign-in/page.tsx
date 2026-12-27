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
  SIGN_IN_EVENTS,
  type SignInEvent,
  type SignInFailureReason,
  type SignInMethod,
} from '@kukan/shared'
import { StackedDateTime } from '@/components/date-time'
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
import { buildQuery } from '@/lib/query'
import { AUDIT_LOG_PATH, signInLogHref } from '@/lib/audit-log'

interface SignInLogItem {
  id: number
  event: SignInEvent
  method: SignInMethod | null
  reason: SignInFailureReason | null
  userId: string | null
  userName: string | null
  userEmail: string | null
  ipAddress: string | null
  userAgent: string | null
  createdAt: string
}

const EVENT_BADGE = {
  'sign-in': 'secondary',
  'sign-in-failed': 'destructive',
  'sign-out': 'outline',
} as const satisfies Record<SignInEvent, string>

/**
 * The record of sign-ins (ADR-084 §6), for looking only: who, when, from where,
 * and why one failed. `?user=<name>` in the address narrows it to one user.
 */
export default function AdminSignInLogPage() {
  const t = useTranslations('dashboard.signInLog')
  const ts = useTranslations('dashboard.sidebar')
  const tc = useTranslations('common')
  const userName = useSearchParams().get('user')

  const [searchQuery, setSearchQuery] = useState('')
  const debouncedQuery = useDebouncedValue(searchQuery)
  const [event, setEvent] = useState<SignInEvent | null>(null)
  const period = useDayRange()

  const query = buildQuery({
    user: userName ?? undefined,
    q: userName ? undefined : debouncedQuery,
    event: event ?? undefined,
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
  } = usePaginatedFetch<SignInLogItem>(`/api/v1/admin/sign-in-log${query ? `?${query}` : ''}`)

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
            clearHref={signInLogHref()}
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
        <FilterSelect
          value={event}
          onChange={setEvent}
          options={SIGN_IN_EVENTS}
          optionLabel={(option) => t(`event.${option}`)}
          anyLabel={t('eventAny')}
          label={t('eventLabel')}
          className="w-44"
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
          <Table className="min-w-[890px] table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead className="w-[130px]">{t('colTime')}</TableHead>
                <TableHead>{t('colUser')}</TableHead>
                <TableHead className="w-[230px]">{t('colEvent')}</TableHead>
                <TableHead className="w-[180px]">{t('colIp')}</TableHead>
                <TableHead className="w-[150px]">{t('colUserAgent')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((entry) => (
                <TableRow key={entry.id}>
                  <TableCell className="text-sm text-muted-foreground">
                    <StackedDateTime value={entry.createdAt} />
                  </TableCell>
                  <TableCell>
                    {entry.userName ? (
                      <LogUser
                        name={entry.userName}
                        email={entry.userEmail}
                        href={signInLogHref(entry.userName)}
                        title={t('showUser', { name: entry.userName })}
                      />
                    ) : (
                      <span className="text-sm text-muted-foreground">
                        {t(entry.reason === 'unknown-user' ? 'unknownUser' : 'purgedUser')}
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={EVENT_BADGE[entry.event]}>{t(`event.${entry.event}`)}</Badge>
                      {entry.method && (
                        <span className="text-sm">{t(`method.${entry.method}`)}</span>
                      )}
                    </div>
                    {entry.reason && (
                      <div className="mt-1 whitespace-normal text-sm text-muted-foreground">
                        {t(`reason.${entry.reason}`)}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="break-all whitespace-normal font-mono text-xs">
                    {entry.ipAddress ?? '–'}
                  </TableCell>
                  <TableCell>
                    <div
                      className="truncate text-sm text-muted-foreground"
                      title={entry.userAgent ?? undefined}
                    >
                      {entry.userAgent ?? '–'}
                    </div>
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
