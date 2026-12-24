import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../../..')

/** The names under `x-app-environment`, which web and worker both get. */
function appEnvironment(file: string): string[] {
  const block = readFileSync(resolve(ROOT, file), 'utf8').match(
    /^x-app-environment:.*\n((?:(?: .*)?\n)+)/m
  )
  return [...(block?.[1] ?? '').matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map(([, name]) => name!)
}

/** In `compose.yml` only. */
const SINGLE_SITE_ONLY = [
  'NODE_ENV', // the image sets it to production
]

/** In `compose.site.yml` only. */
const MULTI_SITE_ONLY = [
  'POSTGRES_PORT', // spelled out beside the shared host; the same as the default
]

// A name missing from one file is a setting that is silently ignored there.
describe('environment of the Compose files', () => {
  const single = appEnvironment('compose.yml')
  const site = appEnvironment('docker/multi-site/compose.site.yml')

  it('reads the names of both files', () => {
    expect(single).toContain('BETTER_AUTH_SECRET')
    expect(site).toContain('TRUSTED_ORIGINS')
  })

  it('passes the same names to a single site and to each of many', () => {
    expect(single.filter((name) => !site.includes(name))).toEqual(SINGLE_SITE_ONLY)
    expect(site.filter((name) => !single.includes(name))).toEqual(MULTI_SITE_ONLY)
  })
})
