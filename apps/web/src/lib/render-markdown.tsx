import React from 'react'
import { safeExternalHref } from './safe-url'

/**
 * Lightweight markdown renderer for dataset notes.
 * Supports: **bold**, *italic*, ~~strikethrough~~, `code`,
 * [text](url), HTML entities, newlines.
 * No external dependencies.
 */
export function renderSimpleMarkdown(text: string): React.ReactNode[] {
  const decoded = decodeHtmlEntities(text)
  const lines = decoded.split('\n')
  return lines.map((line, i) => {
    const parts = parseInline(line)
    return (
      <React.Fragment key={i}>
        {i > 0 && <br />}
        {parts}
      </React.Fragment>
    )
  })
}

// Order matters: longer/greedy patterns first to avoid partial matches
// - [text](url)  — links; only up to the `(`, parseInline finds the `)`
// - `code`       — inline code
// - **bold**     — strong (before *italic* to avoid conflict)
// - *italic*     — emphasis
// - ~~strike~~   — strikethrough
const INLINE_PATTERN = /\[([^\][]+)\]\(|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~/g

function parseInline(text: string): React.ReactNode[] {
  const regex = new RegExp(INLINE_PATTERN.source, 'g')
  const nodes: React.ReactNode[] = []
  // Known up front, so links that never close do not each search the rest of the line
  const lastClose = text.lastIndexOf(')')
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = regex.exec(text)) !== null) {
    let url = ''
    if (match[1]) {
      const start = regex.lastIndex
      if (start >= lastClose || text[start] === ')') {
        // No `)`, or an empty URL: not a link, but its text may hold other marks
        regex.lastIndex = match.index + 1
        continue
      }
      const close = text.indexOf(')', start)
      url = text.slice(start, close)
      regex.lastIndex = close + 1
    }
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const key = match.index
    if (url) {
      // Link: [text](url) — recursively parse inner text for **bold** etc.
      const innerNodes = parseInline(match[1])
      const href = safeExternalHref(url)
      if (href) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline-offset-4 hover:underline"
          >
            {innerNodes}
          </a>
        )
      } else {
        // Unsafe scheme (e.g. javascript:) — render the link text as plain text.
        nodes.push(<React.Fragment key={key}>{innerNodes}</React.Fragment>)
      }
    } else if (match[2]) {
      // Inline code: `code`
      nodes.push(
        <code key={key} className="rounded bg-muted px-1.5 py-0.5 text-sm">
          {match[2]}
        </code>
      )
    } else if (match[3]) {
      // Bold: **text**
      nodes.push(<strong key={key}>{match[3]}</strong>)
    } else if (match[4]) {
      // Italic: *text*
      nodes.push(<em key={key}>{match[4]}</em>)
    } else if (match[5]) {
      // Strikethrough: ~~text~~
      nodes.push(<del key={key}>{match[5]}</del>)
    }
    lastIndex = regex.lastIndex
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': '\u00A0',
  '&emsp;': '\u2003',
  '&ensp;': '\u2002',
  '&thinsp;': '\u2009',
  '&ndash;': '\u2013',
  '&mdash;': '\u2014',
  '&laquo;': '\u00AB',
  '&raquo;': '\u00BB',
  '&hellip;': '\u2026',
  '&copy;': '\u00A9',
  '&reg;': '\u00AE',
  '&trade;': '\u2122',
  '&yen;': '\u00A5',
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&[a-zA-Z]+;/g, (entity) => ENTITY_MAP[entity] ?? entity)
}
