'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Database } from 'lucide-react'
import { Button, Card, CardContent, CardHeader, CardTitle } from '@kukan/ui'
import { DateTime } from '@/components/date-time'
import { clientFetch } from '@/lib/client-api'
import { useQueuedWorkPoll } from '@/hooks/use-queued-work-poll'

/** What `GET /admin/search/pg-status` answers (see `searchTablesStatus` in the API) */
export type PgSearchStatus =
  | { enabled: false }
  | {
      enabled: true
      datasets: { written: number; target: number }
      resources: { withSections: number; withContent: number }
      staleRows: number
      waitingJobs: number
      statsCounted: string | null
      terms: { count: number; maxId: number | null }
      rebuild: {
        created: string
        finished: string | null
        total: number | null
        done: number
        failed: number
        failures: {
          resourceId: string
          resource: string | null
          dataset: string | null
          reason: string
        }[]
      } | null
    }

/**
 * Keyword search's tables on PostgreSQL, written beside OpenSearch on a site
 * that asks (ADR-061 stage 1, spec §6.3): how full they are, the last rebuild,
 * and the button that queues one. Nothing on a site that does not write them.
 * The page fetches the status, so its refresh button reloads this too.
 */
export function PgSearchCard({
  data,
  reload,
}: {
  data: PgSearchStatus | null
  reload: () => Promise<unknown>
}) {
  const t = useTranslations('dashboard.adminSearch')
  const tc = useTranslations('common')
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<boolean | null>(null)
  // Followed while a rebuild is on its way, whoever queued it; the press
  // reloads at once, which shows the one it queued
  const running = !!data?.enabled && !!data.rebuild && !data.rebuild.finished
  useQueuedWorkPoll(reload, running)

  if (!data?.enabled) return null

  async function rebuild() {
    setBusy(true)
    setOutcome(null)
    try {
      const res = await clientFetch('/api/v1/admin/search/pg-rebuild', { method: 'POST' })
      setOutcome(res.ok)
      await reload()
    } catch {
      setOutcome(false)
    } finally {
      setBusy(false)
    }
  }

  const run = data.rebuild
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('pgTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">{t('pgDescription')}</p>
        <ul className="flex flex-col gap-1 text-sm">
          <li>{t('pgDatasets', data.datasets)}</li>
          <li>{t('pgResources', data.resources)}</li>
          <li>{t('pgStale', { count: data.staleRows })}</li>
          <li>{t('pgWaiting', { count: data.waitingJobs })}</li>
          <li>
            {data.statsCounted ? (
              <>
                {t('pgStatsCounted')} <DateTime value={data.statsCounted} />
              </>
            ) : (
              t('pgStatsNever')
            )}
          </li>
          <li>{t('pgTerms', { count: data.terms.count, maxId: data.terms.maxId ?? 0 })}</li>
        </ul>
        {run && (
          <div className="flex flex-col gap-1 text-sm">
            <p>
              {t('pgLastRebuild')} <DateTime value={run.created} />
            </p>
            <p className="text-muted-foreground">
              {run.total === null
                ? t('pgRebuildPreparing')
                : t('pgRebuildProgress', {
                    done: run.done,
                    failed: run.failed,
                    remaining: run.total - run.done - run.failed,
                    total: run.total,
                  })}
            </p>
            {run.finished && (
              <p role="status">
                {t('pgRebuildFinished')} <DateTime value={run.finished} />
              </p>
            )}
            {run.failures.length > 0 && (
              <div className="flex flex-col gap-1 pt-1">
                <p className="font-medium">{t('pgFailuresTitle')}</p>
                <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                  {run.failures.map((f) => (
                    <li key={f.resourceId}>
                      {f.resource
                        ? `${f.dataset ?? ''} / ${f.resource}`
                        : `${t('pgFailureGone')} ${f.resourceId}`}
                      {` — ${f.reason}`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-4">
          <Button variant="outline" onClick={rebuild} disabled={busy}>
            <Database className={`mr-2 h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
            {busy ? tc('queueing') : t('pgRebuildButton')}
          </Button>
          {outcome && (
            <p role="status" className="text-sm text-muted-foreground">
              {t('pgRebuildQueued')}
            </p>
          )}
          {outcome === false && (
            <p role="alert" className="text-sm text-destructive">
              {tc('queueFailed')}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
