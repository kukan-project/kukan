'use client'

import { useTranslations } from 'next-intl'
import { History, KeyRound } from 'lucide-react'
import type { SiteSettingsView } from '@/hooks/use-site-settings'
import { SIGN_IN_LOG_PATH } from '@/lib/sign-in-log'
import { DashboardLink } from '@/components/dashboard-link'

/**
 * How people sign in to the site, in a line above the users, leading to the
 * page that changes it and to the record of sign-ins. Nothing is said of the
 * methods until they are known.
 */
export function SignInSummary({ site }: { site: SiteSettingsView }) {
  const t = useTranslations('dashboard.adminUsers')
  const { ssoSignIn, passwordSignIn, loading, error } = site
  const known = !loading && !error

  const methods = [
    passwordSignIn === 'sysadmins' ? t('summaryPasswordSysadmins') : t('signInPassword'),
    ...(ssoSignIn ? [t('summarySso', { label: ssoSignIn.label })] : []),
  ]

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
      {known && (
        <span>{t('summaryMethods', { methods: methods.join(t('summarySeparator')) })}</span>
      )}
      <DashboardLink
        href="/dashboard/admin/users/sign-in"
        className="inline-flex items-center gap-1 text-foreground hover:underline"
      >
        <KeyRound className="h-3.5 w-3.5" />
        {t('signInSettingsLink')}
      </DashboardLink>
      <DashboardLink
        href={SIGN_IN_LOG_PATH}
        className="inline-flex items-center gap-1 text-foreground hover:underline"
      >
        <History className="h-3.5 w-3.5" />
        {t('signInLogLink')}
      </DashboardLink>
    </div>
  )
}
