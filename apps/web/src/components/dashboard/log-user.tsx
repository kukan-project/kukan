import { DashboardLink } from '@/components/dashboard-link'

/** Whom a log's row is of, the name leading to that user's rows alone */
export function LogUser({
  name,
  email,
  href,
  title,
}: {
  name: string
  email: string | null
  href: string
  title: string
}) {
  return (
    <>
      <DashboardLink
        href={href}
        title={title}
        className="block truncate font-medium hover:underline"
      >
        {name}
      </DashboardLink>
      <div className="truncate text-sm text-muted-foreground" title={email ?? undefined}>
        {email}
      </div>
    </>
  )
}
