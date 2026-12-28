'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent } from '@kukan/ui'
import { clientFetch } from '@/lib/client-api'
import { HTML_FRAME_SANDBOX, htmlFrameSource } from '@/lib/html-frame'
import { readUpTo, TooLarge } from '@/lib/read-up-to'
import { PreviewError, PreviewSkeleton } from './resource-preview'

const HTML_LIMIT_MB = 16

/**
 * An uploaded HTML file drawn as the page it writes, in a frame that runs none
 * of its scripts and reaches no other host ({@link htmlFrameSource}).
 */
export function HtmlDocument({ html }: { html: string }) {
  const t = useTranslations('resource')
  const { source, partial } = useMemo(() => htmlFrameSource(html), [html])
  return (
    <>
      {partial && (
        <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          {t('previewHtmlPartial')}
        </p>
      )}
      <iframe
        srcDoc={source}
        sandbox={HTML_FRAME_SANDBOX}
        title={t('preview')}
        // White as a browser's own page: a file that sets no background counts on it
        className="block h-[700px] w-full bg-white"
        style={{ border: 'none', colorScheme: 'light' }}
      />
    </>
  )
}

/**
 * An HTML file longer than the text preview reads, fetched whole: a page that
 * carries its own images and scripts often has none of its text in its first
 * megabyte. Only for an upload, whose download this site serves.
 */
export function WholeHtmlDocument({
  resourceId,
  charset,
}: {
  resourceId: string
  charset: string
}) {
  const t = useTranslations('resource')
  const [html, setHtml] = useState<string>()
  const [failure, setFailure] = useState<'too-large' | 'error'>()

  useEffect(() => {
    const abort = new AbortController()
    async function load() {
      try {
        const res = await clientFetch(
          `/api/v1/resources/${encodeURIComponent(resourceId)}/download`,
          { signal: abort.signal }
        )
        if (!res.ok) throw new Error(`download ${res.status}`)
        const bytes = await readUpTo(res, HTML_LIMIT_MB * 1024 * 1024)
        if (!abort.signal.aborted) setHtml(new TextDecoder(charset).decode(bytes))
      } catch (err) {
        if (!abort.signal.aborted) setFailure(err instanceof TooLarge ? 'too-large' : 'error')
      }
    }
    load()
    return () => abort.abort()
  }, [resourceId, charset])

  if (failure === 'too-large')
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          {t('previewHtmlTooLarge', { mb: HTML_LIMIT_MB })}
        </CardContent>
      </Card>
    )
  if (failure) return <PreviewError />
  if (html === undefined) return <PreviewSkeleton />
  return <HtmlDocument html={html} />
}
