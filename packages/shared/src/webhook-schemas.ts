/** The Zod schemas of `webhook.ts`, apart for the reason `pipeline-schemas.ts` gives */

import { z } from 'zod'
import { WEBHOOK_EVENTS, WEBHOOK_TEST_EVENT } from './webhook'

const namedSchema = z.object({ id: z.uuid(), name: z.string(), title: z.string().nullable() })

const datasetEventSchema = z.object({
  type: z.enum(WEBHOOK_EVENTS),
  /** When it happened, not when it was sent */
  timestamp: z.iso.datetime(),
  data: z.object({
    /** The audit log's name for the operation (ADR-085) */
    trigger: z.enum(['create', 'publish', 'restore', 'update', 'delete']),
    via: z.enum(['session', 'token']),
    dataset: namedSchema.extend({ url: z.string() }),
    organization: namedSchema.nullable(),
  }),
})
export type DatasetWebhookEvent = z.infer<typeof datasetEventSchema>

const testEventSchema = z.object({
  type: z.literal(WEBHOOK_TEST_EVENT),
  timestamp: z.iso.datetime(),
  data: z.object({}),
})

/** A `deliver-webhook` job's payload: one event, to one endpoint */
export const deliverWebhookJobSchema = z.object({
  endpointId: z.uuid(),
  /** The body it sends */
  event: z.discriminatedUnion('type', [datasetEventSchema, testEventSchema]),
})
export type WebhookDelivery = z.infer<typeof deliverWebhookJobSchema>
export type WebhookEvent = WebhookDelivery['event']
