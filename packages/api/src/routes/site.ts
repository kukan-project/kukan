/**
 * KUKAN Public Site Routes
 * /api/v1/site endpoints (unauthenticated)
 */

import { Hono } from 'hono'
import { isLocalAIProvider } from '@kukan/shared/ai'
import { passwordMinScore, toSiteMetadataValues } from '@kukan/shared'
import { publicCache } from '../middleware/cache-control'
import { isBootstrapActive } from '../services/bootstrap'
import {
  SEMANTIC_SEARCH_ENABLED_KEY,
  SEARCH_EXAMPLE_QUERIES_KEY,
  SITE_METADATA_KEY,
} from '../services/system-setting'
import { getSuggestAvailability, getSummaryModel } from '../services/suggest/availability'
import type { AppContext } from '../context'

export const siteRouter = new Hono<{ Variables: AppContext }>()

// GET /api/v1/site/settings — Public site settings for the frontend
siteRouter.get('/settings', publicCache(), async (c) => {
  const settings = c.get('settings')
  const [
    registrationEnabled,
    semanticSetting,
    searchExampleQueries,
    suggestAvailability,
    siteMetadata,
    ssoSignIn,
    passwordSysadminOnly,
  ] = await Promise.all([
    // Only for the first user (ADR-038, ADR-079)
    isBootstrapActive(c.get('db')),
    settings.getSetting(SEMANTIC_SEARCH_ENABLED_KEY),
    settings.getSetting(SEARCH_EXAMPLE_QUERIES_KEY),
    getSuggestAvailability(c.get('ai'), settings),
    settings.getSetting(SITE_METADATA_KEY),
    c.get('ssoProviders').signIn(),
    c.get('ssoProviders').passwordSysadminOnly(),
  ])
  // Lets the search UI hide semantic-search affordances (toggle, natural-
  // language placeholder) when the vector leg cannot or must not run
  const semanticSearchEnabled =
    c.get('ai').getEmbeddingInfo() !== null &&
    typeof c.get('dbSearch').searchByVector === 'function' &&
    semanticSetting
  // Lets dataset edit UIs show/hide the AI suggestion button (ADR-040). Same
  // predicate as the suggest endpoint's 503 gate, so they cannot disagree
  const metadataSuggestEnabled = suggestAvailability !== null
  // Whether this deployment writes abstracts at all (ADR-053 §6.1). The page
  // reads it to tell "there is no abstract for this file" apart from "this
  // catalog does not have them", and the admin screen to decide whether the
  // language setting and the generate control mean anything here.
  const resourceSummaryEnabled = getSummaryModel(c.get('env'), c.get('ai')) !== null
  return c.json({
    registrationEnabled,
    // The sign-in screen hides the password form behind a link for sysadmins
    passwordSignIn: passwordSysadminOnly ? 'sysadmins' : 'everyone',
    semanticSearchEnabled,
    searchExampleQueries,
    metadataSuggestEnabled,
    // Local models get a quality caveat in edit UIs (ADR-040 evaluation)
    metadataSuggestLocalModel: isLocalAIProvider(suggestAvailability?.provider),
    resourceSummaryEnabled,
    // The strength meter judges by the number this deployment enforces, so it
    // cannot pass a password the sign-up endpoint is about to refuse
    passwordMinScore: passwordMinScore(),
    // Days in the trash before what is there is purged; 0 = it stays (ADR-082)
    trashRetentionDays: c.get('env').TRASH_RETENTION_DAYS,
    // Values by key without their types (ADR-064 §3); dates as ISO strings
    metadata: toSiteMetadataValues(siteMetadata),
    // The sign-in screen's SSO button (ADR-076); null when the site has no IdP
    ssoSignIn,
  })
})
