'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import {
  Badge,
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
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
import { DashboardLink } from '@/components/dashboard-link'
import { StackedDateTime } from '@/components/date-time'
import { PageHeader } from '@/components/dashboard/page-header'
import { PaginationControls } from '@/components/dashboard/pagination-controls'
import { RefreshButton } from '@/components/dashboard/refresh-button'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import { buildQuery } from '@/lib/query'
import { SIGN_IN_LOG_PATH, signInLogHref } from '@/lib/sign-in-log'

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

/** The select's value for no filter: Radix refuses an empty one */
const ANY = 'any'

const EVENT_BADGE = {
  'sign-in': 'secondary',
  'sign-in-failed': 'destructive',
  'sign-out': 'outline',
} as const satisfies Record<SignInEvent, string>

/** The last day whose next still has a four-digit year, which the API takes */
const MAX_DATE = '9999-12-30'

/** The viewer's midnight that starts this day, or the next; undefined for no whole date */
function dayStart(date: string, daysLater = 0): string | undefined {
  const start = new Date(`${date}T00:00:00`)
  if (isNaN(start.getTime())) return undefined
  start.setDate(start.getDate() + daysLater)
  return start.toISOString()
}

/**
 * The record of sign-ins (ADR-084 §6), for looking only: who, when, from where,
 * and why one failed. `?user=<name>` in the address narrows it to one user.
 */
export default function AdminSignInLogPage() {
  const t = useTranslations('dashboard.signInLog')
  const tu = useTranslations('dashboard.adminUsers')
  const tc = useTranslations('common')
  const userName = useSearchParams().get('user')

  const [searchQuery, setSearchQuery] = useState('')
  const debouncedQuery = useDebouncedValue(searchQuery)
  const [event, setEvent] = useState<SignInEvent | null>(null)
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  // A year being typed passes through whole dates on the way
  const debouncedFrom = useDebouncedValue(fromDate)
  const debouncedTo = useDebouncedValue(toDate)

  const query = buildQuery({
    user: userName ?? undefined,
    q: userName ? undefined : debouncedQuery,
    event: event ?? undefined,
    from: dayStart(debouncedFrom),
    // To the end of the day chosen
    to: dayStart(debouncedTo, 1),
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
      <PageHeader
        title={t('title')}
        parent={{ href: '/dashboard/admin/users', label: tu('title') }}
      >
        <RefreshButton
          onClick={() => fetchPage(attemptedOffset)}
          disabled={loading}
          spinning={loading}
        />
      </PageHeader>
      <p className="-mt-3 text-sm text-muted-foreground">{t('description')}</p>

      <div className="flex flex-wrap items-center gap-3">
        {userName ? (
          <Badge variant="secondary" className="gap-1 py-1 text-sm">
            {t('filteredUser', { name: userName })}
            <DashboardLink
              href={SIGN_IN_LOG_PATH}
              aria-label={t('clearUser')}
              title={t('clearUser')}
            >
              <X className="h-3.5 w-3.5" />
            </DashboardLink>
          </Badge>
        ) : (
          <Input
            placeholder={t('searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-72"
            aria-label={t('searchPlaceholder')}
          />
        )}
        <Select
          value={event ?? ANY}
          onValueChange={(v) => setEvent(v === ANY ? null : (v as SignInEvent))}
        >
          <SelectTrigger className="w-44" aria-label={t('eventLabel')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('eventAny')}</SelectItem>
            {SIGN_IN_EVENTS.map((e) => (
              <SelectItem key={e} value={e}>
                {t(`event.${e}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex items-center gap-1">
          <Input
            type="date"
            className="w-[150px]"
            max={toDate || MAX_DATE}
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            aria-label={t('from')}
          />
          <span className="text-muted-foreground">-</span>
          <Input
            type="date"
            className="w-[150px]"
            min={fromDate || undefined}
            max={MAX_DATE}
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            aria-label={t('to')}
          />
        </div>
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
                      <>
                        <DashboardLink
                          href={signInLogHref(entry.userName)}
                          title={t('showUser', { name: entry.userName })}
                          className="block truncate font-medium hover:underline"
                        >
                          {entry.userName}
                        </DashboardLink>
                        <div
                          className="truncate text-sm text-muted-foreground"
                          title={entry.userEmail ?? undefined}
                        >
                          {entry.userEmail}
                        </div>
                      </>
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
