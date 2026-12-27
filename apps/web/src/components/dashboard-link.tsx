import type { ComponentProps } from 'react'
import Link from 'next/link'

/**
 * A link to a dashboard page. Not prefetched: without a `loading.tsx` there is
 * nothing to show early, so Next answers a prefetch with an all but empty
 * payload. The move gets no faster, and the server still handles two requests
 * for every link in view.
 */
export function DashboardLink(props: Omit<ComponentProps<typeof Link>, 'prefetch'>) {
  return <Link {...props} prefetch={false} />
}
