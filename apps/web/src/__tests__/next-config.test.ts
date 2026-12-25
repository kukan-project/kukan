import { describe, it, expect } from 'vitest'
import nextConfig from '../../next.config'
import { IBIS_OFFICE_DIR } from '@/lib/ibis-office'
import duckdbExtensions from '../../vendor/duckdb-extensions/manifest.json'

describe('next.config', () => {
  it('sends no X-Powered-By, which names the framework to anyone asking (ADR-070)', () => {
    expect(nextConfig.poweredByHeader).toBe(false)
  })

  it('turns the image optimizer off, so /_next/image fetches no URL a request names', () => {
    expect(nextConfig.images?.unoptimized).toBe(true)
  })

  it('marks as immutable only the vendored versions this build holds, a 404 there included', async () => {
    const immutable = (await nextConfig.headers!())
      .filter(({ headers }) => headers.some(({ value }) => value.includes('immutable')))
      .map(({ source }) => source)
      .filter((source) => source.startsWith('/vendor/'))
    expect(immutable).toEqual([
      `${IBIS_OFFICE_DIR}:dir(pkg|assets)/:path*`,
      `/vendor/duckdb-extensions/${duckdbExtensions.duckdb}/:path*`,
    ])
  })
})
