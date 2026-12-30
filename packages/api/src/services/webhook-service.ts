/**
 * Telling the outside what happened to a dataset (ADR-089): the site's
 * endpoints, and the jobs that send to them.
 */

import { randomBytes } from 'node:crypto'
import { and, arrayContains, asc, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database, Transaction } from '@kukan/db'
import { organization, packageTable, webhookEndpoint } from '@kukan/db'
import type { JobQueue } from '@kukan/queue'
import {
  checkUrlSafety,
  datasetPath,
  DELIVER_WEBHOOK_JOB_TYPE,
  NotFoundError,
  publicOrigin,
  urlProblemMessage,
  VALIDATION_MESSAGES,
  WEBHOOK_EVENTS,
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_TEST_EVENT,
  type DatasetWebhookEvent,
  type Env,
  type WebhookDelivery,
  type WebhookEvent,
  type WebhookEventType,
  type WebhookResult,
} from '@kukan/shared'
import { isPublicPackage, publicPackageSql } from '../auth/permissions'
import { writeAudit, type AuditActor } from './audit'

/** Standard Webhooks asks for 24 to 64 bytes */
const SECRET_BYTES = 32

export const webhookEndpointInputSchema = z.object({
  label: z
    .string()
    .trim()
    .max(100, VALIDATION_MESSAGES.tooLong)
    .transform((label) => label || null)
    .nullable()
    .default(null),
  url: z
    .string()
    .trim()
    .max(2000, VALIDATION_MESSAGES.tooLong)
    .superRefine((value, ctx) => {
      const problem = checkUrlSafety(value)
      if (problem) {
        ctx.addIssue({ code: 'custom', message: urlProblemMessage(problem) })
        return
      }
      const { username, password } = new URL(value)
      if (username || password) {
        ctx.addIssue({ code: 'custom', message: VALIDATION_MESSAGES.urlCredentials })
      }
    }),
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1)
    .transform((events) => [...new Set(events)]),
  enabled: z.boolean(),
})
export type WebhookEndpointInput = z.infer<typeof webhookEndpointInputSchema>

type EndpointRow = typeof webhookEndpoint.$inferSelect

export interface WebhookEndpointView extends WebhookEndpointInput {
  id: string
  lastSentAt: Date | null
  lastResult: WebhookResult | null
}

export class WebhookService {
  constructor(private db: Database) {}

  /** An endpoint with its secret, for the worker alone */
  async endpoint(id: string): Promise<EndpointRow | null> {
    const [row] = await this.db.select().from(webhookEndpoint).where(eq(webhookEndpoint.id, id))
    return row ?? null
  }

  /** Every endpoint, in the order they were made */
  async list(): Promise<WebhookEndpointView[]> {
    const rows = await this.db
      .select()
      .from(webhookEndpoint)
      .orderBy(asc(webhookEndpoint.created), asc(webhookEndpoint.id))
    return rows.map(toView)
  }

  /** The secret is returned here and by `regenerateSecret`, and nowhere else */
  async create(
    input: WebhookEndpointInput,
    actor: AuditActor
  ): Promise<{ endpoint: WebhookEndpointView; secret: string }> {
    return this.db.transaction(async (tx) => {
      const secret = generateSecret()
      const [created] = await tx
        .insert(webhookEndpoint)
        .values({ ...input, secret })
        .returning()
      await writeAudit(tx, actor, {
        entityType: 'webhook_endpoint',
        entityId: created!.id,
        action: 'create',
        changes: auditSettings(created!),
      })
      return { endpoint: toView(created!), secret }
    })
  }

  async update(
    id: string,
    input: WebhookEndpointInput,
    actor: AuditActor
  ): Promise<WebhookEndpointView> {
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ url: webhookEndpoint.url })
        .from(webhookEndpoint)
        .where(eq(webhookEndpoint.id, id))
        .for('update')
      if (!existing) throw notFound(id)
      const [updated] = await tx
        .update(webhookEndpoint)
        .set({ ...input, updated: new Date() })
        .where(eq(webhookEndpoint.id, id))
        .returning()
      await writeAudit(tx, actor, {
        entityType: 'webhook_endpoint',
        entityId: id,
        action: 'update',
        // The host alone would not show a change of path
        changes: { ...auditSettings(updated!), urlChanged: existing.url !== updated!.url },
      })
      return toView(updated!)
    })
  }

  /** Make a new secret; the old one stops being used at once */
  async regenerateSecret(id: string, actor: AuditActor): Promise<string> {
    return this.db.transaction(async (tx) => {
      const secret = generateSecret()
      const [updated] = await tx
        .update(webhookEndpoint)
        .set({ secret, updated: new Date() })
        .where(eq(webhookEndpoint.id, id))
        .returning()
      if (!updated) throw notFound(id)
      await writeAudit(tx, actor, {
        entityType: 'webhook_endpoint',
        entityId: id,
        action: 'regenerate-secret',
        changes: auditTarget(updated),
      })
      return secret
    })
  }

  /** What is still queued for it ends unsent */
  async remove(id: string, actor: AuditActor): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(webhookEndpoint)
        .where(eq(webhookEndpoint.id, id))
        .returning()
      if (!deleted) throw notFound(id)
      await writeAudit(tx, actor, {
        entityType: 'webhook_endpoint',
        entityId: id,
        action: 'delete',
        changes: auditTarget(deleted),
      })
    })
  }

  /** Queue a test event, sent even while the endpoint is off */
  async sendTest(id: string, queue: JobQueue): Promise<void> {
    if (!(await this.endpoint(id))) throw notFound(id)
    await enqueueDeliveries(queue, [id], {
      type: WEBHOOK_TEST_EVENT,
      timestamp: new Date().toISOString(),
      data: {},
    })
  }

  /**
   * Whether an event queued earlier still says what is so: a dataset withdrawn
   * since must not be announced as published, nor the other way round.
   */
  async stillHolds(event: DatasetWebhookEvent): Promise<boolean> {
    const [row] = await this.db
      .select({ id: packageTable.id })
      .from(packageTable)
      .where(and(eq(packageTable.id, event.data.dataset.id), publicPackageSql()))
    return !!row === (event.type === 'dataset.published')
  }

  async recordResult(endpointId: string, result: WebhookResult): Promise<void> {
    await this.db
      .update(webhookEndpoint)
      .set({ lastSentAt: new Date(), lastResult: result })
      .where(eq(webhookEndpoint.id, endpointId))
  }
}

