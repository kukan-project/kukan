import { useFetch } from './use-fetch'

interface SiteSettings {
  /** Only while the site has no user: the first becomes its sysadmin (ADR-038, ADR-079) */
  registrationEnabled: boolean
  semanticSearchEnabled: boolean
  /** Example-query chips managed in the admin UI; empty = hidden */
  searchExampleQueries: string[]
  /** AI metadata suggestions are available (ADR-040) */
  metadataSuggestEnabled: boolean
  /** Suggestions run on a local model — edit UIs show a quality caveat */
  metadataSuggestLocalModel: boolean
  /** zxcvbn score this deployment requires of a new password */
  passwordMinScore: number
  /** This deployment writes AI abstracts (ADR-053) */
  resourceSummaryEnabled: boolean
  /** The site's IdP for the sign-in button (ADR-076); null without one */
  ssoSignIn: { providerId: string; label: string } | null
  /** Who may sign in with a password (ADR-076 §8) */
  passwordSignIn: 'everyone' | 'sysadmins'
  /** Days in the trash before what is there is purged; 0 = never (ADR-082) */
  trashRetentionDays: number
}

export function useSiteSettings() {
  const { data, loading, error } = useFetch<SiteSettings>('/api/v1/site/settings')

  return {
    registrationEnabled: error ? false : (data?.registrationEnabled ?? null),
    // null while loading; consumers should only hide UI on an explicit false
    semanticSearchEnabled: error ? true : (data?.semanticSearchEnabled ?? null),
    // null while loading/on error — consumers render nothing until known
    searchExampleQueries: data?.searchExampleQueries ?? null,
    // Conservative on error: the button triggers paid LLM calls, so hide it
    metadataSuggestEnabled: error ? false : (data?.metadataSuggestEnabled ?? null),
    metadataSuggestLocalModel: data?.metadataSuggestLocalModel ?? false,
    // Conservative on error, as above: the control behind this spends money
    resourceSummaryEnabled: error ? false : (data?.resourceSummaryEnabled ?? null),
    // null until known: the meter judges nothing rather than judging by a
    // default the server may not share
    passwordMinScore: data?.passwordMinScore ?? null,
    // null while loading and on error: no button for an IdP not known to exist
    ssoSignIn: data?.ssoSignIn ?? null,
    // 'everyone' until known: the server refuses whoever it must either way
    passwordSignIn: data?.passwordSignIn ?? 'everyone',
    // null until known: a deadline is shown only when it is the site's
    trashRetentionDays: data?.trashRetentionDays ?? null,
    loading,
    // For a caller that shows the settings as they are: the values above fall
    // back on an error, and are then no report of them
    error,
  }
}
