import { ChevronRight } from 'lucide-react'
import { DashboardLink } from '@/components/dashboard-link'

interface PageHeaderProps {
  title: string
  /** The page this one sits under, named before the title and linking back to it */
  parent?: { href: string; label: string }
  children?: React.ReactNode
}

export function PageHeader({ title, parent, children }: PageHeaderProps) {
  return (
    <div className="flex items-center justify-between">
      <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
        {parent && (
          <>
            <DashboardLink
              href={parent.href}
              className="text-muted-foreground transition-colors hover:text-foreground"
            >
              {parent.label}
            </DashboardLink>
            <ChevronRight aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
          </>
        )}
        {title}
      </h1>
      {children}
    </div>
  )
}
