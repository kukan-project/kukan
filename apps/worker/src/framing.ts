/** Whether the page at a resource's URL may be shown inside a page of ours (ADR-086). */

const HTML_TYPE = /^\s*(text\/html|application\/xhtml\+xml)\s*(;|$)/i

/**
 * Whether a browser would draw this response in a frame on another site: a page
 * over https (one over http is blocked in a page that is not), not sent as a
 * download, whose site does not say who may frame it. A site that names the
 * origins it allows is read as refusing, this one unlikely to be among them.
 */
export function mayBeFramed(response: Pick<Response, 'url' | 'headers'>): boolean {
  const { headers } = response
  if (!response.url.startsWith('https:')) return false
  const type = headers.get('content-type')
  if (type && !HTML_TYPE.test(type)) return false
  if (/^\s*attachment/i.test(headers.get('content-disposition') ?? '')) return false

  // Each policy in force has to allow it; repeated headers arrive joined by commas
  const ancestors = (headers.get('content-security-policy') ?? '')
    .split(/[;,]/)
    .map((directive) => directive.trim().toLowerCase().split(/\s+/))
    .filter(([name]) => name === 'frame-ancestors')
  // Where a policy names them, browsers do not read X-Frame-Options
  if (ancestors.length > 0) return ancestors.every(([, ...sources]) => sources.includes('*'))
  return !headers.has('x-frame-options')
}
