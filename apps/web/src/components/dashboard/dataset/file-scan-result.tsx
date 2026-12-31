'use client'

import { useTranslations } from 'next-intl'
import type { FileScanResult, FileScanView, UnscannableReason } from '@kukan/shared'
import { DateTime } from '@/components/date-time'

const REASON_KEYS: Record<UnscannableReason, string> = {
  encrypted: 'resultEncrypted',
  'limits-exceeded': 'resultLimitsExceeded',
  'timed-out': 'resultTimedOut',
}

function resultKey(result: FileScanResult | null | undefined): string {
  if (!result) return 'resultNone'
  const { status, reason, released } = result
  if (status === 'clean') return 'resultClean'
  if (status === 'infected') return released ? 'resultReleased' : 'resultInfected'
  return reason ? REASON_KEYS[reason] : 'resultUnscannable'
}

/** What the malware scan of the resource's file came to (ADR-088), for its editors */
export function FileScanResultLine({ scan }: { scan: FileScanView | null }) {
  const t = useTranslations('resource.fileScan')
  const pending = scan?.block === 'pending'
  const result = scan?.result
  if (!pending && result === undefined) return null
  return (
    <p className="text-sm">
      {t('result', {
        result: t(pending ? 'resultPending' : resultKey(result)),
      })}
      {result && (
        <span className="ml-2 text-muted-foreground">
          <DateTime value={result.scannedAt} />
        </span>
      )}
    </p>
  )
}
