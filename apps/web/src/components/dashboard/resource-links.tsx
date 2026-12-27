import Link from 'next/link'

interface ResourceLinksProps {
  packageName: string
  packageTitle?: string | null
  resourceId: string
  resourceName?: string | null
}

/**
 * A resource in a list, under its dataset. The padding makes each link the
 * 24px high that WCAG 2.2 asks for, and the margins take it back, so the row
 * is no taller than its two lines.
 */
export function ResourceLinks({
  packageName,
  packageTitle,
  resourceId,
  resourceName,
}: ResourceLinksProps) {
  return (
    <div className="-mt-1.5 -mb-1 flex flex-col">
      <Link
        href={`/dataset/${packageName}`}
        className="truncate pt-1.5 pb-0.5 text-xs text-muted-foreground hover:underline"
      >
        {packageTitle || packageName}
      </Link>
      <Link
        href={`/dataset/${packageName}/resource/${resourceId}`}
        className="truncate pb-1 hover:underline"
      >
        {resourceName || resourceId.slice(0, 8)}
      </Link>
    </div>
  )
}
