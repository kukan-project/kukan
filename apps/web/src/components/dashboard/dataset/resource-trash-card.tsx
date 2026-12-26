'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kukan/ui'
import { clientFetch, readProblem } from '@/lib/client-api'
import { useFetch } from '@/hooks/use-fetch'
import { useProblemMessage } from '@/hooks/use-problem-message'
import { StackedDateTime } from '@/components/date-time'
import { FormatBadge } from '@/components/format-badge'
import { PurgeDate } from '@/components/dashboard/purge-date'
import { DeleteConfirmDialog } from '@/components/dashboard/delete-confirm-dialog'

interface DeletedResource {
  id: string
  name?: string | null
  url?: string | null
  format?: string | null
  /** Null for one deleted before the time was recorded */
  deletedAt?: string | null
}

/** The dataset's deleted resources, to restore or erase. Nothing while there are none. */
export function ResourceTrashCard({
  packageId,
  retentionDays,
  onRestored,
}: {
  packageId: string
  /** The site's days in the trash; null until known */
  retentionDays: number | null
  onRestored: () => void
}) {
  const t = useTranslations('resource')
  const tc = useTranslations('common')
  const describeProblem = useProblemMessage()
  const [version, setVersion] = useState(0)
  const { data } = useFetch<{ items: DeletedResource[]; canPurge: boolean }>(
    `/api/v1/packages/${packageId}/deleted-resources`,
    version
  )
  const [busy, setBusy] = useState(false)
  const [purgeTarget, setPurgeTarget] = useState<DeletedResource | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  async function send(target: DeletedResource, action: 'restore' | 'purge') {
    const fallback = action === 'restore' ? t('failedToRestore') : t('failedToDelete')
    setBusy(true)
    setFailure(null)
    try {
      const res = await clientFetch(`/api/v1/resources/${target.id}/${action}`, { method: 'POST' })
      if (!res.ok) setFailure(describeProblem(await readProblem(res)) ?? fallback)
    } catch {
      setFailure(fallback)
    } finally {
      setBusy(false)
      setPurgeTarget(null)
      setVersion((n) => n + 1)
      // Refused or not: it is restored before what follows it can fail
      if (action === 'restore') onRestored()
    }
  }

  if (!data?.items.length && !failure) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('trashTitle')}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="mb-3 text-sm text-muted-foreground">{t('trashDescription')}</p>
        {failure && (
          <Alert variant="destructive" className="mb-3">
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{tc('name')}</TableHead>
              <TableHead className="whitespace-nowrap">{tc('format')}</TableHead>
              <TableHead className="whitespace-nowrap">{t('trashDeletedAt')}</TableHead>
              {!!retentionDays && (
                <TableHead className="whitespace-nowrap">{tc('purgeDate')}</TableHead>
              )}
              <TableHead className="text-right">{tc('actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data?.items.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="break-all">
                  <div className="font-medium">{r.name || t('unnamed')}</div>
                  {/* Names repeat, and a purge is for good */}
                  <div className="text-xs text-muted-foreground">
                    {/* An upload's is its file name, often the resource's own */}
                    {r.url && r.url !== r.name && <div>{r.url}</div>}
                    <div>ID: {r.id}</div>
                  </div>
                </TableCell>
                <TableCell>{r.format && <FormatBadge format={r.format} />}</TableCell>
                <TableCell className="whitespace-nowrap">
                  {r.deletedAt ? <StackedDateTime value={r.deletedAt} /> : '-'}
                </TableCell>
                {!!retentionDays && (
                  <TableCell className="whitespace-nowrap">
                    <PurgeDate deletedAt={r.deletedAt} retentionDays={retentionDays} />
                  </TableCell>
                )}
                <TableCell className="whitespace-nowrap text-right">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => send(r, 'restore')}
                  >
                    {t('restoreAction')}
                  </Button>
                  {data.canPurge && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      disabled={busy}
                      onClick={() => setPurgeTarget(r)}
                    >
                      {t('purgeAction')}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
      <DeleteConfirmDialog
        open={purgeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPurgeTarget(null)
        }}
        title={t('purgeTitle')}
        description={t('purgeConfirm')}
        target={
          purgeTarget ? `${purgeTarget.name || t('unnamed')} (ID: ${purgeTarget.id})` : undefined
        }
        onConfirm={() => purgeTarget && send(purgeTarget, 'purge')}
        isDeleting={busy}
        confirmLabel={t('purgeAction')}
      />
    </Card>
  )
}
