/**
 * A dataset's files as one ZIP (ADR-080): what the API refuses and what the page
 * offers, from one definition.
 */

export const PACKAGE_DOWNLOAD_MAX_MB = 500

/**
 * Most bytes of files one ZIP may hold. The route is open to anyone, and a
 * response may run 15 minutes at most on Lambda Web Functions: at this size,
 * a client on some 5 Mbps still finishes.
 */
export const PACKAGE_DOWNLOAD_MAX_BYTES = PACKAGE_DOWNLOAD_MAX_MB * 1024 * 1024

/**
 * Resources one request may name: AWS WAF's common rules block a query string
 * over 2,048 bytes, and each `resource_id=<uuid>` takes 49.
 */
export const PACKAGE_DOWNLOAD_MAX_SELECTED = 40

/** What a ZIP's `file_download` event carries as its `resource_id`, a dimension GA4 already has (ADR-024). */
export const BULK_DOWNLOAD_RESOURCE_ID = 'bulk'

/**
 * Whether a resource goes in the ZIP by its URL: a file on another site is not
 * packed, but the datapackage.json says where it is.
 */
export function isLinkedInPackage(r: { url?: string | null; urlType?: string | null }): boolean {
  return r.urlType !== 'upload' && /^https?:\/\//i.test(r.url ?? '')
}
