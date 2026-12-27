'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Popover, PopoverContent, PopoverTrigger } from '@kukan/ui'
import { useFetch } from '@/hooks/use-fetch'
import { DashboardLink } from '@/components/dashboard-link'

interface Membership {
  id: string
  name: string
  title: string | null
  role: string
}

interface Memberships {
  organizations: Membership[]
  groups: Membership[]
}

/** The member screens' labels for each role */
const ROLE_KEYS: Record<string, 'roleAdmin' | 'roleEditor' | 'roleMember'> = {
  admin: 'roleAdmin',
  editor: 'roleEditor',
  member: 'roleMember',
}

interface MembershipPopoverProps {
  userId: string
  organizationCount: number
  groupCount: number
}

/**
 * How many organizations and categories a user is in, opening onto which
 * ones and the role in each. Fetched on opening: a user may be in many, and
 * the list carries only the counts.
 */
export function MembershipPopover({
  userId,
  organizationCount,
  groupCount,
}: MembershipPopoverProps) {
  const t = useTranslations('dashboard.adminUsers')
  const tc = useTranslations('common')
  // Counts the openings: each fetches afresh, so a change made in another tab shows
  const [opened, setOpened] = useState(0)
  const { data: memberships, error: failed } = useFetch<Memberships>(
    opened ? `/api/v1/admin/users/${userId}/memberships` : null,
    opened
  )

  if (organizationCount === 0 && groupCount === 0) {
    return <span className="text-sm text-muted-foreground">{t('membershipNone')}</span>
  }

  return (
    <Popover onOpenChange={(open) => open && setOpened((n) => n + 1)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex cursor-pointer flex-col items-start text-left text-sm underline decoration-dotted underline-offset-4 hover:text-foreground"
        >
          {/* Organizations above, categories below, as the popover lists them */}
          <span>{t('membershipOrganizationCount', { count: organizationCount })}</span>
          <span>{t('membershipGroupCount', { count: groupCount })}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-80 w-72 overflow-y-auto text-sm">
        {failed ? (
          <p className="text-muted-foreground">{tc('fetchError')}</p>
        ) : !memberships ? (
          <p className="text-muted-foreground">{tc('loading')}</p>
        ) : (
          <div className="flex flex-col gap-3">
            <MembershipList
              heading={t('membershipOrganizations')}
              items={memberships.organizations}
              href={(m) => `/dashboard/organizations/${m.id}/members`}
            />
            <MembershipList
              heading={t('membershipGroups')}
              items={memberships.groups}
              href={(m) => `/dashboard/groups/${m.id}/members`}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

function MembershipList({
  heading,
  items,
  href,
}: {
  heading: string
  items: Membership[]
  href: (m: Membership) => string
}) {
  const tm = useTranslations('members')
  if (items.length === 0) return null
  return (
    <section>
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">{heading}</h3>
      <ul className="flex flex-col gap-1">
        {items.map((m) => (
          <li key={m.id} className="flex items-baseline justify-between gap-2">
            <DashboardLink href={href(m)} className="min-w-0 truncate hover:underline">
              {m.title || m.name}
            </DashboardLink>
            <span className="shrink-0 text-xs text-muted-foreground">
              {ROLE_KEYS[m.role] ? tm(ROLE_KEYS[m.role]) : m.role}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
