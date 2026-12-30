/**
 * The site's webhook endpoints (ADR-089), under /api/v1/admin/webhooks. Mounted
 * on the admin router, which already requires a sysadmin. Session only, reads
 * included: a receiver's URL can hold its credential.
 */

import { Hono } from 'hono'
import { z } from 'zod'
import { zValidator } from '../middleware/validator'
import { sessionOnly } from '../middleware/auth'
import { WebhookService, webhookEndpointInputSchema } from '../services/webhook-service'
import type { AppContext } from '../context'

export const webhookAdminRouter = new Hono<{ Variables: AppContext }>()

webhookAdminRouter.use('*', sessionOnly)

const idParam = z.object({ id: z.uuid() })

// GET /api/v1/admin/webhooks — The endpoints, without their secrets
webhookAdminRouter.get('/', async (c) => {
  return c.json({ items: await new WebhookService(c.get('db')).list() })
})

// POST /api/v1/admin/webhooks — Add an endpoint; its secret is shown this once
webhookAdminRouter.post('/', zValidator('json', webhookEndpointInputSchema), async (c) => {
  const service = new WebhookService(c.get('db'))
  return c.json(await service.create(c.req.valid('json'), c.get('user')!), 201)
})

// PUT /api/v1/admin/webhooks/:id
webhookAdminRouter.put(
  '/:id',
  zValidator('param', idParam),
  zValidator('json', webhookEndpointInputSchema),
  async (c) => {
    const service = new WebhookService(c.get('db'))
    const endpoint = await service.update(
      c.req.valid('param').id,
      c.req.valid('json'),
      c.get('user')!
    )
    return c.json({ endpoint })
  }
)

// DELETE /api/v1/admin/webhooks/:id
webhookAdminRouter.delete('/:id', zValidator('param', idParam), async (c) => {
  await new WebhookService(c.get('db')).remove(c.req.valid('param').id, c.get('user')!)
  return c.body(null, 204)
})

// POST /api/v1/admin/webhooks/:id/secret — Make a new secret, shown this once
webhookAdminRouter.post('/:id/secret', zValidator('param', idParam), async (c) => {
  const service = new WebhookService(c.get('db'))
  return c.json({
    secret: await service.regenerateSecret(c.req.valid('param').id, c.get('user')!),
  })
})

// POST /api/v1/admin/webhooks/:id/test — Have the worker send a test event
webhookAdminRouter.post('/:id/test', zValidator('param', idParam), async (c) => {
  await new WebhookService(c.get('db')).sendTest(c.req.valid('param').id, c.get('queue'))
  return c.body(null, 202)
})
