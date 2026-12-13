'use client'

import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/dashboard/page-header'
import { RegistrationCard } from '@/components/dashboard/users/registration-card'
import { SsoCard } from '@/components/dashboard/users/sso-card'

/**
 * Who can sign in and how (ADR-038, ADR-076). A page of its own under the
 * users, not below their list, which a site with many users makes long.
 */
export default function AdminSignInPage() {
  const t = useTranslations('dashboard.adminUsers')

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t('signInSettings')}
        parent={{ href: '/dashboard/admin/users', label: t('title') }}
      />
      <SsoCard />
      <RegistrationCard />
    </div>
  )
}
