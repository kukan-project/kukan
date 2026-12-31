import { useEffect, useState } from 'react'
import type { FileScanView } from '@kukan/shared'
import { useFetch } from './use-fetch'

const RECHECK_MIN_MS = 3_000
const RECHECK_MAX_MS = 30_000
/** About two minutes' worth */
const UNHELD_RECHECKS = 6

/**
 * What the malware scan says of the file a resource serves (ADR-088), asked
 * again, ever further apart, while the scan is or may be on. Null until the
 * first answer, and for a `null` resource. `version` asks anew. `afterRun`: a run
 * was seen to end, whose scan nothing announces where the file is not held.
 */
export function useFileScan(
  resourceId: string | null,
  version: number | string = 0,
  afterRun = false
): FileScanView | null {
  const asked = `${resourceId}:${version}`
  const [polls, setPolls] = useState({ asked, count: 0 })
  const count = polls.asked === asked ? polls.count : 0
  const { data, loading, error } = useFetch<FileScanView>(
    resourceId && `/api/v1/resources/${encodeURIComponent(resourceId)}/file-scan`,
    `${version}:${count}`
  )

  // Whatever the last result: the same content fetched again is scanned again
  const mayBeScanned = afterRun && data?.result !== undefined && count < UNHELD_RECHECKS
  // An answer that did not come says nothing of the scan being over
  const waiting = !loading && (error || data?.block === 'pending' || mayBeScanned)
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(
      () => setPolls({ asked, count: count + 1 }),
      Math.min(RECHECK_MIN_MS * 2 ** count, RECHECK_MAX_MS)
    )
    return () => clearTimeout(timer)
  }, [waiting, asked, count])

  return data
}
