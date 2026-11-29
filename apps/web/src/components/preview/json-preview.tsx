'use client'

import { type ReactNode, useEffect, useState } from 'react'
import { Card, CardContent } from '@kukan/ui'
import { useTranslations } from 'next-intl'
import { TEXT_PREVIEW_LIMIT, TEXT_PREVIEW_LIMIT_MB } from '@kukan/shared'
import { clientFetch } from '@/lib/client-api'
import { PreviewSkeleton, PreviewError } from './resource-preview'

interface JsonPreviewProps {
  resourceId: string
}

export function JsonPreview({ resourceId }: JsonPreviewProps) {
  const t = useTranslations('resource')
  const [shown, setShown] = useState<{ nodes: ReactNode[]; truncated: boolean } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<'generic' | 'too-large' | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const res = await fetchJson(resourceId)
        if (!res.ok) {
          if (!cancelled) setError(res.status === 413 ? 'too-large' : 'generic')
          return
        }
        const text = await res.text()
        // Parsed only to refuse what is not JSON; what shows is the text's head
        JSON.parse(text)
        if (!cancelled) {
          const head = indentJsonHead(text)
          setShown({ nodes: highlightJson(head.text), truncated: head.truncated })
        }
      } catch {
        if (!cancelled) setError('generic')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [resourceId])

  if (loading) return <PreviewSkeleton />

  if (error === 'too-large') {
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          {t('previewJsonTooLarge')}
        </CardContent>
      </Card>
    )
  }

  if (error || !shown) return <PreviewError />

  return <JsonText nodes={shown.nodes} truncated={shown.truncated} />
}

/**
 * The file as the map and the JSON preview read it: minified by the API, and
 * kept out of the browser's cache. A private window keeps its cache in memory,
 * and a response past what that will hold fails the fetch outright
 * (`ERR_CACHE_WRITE_FAILURE`, measured on a 44 MB GeoJSON) — where nothing
 * reads it twice anyway, the page holding the parsed file.
 */
export function fetchJson(resourceId: string): Promise<Response> {
  return clientFetch(`/api/v1/resources/${encodeURIComponent(resourceId)}/json`, {
    cache: 'no-store',
  })
}

/** Highlighted JSON in the preview's scroll box, saying where it was cut. */
export function JsonText({ nodes, truncated }: { nodes: ReactNode[]; truncated: boolean }) {
  const t = useTranslations('resource')
  return (
    <div className="overflow-hidden rounded-lg border">
      <div data-slot="preview-scroll" className="max-h-[600px] overflow-auto bg-muted/20 p-4">
        <pre className="whitespace-pre text-xs leading-relaxed">{nodes}</pre>
      </div>
      {truncated && (
        <div className="border-t px-4 py-2 text-xs text-muted-foreground">
          {t('previewTruncated', { mb: TEXT_PREVIEW_LIMIT_MB })}
        </div>
      )}
    </div>
  )
}

/**
 * The head of a minified JSON text, indented as `JSON.stringify(value, null, 2)`
 * would, and no more of it than `limit` characters.
 *
 * Read off the text rather than printed from the parsed value: printing the
 * whole of a large file to show its first megabyte cost 27 s and 1 GB on a
 * 15.6 MB GeoJSON, and an indented coordinate list is several times the file.
 */
export function indentJsonHead(
  text: string,
  limit: number = TEXT_PREVIEW_LIMIT
): { text: string; truncated: boolean } {
  let out = ''
  let depth = 0
  const newline = () => '\n' + '  '.repeat(depth)
  let i = 0
  for (; i < text.length && out.length < limit; i++) {
    const c = text[i]
    if (c === '"') {
      // A string, escapes and all, copied as it is
      let end = i + 1
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
      out += text.slice(i, end + 1)
      i = end
    } else if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']'
      if (text[i + 1] === close) {
        out += c + close
        i++
      } else {
        depth++
        out += c + newline()
      }
    } else if (c === '}' || c === ']') {
      depth--
      out += newline() + c
    } else if (c === ',') {
      out += ',' + newline()
    } else if (c === ':') {
      out += ': '
    } else if (c !== ' ' && c !== '\n' && c !== '\r' && c !== '\t') {
      out += c
    }
  }
  return i < text.length
    ? { text: out.slice(0, limit), truncated: true }
    : { text: out, truncated: false }
}

const JSON_TOKEN_RE =
  /("(?:[^"\\]|\\.)*")\s*:|("(?:[^"\\]|\\.)*")|(true|false|null)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g

export function highlightJson(json: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let key = 0

  for (const match of json.matchAll(JSON_TOKEN_RE)) {
    const index = match.index!
    if (index > lastIndex) {
      nodes.push(json.slice(lastIndex, index))
    }

    const [full, keyToken, str, bool, num] = match
    if (keyToken) {
      nodes.push(
        <span key={key++} className="text-sky-600 dark:text-sky-400">
          {keyToken}
        </span>
      )
      nodes.push(':')
    } else if (str) {
      nodes.push(
        <span key={key++} className="text-emerald-600 dark:text-emerald-400">
          {str}
        </span>
      )
    } else if (bool) {
      nodes.push(
        <span key={key++} className="text-violet-600 dark:text-violet-400">
          {bool}
        </span>
      )
    } else if (num) {
      nodes.push(
        <span key={key++} className="text-amber-600 dark:text-amber-400">
          {num}
        </span>
      )
    }

    lastIndex = index + full.length
  }

  if (lastIndex < json.length) {
    nodes.push(json.slice(lastIndex))
  }

  return nodes
}
