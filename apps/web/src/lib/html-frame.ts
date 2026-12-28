import { absoluteSafeHref } from '@/lib/safe-url'

/**
 * What the frame may do with no script, form or origin of its own: open a link
 * the reader clicks, in a tab that works as any other. Nothing else is added
 * here: `allow-scripts` would run what the file says, and `allow-same-origin`
 * would hand it this site.
 */
export const HTML_FRAME_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox'

/** Only what the file carries itself is drawn; the reader's visit reaches no other host. */
const FRAME_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'"

/** What the policy leaves blank, looked for so that the reader is told of it. */
const LEFT_OUT = [
  // A block of data is not run anywhere
  'script:not([type*="json" i])',
  'link[rel~="stylesheet" i]',
  'img[src]:not([src^="data:" i])',
  '[srcset]:not([srcset^="data:" i]), [background]:not([background^="data:" i])',
  // An SVG's, its address with or without the `xlink:` of older ones
  'image:not([*|href^="data:" i])',
  'iframe, frame, object, embed, video, audio',
].join(', ')
const OUTSIDE_IN_CSS = /@import|url\(\s*['"]?(?!data:|#|%23|['"\s)])/i

/** Taken out before the file is drawn: {@link htmlFrameSource} says why. */
const REMOVED = 'link, iframe, frame, template, base, meta[http-equiv]'

export interface HtmlFrameSource {
  source: string
  /** Whether the file has scripts, or images, styles or fonts kept outside it, none of which are used */
  partial: boolean
}

const XLINK = 'http://www.w3.org/1999/xlink'

/**
 * An HTML file as the `srcdoc` of a frame sandboxed by {@link HTML_FRAME_SANDBOX}.
 * The sandbox and the policy are what keep the file in; the edits below are for
 * what neither of them covers. A file written so that an element comes back when
 * the frame parses it again gets past the edits alone: at most, a connection to
 * its host with nothing asked over it.
 *
 * - `<link>` and frames go: under a policy that blocks them, `preconnect`,
 *   `dns-prefetch` and (in Chromium) a frame's address still open a connection
 * - `<template>` goes: it draws nothing, unless the frame's parser makes it a
 *   shadow root, which would bring a `<link>` or a link past these edits
 * - `<base>` and `<meta http-equiv>` go: the frame's own are the ones in force
 * - a link opens a new tab where it is absolute and on the scheme allowlist, and
 *   moves within the file where it is a fragment, spelled in full because a
 *   `srcdoc` resolves it against this page. A relative one is no link: it points
 *   into the site the file was made for
 */
export function htmlFrameSource(html: string): HtmlFrameSource {
  // Parsed apart from the page: nothing is run or loaded here
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  // Everything goes through the root element: on the document itself, an element
  // the file names `head` or `querySelector` takes the place of the real one
  const root: Element = Document.prototype.querySelector.call(parsed, 'html')!
  const partial =
    root.querySelector(LEFT_OUT) !== null ||
    [...root.querySelectorAll('style, [style]')].some((el) =>
      OUTSIDE_IN_CSS.test(el.getAttribute('style') ?? el.textContent)
    )
  for (const el of root.querySelectorAll(REMOVED)) el.remove()

  for (const link of root.querySelectorAll('a, area')) {
    const href = (link.getAttribute('href') ?? link.getAttributeNS(XLINK, 'href'))?.trim()
    link.removeAttributeNS(XLINK, 'href')
    link.removeAttribute('target')
    const outside = absoluteSafeHref(href)
    if (href?.startsWith('#')) link.setAttribute('href', `about:srcdoc${href}`)
    else if (outside) {
      link.setAttribute('href', outside)
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
    } else link.removeAttribute('href')
  }

  // First, so the policy is in force before anything it is to stop
  const policy = `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`
  return { source: `<!doctype html>${policy}${root.outerHTML}`, partial }
}