/** What queuing an event takes beside the transaction */
export interface WebhookDeps {
  queue: JobQueue
  env: Pick<Env, 'BETTER_AUTH_URL'>
}

type PackageRow = Pick<
  typeof packageTable.$inferSelect,
  'id' | 'name' | 'title' | 'ownerOrg' | 'state' | 'private'
>

/** An operation on a dataset, which may have changed whether it is public */
export interface VisibilityChange {
  /** null where the operation creates it */
  before: PackageRow | null
  after: PackageRow
  trigger: DatasetWebhookEvent['data']['trigger']
  actor: AuditActor
}

/**
 * Queue an event where an operation changed whether a dataset is public, in
 * the operation's own transaction. The body is built here, so a retry sends
 * the same one: the values after for `published`, and before for
 * `unpublished` — what was changed while withdrawing it was never public.
 *
 * Call it with the dataset's row locked, so that `timestamp` orders events.
 */
export async function queueVisibilityEvent(
  tx: Transaction,
  { queue, env }: WebhookDeps,
  change: VisibilityChange
): Promise<void> {
  const wasPublic = !!change.before && isPublicPackage(change.before)
  if (wasPublic === isPublicPackage(change.after)) return
  const type: WebhookEventType = wasPublic ? 'dataset.unpublished' : 'dataset.published'

  const endpoints = await tx
    .select({ id: webhookEndpoint.id })
    .from(webhookEndpoint)
    .where(and(eq(webhookEndpoint.enabled, true), arrayContains(webhookEndpoint.events, [type])))
  if (endpoints.length === 0) return

  const pkg = wasPublic ? change.before! : change.after
  const [org] = pkg.ownerOrg
    ? await tx
        .select({ id: organization.id, name: organization.name, title: organization.title })
        .from(organization)
        .where(eq(organization.id, pkg.ownerOrg))
    : []
  await enqueueDeliveries(
    queue,
    endpoints.map(({ id }) => id),
    {
      type,
      timestamp: new Date().toISOString(),
      data: {
        trigger: change.trigger,
        via: change.actor.authMethod === 'token' ? 'token' : 'session',
        dataset: {
          id: pkg.id,
          name: pkg.name,
          title: pkg.title,
          // By ID: the name can change, and another dataset can then take it
          url: `${publicOrigin(env)}${datasetPath(pkg.id)}`,
        },
        organization: org ?? null,
      },
    },
    tx
  )
}

/** A job for each endpoint, so that one failing holds up none of the others */
async function enqueueDeliveries(
  queue: JobQueue,
  endpointIds: string[],
  event: WebhookEvent,
  tx?: Transaction
): Promise<void> {
  const deliveries: WebhookDelivery[] = endpointIds.map((endpointId) => ({ endpointId, event }))
  await queue.enqueueMany(DELIVER_WEBHOOK_JOB_TYPE, deliveries, { priority: 'normal', tx })
}

function notFound(id: string): NotFoundError {
  return new NotFoundError('Webhook endpoint', id)
}

/** As Standard Webhooks writes one */
function generateSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString('base64')}`
}

function toView(row: EndpointRow): WebhookEndpointView {
  const { id, label, url, events, enabled, lastSentAt, lastResult } = row
  return { id, label, url, events, enabled, lastSentAt, lastResult }
}

/** The URL's host alone: some receivers take their credential in the path or query */
function auditTarget(row: EndpointRow) {
  return { label: row.label, host: new URL(row.url).host }
}

function auditSettings(row: EndpointRow) {
  return { ...auditTarget(row), events: row.events, enabled: row.enabled }
}
