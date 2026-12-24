/**
 * The answer to a path under a static prefix that names no file: Next.js serves
 * the files that exist before it looks at a route. Without a route of their own
 * these paths fall to the brand pages' `[...slug]`, which renders a whole page.
 */
export function missingFile(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
}
