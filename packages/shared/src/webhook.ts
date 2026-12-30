/** Telling the outside what happened to a dataset (ADR-089) */

/** The events an endpoint can choose */
export const WEBHOOK_EVENTS = ['dataset.published', 'dataset.unpublished'] as const
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number]

/** Sent by the settings screen's button alone, whatever the endpoint chose */
export const WEBHOOK_TEST_EVENT = 'webhook.test' as const

/** What a Standard Webhooks secret starts with, before its key in base64 */
export const WEBHOOK_SECRET_PREFIX = 'whsec_'

/**
 * How the last delivery went: the status the receiver answered with, or why
 * there is none. Never more than this — a sysadmin could otherwise use the
 * endpoint to look around the network the worker is in.
 */
export const WEBHOOK_NO_RESPONSE = 'no-response' as const
export const WEBHOOK_HTTPS_REQUIRED = 'https-required' as const
export type WebhookResult = `${number}` | typeof WEBHOOK_NO_RESPONSE | typeof WEBHOOK_HTTPS_REQUIRED

export function webhookSucceeded(result: string): boolean {
  return /^2\d\d$/.test(result)
}
