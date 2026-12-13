/**
 * The site's OIDC IdP (ADR-076 §1), under /api/v1/admin/sso. Mounted on the
 * admin router, which already requires a sysadmin.
 *
 * Whoever can point the site at another IdP can sign in as its users, so a
 * change takes a session, not a token, and the password entered again.
 */

import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { NotFoundError, publicOrigin, userEmailSchema } from '@kukan/shared'
import { zValidator } from '../middleware/validator'
import { sessionOnly } from '../middleware/auth'
import { ssoProviderInputSchema } from '../services/sso-provider-service'
import { SsoLinkService } from '../services/sso-link-service'
import { SSO_CALLBACK_PATH } from '../auth/sso'
import type { AppContext } from '../context'

export const ssoAdminRouter = new Hono<{ Variables: AppContext }>()

const currentPassword = z.string().min(1).max(1000)

// GET /api/v1/admin/sso — The IdP without its secret, and the URI to register at it
ssoAdminRouter.get('/', async (c) => {
  return c.json({
    provider: await c.get('ssoProviders').get(),
    callbackUrl: `${publicOrigin(c.get('env'))}/api/auth${SSO_CALLBACK_PATH}`,
  })
})

// PUT /api/v1/admin/sso — Create or replace the IdP
ssoAdminRouter.put(
  '/',
  sessionOnly,
  zValidator('json', ssoProviderInputSchema.extend({ currentPassword })),
  async (c) => {
    const { currentPassword: password, ...input } = c.req.valid('json')
    // Better Auth's INVALID_PASSWORD when it does not match
    await c.get('auth').api.verifyPassword({ body: { password }, headers: c.req.raw.headers })
    return c.json(await c.get('ssoProviders').save(input, c.get('user')!))
  }
)

// DELETE /api/v1/admin/sso — Delete the IdP and its links
ssoAdminRouter.delete(
  '/',
  sessionOnly,
  zValidator('json', z.object({ currentPassword })),
  async (c) => {
    const { currentPassword: password } = c.req.valid('json')
    await c.get('auth').api.verifyPassword({ body: { password }, headers: c.req.raw.headers })
    await c.get('ssoProviders').remove(c.get('user')!)
    return c.body(null, 204)
  }
)

const links = (c: Context<{ Variables: AppContext }>) =>
  new SsoLinkService(c.get('db'), c.get('ssoProviders'))

// GET /api/v1/admin/sso/links/:userId — Whether the user links by email, and why the last sign-in was refused
ssoAdminRouter.get('/links/:userId', async (c) => {
  return c.json(await links(c).status(c.req.param('userId')))
})

// PUT /api/v1/admin/sso/reservations/:userId — Link the next SSO sign-in returning this email to the user (ADR-076 §4)
ssoAdminRouter.put(
  '/reservations/:userId',
  sessionOnly,
  zValidator('json', z.object({ email: userEmailSchema })),
  async (c) => {
    const { email } = c.req.valid('json')
    await links(c).reserve(c.req.param('userId'), email, c.get('user')!)
    return c.body(null, 204)
  }
)

// DELETE /api/v1/admin/sso/reservations/:userId — Withdraw the user's reservation
ssoAdminRouter.delete('/reservations/:userId', sessionOnly, async (c) => {
  if (!(await links(c).cancelReservation(c.req.param('userId'), c.get('user')!))) {
    throw new NotFoundError('Reservation')
  }
  return c.body(null, 204)
})

// DELETE /api/v1/admin/sso/links/:userId — Undo a wrong link, ending the user's sessions and API tokens
ssoAdminRouter.delete('/links/:userId', sessionOnly, async (c) => {
  if (!(await links(c).unlink(c.req.param('userId'), c.get('user')!))) {
    throw new NotFoundError('SSO link')
  }
  return c.body(null, 204)
})
