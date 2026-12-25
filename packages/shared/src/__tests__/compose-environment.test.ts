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

// OpenSearch has no authentication, and a published port is open to every
// account on the host: development publishes them in its own override.
describe('ports the Compose files publish on the host', () => {
  it.each([
    ['compose.yml', ['keycloak', 'caddy']], // keycloak: --profile sso, development only
    ['docker/multi-site/compose.shared.yml', ['caddy']],
    ['docker/multi-site/compose.site.yml', []],
  ])('%s publishes no infrastructure service', (file, expected) => {
    const services = readFileSync(resolve(ROOT, file), 'utf8').split(/^services:$/m)[1]!
    const published = services
      .split(/^ {2}(?=[a-z])/m)
      .filter((service) => /^ {4}ports:/m.test(service))
      .map((service) => service.slice(0, service.indexOf(':')))
    expect(published).toEqual(expected)
  })
})
