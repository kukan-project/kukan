import type { Metadata } from 'next'
import Script from 'next/script'
import { DM_Sans, Noto_Sans_JP } from 'next/font/google'
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages, getTranslations } from 'next-intl/server'
import { brandConfig } from '@/brand'
import { publicMessages } from '@/i18n/client-messages'
import { siteOrigin } from '@/lib/site-origin'
import { resolveBrandConfig } from '@/lib/resolved-brand'
import { generator, siteTitle } from '@/lib/page-metadata'
import { Header } from '@/components/layout/header'
import { Footer } from '@/components/layout/footer'
import './globals.css'
import '@/brand/theme.css'

const dmSans = DM_Sans({
  subsets: ['latin'],
  variable: '--font-display',
  display: 'swap',
})

const notoSansJP = Noto_Sans_JP({
  subsets: ['latin'],
  variable: '--font-body',
  display: 'swap',
})

const staticMetadata: Metadata = {
  // Same origin the OData feed builds its links from (`publicOrigin`); the
  // TODO for a dedicated SITE_URL lives there now. Add an OG image to public/.
  metadataBase: new URL(siteOrigin()),
  // From the brand alone: no app/favicon.ico, whose link would sit beside the brand's
  icons: {
    icon: brandConfig.faviconPath,
    apple: brandConfig.appleTouchIconPath,
  },
  openGraph: { images: [brandConfig.ogImage] },
  robots: brandConfig.noindex ? { index: false, follow: false } : null,
}

export async function generateMetadata(): Promise<Metadata> {
  const brand = resolveBrandConfig(await getLocale())
  return {
    ...staticMetadata,
    // Pages set a bare title; the template appends the site name (CKAN-style "<page> | <site>")
    title: await siteTitle(),
    description: brand.siteDescription,
    generator: generator(),
  }
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale()
  const messages = publicMessages(await getMessages())
  const t = await getTranslations('common')

  return (
    <html lang={locale} className={`${dmSans.variable} ${notoSansJP.variable}`}>
      <body className="flex min-h-screen flex-col font-[family-name:var(--font-body)] antialiased">
        <NextIntlClientProvider messages={messages}>
          <a
            href="#main-content"
            className="sr-only rounded-md bg-primary text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:px-4 focus:py-2"
          >
            {t('skipToContent')}
          </a>
          <Header />
          {/* Focusable so the skip link moves the focus, not only the page; the
              margin keeps the sticky header off the top of it */}
          <main
            id="main-content"
            tabIndex={-1}
            className="flex-1 scroll-mt-[var(--kukan-header-height)] outline-none"
          >
            {children}
          </main>
          <Footer />
        </NextIntlClientProvider>
        {brandConfig.gaMeasurementId && (
          <>
            <Script
              src={`https://www.googletagmanager.com/gtag/js?id=${brandConfig.gaMeasurementId}`}
              strategy="afterInteractive"
            />
            <Script id="ga4-init" strategy="afterInteractive">
              {`window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${brandConfig.gaMeasurementId}');`}
            </Script>
          </>
        )}
      </body>
    </html>
  )
}
