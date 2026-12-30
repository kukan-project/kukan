/** Sending one event to one of the site's webhook endpoints (ADR-089) */

import { createHmac } from 'node:crypto'
import type { WebhookService } from '@kukan/api/services/webhook-service'
import {
  WEBHOOK_HTTPS_REQUIRED,
  WEBHOOK_NO_RESPONSE,
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_TEST_EVENT,
  webhookSucceeded,
  type Logger,
  type WebhookDelivery,
  type WebhookEvent,
  type WebhookResult,
} from '@kukan/shared'
import { WEBHOOK_TIMEOUT_MS } from '@/config'
import { discardBody, safeFetch } from '@/safe-fetch'

/** A Standard Webhooks `v1` signature of a body, for the receiver to check */
export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.slice(WEBHOOK_SECRET_PREFIX.length), 'base64')
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`
}

const FAILURES: Record<string, string> = {
  [WEBHOOK_NO_RESPONSE]: 'No response from the webhook endpoint',
  [WEBHOOK_HTTPS_REQUIRED]: 'The webhook endpoint must be an https URL on this site',
}

/**
 * Send an event as its endpoint stands now, and record how it went.
 *
 * @param jobId sent as `webhook-id`: a retry is the same job, so a receiver
 *   can tell one it has already taken
 * @throws where it was not taken, for the queue's retry. A test is sent once:
 *   its result is what the screen is waiting for.
 */
export async function deliverWebhook(
  jobId: string,
  { endpointId, event }: WebhookDelivery,
  deps: {
    webhooks: Pick<WebhookService, 'endpoint' | 'stillHolds' | 'recordResult'>
    /** Where private networks are refused, the way there is the internet */
    httpsOnly: boolean
    log: Logger
  }
): Promise<void> {
  const { webhooks, log } = deps
  const endpoint = await webhooks.endpoint(endpointId)
  if (!endpoint) return
  if (event.type !== WEBHOOK_TEST_EVENT) {
    if (!endpoint.enabled || !endpoint.events.includes(event.type)) return
    if (!(await webhooks.stillHolds(event))) {
      log.info({ event: event.type }, 'Webhook event no longer holds, not sent')
      return
    }
  }

  // The host and no more, here and below: a URL's path can hold the receiver's
  // credential, and the job list shows the error
  const { host, protocol } = new URL(endpoint.url)
  const result =
    deps.httpsOnly && protocol !== 'https:'
      ? WEBHOOK_HTTPS_REQUIRED
      : await post(jobId, event, endpoint, log)
  await webhooks.recordResult(endpoint.id, result)
  log.info({ event: event.type, endpointId, host, result }, 'Webhook delivery finished')

  if (event.type !== WEBHOOK_TEST_EVENT && !webhookSucceeded(result)) {
    throw new Error(`${FAILURES[result] ?? `The webhook endpoint answered ${result}`} (${host})`)
  }
}

async function post(
  id: string,
  event: WebhookEvent,
  { url, secret }: { url: string; secret: string },
  log: Logger
): Promise<WebhookResult> {
  // One string, signed and sent: a receiver checks the bytes it was given
  const body = JSON.stringify(event)
  const timestamp = Math.floor(Date.now() / 1000)
  try {
    const response = await safeFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signWebhook(secret, id, timestamp, body),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    await discardBody(response)
    return `${response.status}`
  } catch (err) {
    // The reason describes the network the worker is in, so the log alone has
    // it
    log.warn({ err, host: new URL(url).host }, 'No response from the webhook endpoint')
    return WEBHOOK_NO_RESPONSE
  }
}
