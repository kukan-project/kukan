#!/usr/bin/env node
/**
 * Fails when the JavaScript a page loads at the start grows past its limit.
 *
 * Reads the list `next build` leaves of each route's scripts, so it runs after
 * a build and builds nothing. What a page imports later on demand (the previews,
 * the WASM) is not counted, nor are CSS, fonts and the HTML.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import console from 'node:console'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

/**
 * kB gzipped, by the first pattern a route matches. Each is a few percent above
 * the group's largest page, so that ordinary work and dependency updates pass
 * and a library that slips in does not. Raise one when the growth is worth it,
 * in the pull request that brings it; lower it after a page gets smaller.
 */
const LIMITS = [
  { group: 'dataset and resource pages', pattern: /^\/dataset\//, limit: 300 },
  { group: 'dataset list', pattern: /^\/dataset$/, limit: 262 },
  { group: 'sign-in and sign-up', pattern: /^\/auth\//, limit: 293 },
  { group: 'dashboard: datasets and resources', pattern: /^\/dashboard\/datasets\//, limit: 375 },
  { group: 'dashboard: other pages', pattern: /^\/dashboard(\/|$)/, limit: 336 },
  { group: 'other public pages', pattern: /^\//, limit: 243 },
]

const next = fileURLToPath(import.meta.resolve('../apps/web/.next'))
const statsFile = join(next, 'diagnostics/route-bundle-stats.json')

if (!existsSync(join(next, 'BUILD_ID'))) {
  console.error('bundle size check: no build in apps/web/.next; run `pnpm build` first')
  process.exit(1)
}

const sizes = new Map()
function gzipped(file) {
  if (!sizes.has(file))
    sizes.set(file, gzipSync(readFileSync(join(next, file.replace(/^\.next\//, '')))).length)
  return sizes.get(file)
}

const groups = LIMITS.map((entry) => ({ ...entry, routes: [] }))
if (existsSync(statsFile)) {
  for (const { route, firstLoadChunkPaths } of JSON.parse(readFileSync(statsFile, 'utf8'))) {
    const size = firstLoadChunkPaths.reduce((sum, file) => sum + gzipped(file), 0) / 1000
    groups.find(({ pattern }) => pattern.test(route))?.routes.push({ route, size })
  }
}

// A Next that writes the list differently, or a renamed route, would leave a
// limit with nothing to hold and the check passing for good
const empty = groups.filter(({ routes }) => !routes.some(({ size }) => size > 0))
if (empty.length > 0) {
  console.error(
    `bundle size check: no page found for ${empty.map(({ group }) => `"${group}"`).join(', ')}; update scripts/check-bundle-size.mjs`
  )
  process.exit(1)
}

console.log('bundle size check: JavaScript at the start, kB gzipped (largest page / limit)')
for (const { group, limit, routes } of groups) {
  const largest = routes.reduce((a, b) => (b.size > a.size ? b : a))
  console.log(`  ${group}: ${largest.size.toFixed(1)} / ${limit}  ${largest.route}`)
}

const over = groups.flatMap(({ limit, routes }) =>
  routes.filter(({ size }) => size > limit).map((page) => ({ ...page, limit }))
)
if (over.length > 0) {
  console.error('\nOver the limit:')
  for (const { route, size, limit } of over)
    console.error(`  ${route}: ${size.toFixed(1)} kB, limit ${limit}`)
  console.error(
    '\nSee what grew with `pnpm --filter @kukan/web exec next analyze`. Load what a page does not need at the start with `next/dynamic` or `import()`; if the growth is worth it, raise the limit in scripts/check-bundle-size.mjs and say why in the pull request.'
  )
  process.exit(1)
}
