'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Settings } from 'lucide-react'
import { useSiteSettings } from '@/hooks/use-site-settings'

/**
 * How people sign in to the site, in a line above the users, leading to the
 * page that changes it. Nothing is said of them until they are known.
 */
export function SignInSummary() {
  const t = useTranslations('dashboard.adminUsers')
  const { registrationEnabled, ssoSignIn, passwordSignIn, loading, error } = useSiteSettings()
  const known = !loading && !error

  const methods = [
    passwordSignIn === 'sysadmins' ? t('summaryPasswordSysadmins') : t('signInPassword'),
    ...(ssoSignIn ? [t('summarySso', { label: ssoSignIn.label })] : []),
  ]

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
      {known && (
        <>
          <span>{t('summaryMethods', { methods: methods.join(t('summarySeparator')) })}</span>
          <span>
            {registrationEnabled ? t('summaryRegistrationOn') : t('summaryRegistrationOff')}
          </span>
        </>
      )}
      <Link
        href="/dashboard/admin/users/sign-in"
        className="inline-flex items-center gap-1 text-foreground hover:underline"
      >
        <Settings className="h-3.5 w-3.5" />
        {t('signInSettingsLink')}
      </Link>
    </div>
  )
}
