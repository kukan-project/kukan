/** GA4's `file_download` event (ADR-024); nothing is sent where GA4 is not set up. */
export function trackFileDownload(params: {
  file_name: string
  link_url: string
  dataset_name: string
  resource_id: string
  format?: string | null
  /** Files in a ZIP (ADR-080 decision 7) */
  file_count?: number
}) {
  if (typeof window.gtag === 'function') window.gtag('event', 'file_download', params)
}
