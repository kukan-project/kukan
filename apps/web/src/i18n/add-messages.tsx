'use client'

import { useMemo } from 'react'
import { NextIntlClientProvider, useLocale, useMessages } from 'next-intl'
import { deepMerge, type Messages } from './deep-merge'

/**
 * Adds an area's messages to those the layout above sent.
 *
 * A nested `NextIntlClientProvider` replaces its parent's messages rather than
 * adding to them, and sending the parent's again would put them in the HTML
 * twice, so the two are merged here in the browser.
 */
export function AddMessages({
  messages,
  children,
}: {
  messages: Messages
  children: React.ReactNode
}) {
  const locale = useLocale()
  const inherited = useMessages()
  const merged = useMemo(() => deepMerge(inherited, messages), [inherited, messages])
  return (
    <NextIntlClientProvider locale={locale} messages={merged as typeof inherited}>
      {children}
    </NextIntlClientProvider>
  )
}
