/**
 * KUKAN API Context Type Extensions
 * Extends Hono context with custom properties
 */

// Without this, the types of `requestId` can replace the ones declared below (honojs/hono#5839)
import type {} from 'hono/request-id'
import type { Database } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import type { SearchAdapter } from '@kukan/search-adapter'
import type { JobQueue } from '@kukan/queue'
import type { MeteredAI } from '@kukan/ai-adapter'
import type { Env, Logger } from '@kukan/shared'
import type { Auth } from './auth/auth'
import type { AnalyticsService } from './services/analytics-service'
import type { SystemSettingService } from './services/system-setting'
import type { SsoProviderService } from './services/sso-provider-service'

export interface AppContext {
  db: Database
  storage: StorageAdapter
  search: SearchAdapter
  /** PostgreSQL-based search adapter for dashboard (always consistent with DB) */
  dbSearch: SearchAdapter
  queue: JobQueue
  ai: MeteredAI
  auth: Auth
  env: Env
  logger: Logger
  requestId: string
  /** GA4 analytics service (null when GA4 env vars not set) */
  analytics: AnalyticsService | null
  /** DB-backed runtime settings (ADR-036) */
  settings: SystemSettingService
  /** The site's OIDC IdP (ADR-076) */
  ssoProviders: SsoProviderService
  // Better Auth session will be added by middleware
  user?: {
    id: string
    email: string
    name: string
    displayName: string | null
    sysadmin: boolean
    /** How the request signed in. A token cannot manage tokens (routes/api-tokens.ts). */
    authMethod: 'session' | 'token'
    /** The session's row, when signed in with one */
    sessionId?: string
  }
}

declare module 'hono' {
  interface ContextVariableMap {
    db: Database
    storage: StorageAdapter
    search: SearchAdapter
    /** PostgreSQL-based search adapter for dashboard (always consistent with DB) */
    dbSearch: SearchAdapter
    queue: JobQueue
    ai: MeteredAI
    auth: Auth
    env: Env
    logger: Logger
    requestId: string
    /** GA4 analytics service (null when GA4 env vars not set) */
    analytics: AnalyticsService | null
    /** DB-backed runtime settings (ADR-036) */
    settings: SystemSettingService
    /** The site's OIDC IdP (ADR-076) */
    ssoProviders: SsoProviderService
    user?: AppContext['user']
  }
}
