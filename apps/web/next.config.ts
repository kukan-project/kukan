import { resolve } from 'node:path'
import { config } from 'dotenv'
import type { NextConfig } from 'next'
import createNextIntlPlugin from 'next-intl/plugin'
import duckdbExtensions from './vendor/duckdb-extensions/manifest.json'
import ibisOffice from './vendor/ibis-office/manifest.json'

config({ path: '../../.env' })

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts')

// Multi-brand build (ADR-042): the default brand resolves via the tsconfig
// `@/brand` → brands/default path. Only a non-default KUKAN_BRAND needs an
// alias override here, pointing `@/brand` and each subpath at brands/<brand>.
// Turbopack resolveAlias is exact-match (no prefix), so every entry is listed;
// values are project-relative for Turbopack and absolute for webpack.
const brand = process.env.KUKAN_BRAND
const brandBase = brand && brand !== 'default' ? `./brands/${brand}` : undefined
const brandAliasRel: Record<string, string> = brandBase
  ? {
      '@/brand': `${brandBase}/index`,
      '@/brand/theme.css': `${brandBase}/theme.css`,
      '@/brand/pages': `${brandBase}/pages`,
      '@/brand/brand-config': `${brandBase}/brand-config`,
      '@/brand/messages': `${brandBase}/messages`,
    }
  : {}
const brandAliasAbs: Record<string, string> = Object.fromEntries(
  Object.entries(brandAliasRel).map(([key, rel]) => [key, resolve(__dirname, rel)])
)

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
]

const nextConfig: NextConfig = {
  output: 'standalone',
  // Names the framework to every response; nothing reads it (ADR-070)
  poweredByHeader: false,
  // Nothing renders next/image, so `/_next/image` answers 404 instead of running
  // the optimizer on whatever URL a request names; turning it back on needs
  // `images.localPatterns`
  images: { unoptimized: true },
  transpilePackages: ['@kukan/shared', '@kukan/ui'],
  // No @kukan/* here: the workspace packages are bundled, @kukan/api from source
  // through the tsconfig path alias. Their `dist` cannot be loaded by Node as it
  // is (extensionless imports, `moduleResolution: bundler`), so listing them
  // changed nothing in the output and only suggested they were loaded at runtime.
  serverExternalPackages: [
    // Native addon for server-side DuckDB queries (ADR-032 Part B): must stay external
    // so its prebuilt .node binary is required at runtime rather than bundled.
    '@duckdb/node-api',
    'pino',
    'pino-pretty',
  ],
  headers: () => [
    { source: '/(.*)', headers: securityHeaders },
    // The ibisOffice app and its boot page (ADR-065) are loaded by a sandboxed frame,
    // whose origin is opaque: its requests are cross-origin and need the CORS header.
    {
      source: '/vendor/ibis-office/:path*',
      headers: [{ key: 'Access-Control-Allow-Origin', value: '*' }],
    },
    // The app's own files sit under a directory named by its version, so they never
    // change (KUKAN's boot page and SOURCE beside them may). This build's version
    // alone: the header goes on a 404 too, and a server still on the old version
    // must not have the new one's files cached as missing for a year
    {
      source: `/vendor/ibis-office/${ibisOffice.version}/:dir(pkg|assets)/:path*`,
      headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
    },
    // DuckDB's extensions, under a directory named by the DuckDB they are built for:
    // this build's alone, for the same reason
    {
      source: `/vendor/duckdb-extensions/${duckdbExtensions.duckdb}/:path*`,
      headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
    },
  ],
  // Brand alias for both bundlers (ADR-042). Empty for the default brand.
  turbopack: { resolveAlias: brandAliasRel },
  webpack: (webpackConfig) => {
    webpackConfig.resolve.alias = { ...webpackConfig.resolve.alias, ...brandAliasAbs }
    return webpackConfig
  },
}

export default withNextIntl(nextConfig)
