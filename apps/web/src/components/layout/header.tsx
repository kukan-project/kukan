import Link from 'next/link'
import { getLocale, getTranslations } from 'next-intl/server'
import { Button, Separator } from '@kukan/ui'
import { overrides } from '@/brand'
import { resolveBrandConfig } from '@/lib/resolved-brand'
import { getCurrentUser } from '@/lib/server-api'
import { UserMenu } from '@/components/auth/user-menu'
import { LanguageSwitcher } from './language-switcher'
import { MobileNav } from './mobile-nav'

export async function Header() {
  const Custom = overrides.Header
  if (Custom) return <Custom />
  return <DefaultHeader />
}

export async function DefaultHeader() {
  const [user, t, locale] = await Promise.all([
    getCurrentUser(),
    getTranslations('common'),
    getLocale(),
  ])
  const brand = resolveBrandConfig(locale)

  const navItems = [
    { href: '/dataset', label: t('datasets') },
    { href: '/organization', label: t('organizations') },
    { href: '/group', label: t('categories') },
  ]

  return (
    <header className="sticky top-0 z-40 bg-background">
      <div className="mx-auto flex h-[var(--kukan-header-height)] max-w-[var(--kukan-container-max-width)] items-center justify-between px-4">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2.5">
            {brand.logo.type === 'image' ? (
              <img
                src={brand.logo.src}
                width={brand.logo.width}
                height={brand.logo.height}
                alt={brand.logo.alt}
              />
            ) : (
              <>
                {/* The K and corners of public/logo.svg, in the theme's colour. A DM Sans K as a drawing:
                    a letter takes another shape and place in another font */}
                <svg
                  viewBox="0 0 512 512"
                  aria-hidden="true"
                  className="h-9 w-9 rounded-[10px] bg-primary text-primary-foreground shadow-sm"
                >
                  <path
                    fill="currentColor"
                    d="M167.6 366.1L167.6 145.9L210 145.9L210 233.1L289.7 145.9L342 145.9L261 233.1L344.4 366.1L292.6 366.1L230.7 265.9L210 288.1L210 366.1Z"
                  />
                </svg>
                <span className="font-[family-name:var(--font-display)] text-xl font-bold tracking-[1.5px]">
                  {brand.siteName}
                </span>
              </>
            )}
          </Link>
          <nav aria-label={t('mainMenu')} className="hidden items-center gap-4 md:flex">
            {navItems.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {item.label}
              </Link>
            ))}
            {brand.headerNavExtra.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
                {...(item.external && { target: '_blank', rel: 'noopener noreferrer' })}
              >
                {item.label}
              </a>
            ))}
          </nav>
        </div>
        <div className="flex items-center gap-2">
          <LanguageSwitcher />
          {user ? (
            <UserMenu user={user} />
          ) : (
            <Button asChild variant="outline" size="sm">
              <Link href="/auth/sign-in">{t('login')}</Link>
            </Button>
          )}
          <MobileNav user={user} />
        </div>
      </div>
      <Separator />
    </header>
  )
}
