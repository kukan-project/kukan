'use client'

import { Fragment } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Building2,
  ChartColumn,
  Database,
  FilePen,
  HeartPulse,
  KeyRound,
  LayoutDashboard,
  Link2,
  ListTodo,
  LogIn,
  Megaphone,
  ScanSearch,
  ScrollText,
  Settings,
  ShieldCheck,
  Sparkles,
  Tags,
  Users,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import { cn, Separator } from '@kukan/ui'
import { DashboardLink } from '@/components/dashboard-link'
import { useUser } from '@/components/dashboard/user-provider'
import { HEALTH_PATH, MALWARE_SCAN_PATH, URL_HEALTH_PATH } from '@/lib/admin-health'
import { AUDIT_CHANGES_PATH, AUDIT_LOG_PATH, SIGN_IN_LOG_PATH } from '@/lib/audit-log'

/**
 * A dataset open in the editor (not the creation page beside it). The editor
 * puts the dataset's own contents where this sidebar would be (ADR-072
 * decision 2).
 */
const DATASET_EDITOR = /^\/dashboard\/datasets\/(?!new(?:\/|$))[^/]+/

interface SidebarItem {
  href: string
  label: string
  icon: LucideIcon
  exact?: boolean
  /** Pages under this one, listed indented beneath it while it is open */
  children?: SidebarItem[]
}

export function Sidebar() {
  const pathname = usePathname()
  const t = useTranslations('dashboard.sidebar')
  const user = useUser()

  const sidebarItems: SidebarItem[] = [
    { href: '/dashboard', label: t('dashboard'), icon: LayoutDashboard, exact: true },
    { href: '/dashboard/datasets', label: t('datasets'), icon: Database },
    { href: '/dashboard/organizations', label: t('organizations'), icon: Building2 },
    { href: '/dashboard/groups', label: t('categories'), icon: Tags },
  ]

  // People and notices first, then what is happening, what rebuilds derived
  // data, and the site's settings
  const adminItems: SidebarItem[] = [
    {
      href: '/dashboard/admin/users',
      label: t('adminUsers'),
      icon: Users,
      children: [
        { href: '/dashboard/admin/users/sign-in', label: t('adminSignIn'), icon: KeyRound },
      ],
    },
    { href: '/dashboard/admin/announcements', label: t('adminAnnouncements'), icon: Megaphone },
    {
      href: AUDIT_LOG_PATH,
      label: t('adminAuditLog'),
      icon: ScrollText,
      children: [
        { href: SIGN_IN_LOG_PATH, label: t('adminSignInLog'), icon: LogIn },
        { href: AUDIT_CHANGES_PATH, label: t('adminAuditChanges'), icon: FilePen },
      ],
    },
    {
      href: HEALTH_PATH,
      label: t('adminHealth'),
      icon: HeartPulse,
      children: [
        { href: URL_HEALTH_PATH, label: t('adminHealthUrls'), icon: Link2 },
        { href: MALWARE_SCAN_PATH, label: t('adminMalwareScan'), icon: ShieldCheck },
      ],
    },
    { href: '/dashboard/admin/jobs', label: t('adminJobs'), icon: Workflow },
    { href: '/dashboard/admin/queue', label: t('adminQueue'), icon: ListTodo },
    { href: '/dashboard/admin/analytics', label: t('adminAnalytics'), icon: ChartColumn },
    { href: '/dashboard/admin/search', label: t('adminSearch'), icon: ScanSearch },
    { href: '/dashboard/admin/ai', label: t('adminAi'), icon: Sparkles },
    { href: '/dashboard/admin/site', label: t('adminSite'), icon: Settings },
  ]

  const isActive = (href: string, exact?: boolean) => {
    if (exact) return pathname === href
    return pathname === href || pathname.startsWith(`${href}/`)
  }

  // A page with pages under it is the current one only when none of those is
  const isCurrent = (item: SidebarItem) =>
    isActive(item.href, item.exact) && !item.children?.some((child) => isActive(child.href))

  const linkClass = (item: SidebarItem, nested = false) =>
    cn(
      'flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground',
      nested && 'ml-6 py-1.5',
      isCurrent(item) && 'bg-accent text-accent-foreground'
    )

  const renderLink = (item: SidebarItem, nested = false) => (
    <DashboardLink
      key={item.href}
      href={item.href}
      className={linkClass(item, nested)}
      aria-current={isCurrent(item) ? 'page' : undefined}
    >
      <item.icon aria-hidden className="h-4 w-4 shrink-0" />
      {item.label}
    </DashboardLink>
  )

  const renderItem = (item: SidebarItem) => (
    <Fragment key={item.href}>
      {renderLink(item)}
      {isActive(item.href, item.exact) && item.children?.map((child) => renderLink(child, true))}
    </Fragment>
  )

  if (DATASET_EDITOR.test(pathname)) return null

  return (
    <>
      <aside className="hidden w-56 shrink-0 md:block">
        <nav aria-label={t('dashboard')} className="flex flex-col gap-1 py-4">
          {sidebarItems.map(renderItem)}
          {user.sysadmin && (
            <>
              <div className="mt-4 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('adminSection')}
              </div>
              {adminItems.map(renderItem)}
            </>
          )}
        </nav>
      </aside>
      <Separator orientation="vertical" className="hidden md:block" />
    </>
  )
}
