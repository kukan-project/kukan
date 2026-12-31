'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, AlertDescription, Button } from '@kukan/ui'
import type { FileScanView } from '@kukan/shared'
import { clientFetch } from '@/lib/client-api'
import { useUser } from '@/components/dashboard/user-provider'
import { DeleteConfirmDialog } from '@/components/dashboard/delete-confirm-dialog'
import { DateTime } from '@/components/date-time'

/**
 * That the resource's file is not served for its malware scan, and what was
 * found (ADR-088). A sysadmin who judged the find false serves it again from here.
 */
export function FileScanAlert({
  resourceId,
  scan,
  onReleased,
}: {
  resourceId: string
  scan: FileScanView | null
  onReleased: () => void
}) {
  const t = useTranslations('resource.fileScan')
  if (!scan?.block) return null
  if (scan.block === 'pending') {
    return (
      <Alert role="status">
        <AlertDescription>{t('pending')}</AlertDescription>
      </Alert>
    )
  }
  return (
    <InfectedAlert
      // A confirmation is of the file it was asked for
      key={scan.result?.hash}
      resourceId={resourceId}
      result={scan.result}
      onReleased={onReleased}
    />
  )
}

function InfectedAlert({
  resourceId,
  result,
  onReleased,
}: {
  resourceId: string
  result: FileScanView['result']
  onReleased: () => void
}) {
  const t = useTranslations('resource.fileScan')
  const { sysadmin } = useUser()
  const [state, setState] = useState<'idle' | 'confirming' | 'busy' | 'failed'>('idle')
  const busy = state === 'busy'
  const release = async () => {
    setState('busy')
    try {
      const res = await clientFetch(
        `/api/v1/resources/${encodeURIComponent(resourceId)}/file-scan/release`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash: result!.hash }),
        }
      )
      if (!res.ok) throw new Error()
      setState('idle')
      onReleased()
    } catch {
      setState('failed')
    }
  }

  return (
    <Alert variant="destructive">
      <AlertDescription className="flex flex-col items-start gap-2">
        <p>{t('infected')}</p>
        {result && (
          <p>
            {t('found', { threat: result.threat ?? t('unnamedThreat') })} (
            <DateTime value={result.scannedAt} />)
          </p>
        )}
        <p>{t(sysadmin ? 'infectedSysadmin' : 'infectedEditor')}</p>
        {sysadmin && result && (
          <>
            <Button variant="outline" size="sm" onClick={() => setState('confirming')}>
              {t('release')}
            </Button>
            {state === 'failed' && <p>{t('releaseError')}</p>}
            <DeleteConfirmDialog
              open={busy || state === 'confirming'}
              onOpenChange={(open) => setState(open ? 'confirming' : 'idle')}
              title={t('release')}
              description={t('releaseWarning')}
              confirmLabel={t('releaseConfirm')}
              confirmingLabel={t('releaseConfirm')}
              isDeleting={busy}
              onConfirm={() => void release()}
            />
          </>
        )}
      </AlertDescription>
    </Alert>
  )
}
