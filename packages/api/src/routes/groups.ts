/**
 * KUKAN Groups REST API Routes
 * /api/v1/groups endpoints
 */

import { Hono } from 'hono'
import { zValidator, offsetParam, limitParam } from '../middleware/validator'
import { z } from 'zod'
import { GroupService } from '../services/group-service'
import { assertFoundById } from '../services/name-or-id'
import { enqueueSearchDocSync } from '../services/search/search-index'
import {
  createGroupSchema,
  updateGroupSchema,
  UnauthorizedError,
  SysadminRequiredError,
} from '@kukan/shared'
import { checkGroupRole, ROSTER_ROLE } from '../auth/permissions'
import { publicCache } from '../middleware/cache-control'
import type { AppContext } from '../context'

export const groupsRouter = new Hono<{ Variables: AppContext }>()

// GET /api/v1/groups - List groups with pagination and search
groupsRouter.get(
  '/',
  publicCache(),
  zValidator(
    'query',
    z.object({
      offset: offsetParam.default(0),
      limit: limitParam(100).default(20),
      q: z.string().optional(),
      orderBy: z.enum(['name', 'datasetCount']).default('name'),
    })
  ),
  async (c) => {
    const params = c.req.valid('query')
    const service = new GroupService(c.get('db'))
    // The viewer decides which rows carry a member count and scopes the
    // dataset counts (packageVisibilitySql); publicCache() keeps only the
    // anonymous response in the shared cache.
    const result = await service.list(params, c.get('user'))
    return c.json(result)
  }
)

// POST /api/v1/groups - Create new group (sysadmin only)
groupsRouter.post('/', zValidator('json', createGroupSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()
  if (!user.sysadmin) throw new SysadminRequiredError('Only sysadmin can create groups')

  const input = c.req.valid('json')
  const service = new GroupService(c.get('db'))
  const grp = await service.create(input, user)
  return c.json(grp, 201)
})

// GET /api/v1/groups/:nameOrId - Get group by name or ID
groupsRouter.get('/:nameOrId', publicCache(), async (c) => {
  const nameOrId = c.req.param('nameOrId')
  const service = new GroupService(c.get('db'))
  const grp = await service.getByNameOrId(nameOrId)
  return c.json(grp)
})

// PUT /api/v1/groups/:nameOrId - Update group (sysadmin or group admin)
groupsRouter.put('/:nameOrId', zValidator('json', updateGroupSchema), async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const service = new GroupService(db)
  const existing = await service.getByNameOrId(nameOrId)
  await checkGroupRole(db, user, existing.id, 'admin')

  const input = c.req.valid('json')
  const grp = await service.update(existing.id, input, user)
  // A rename marked the group's datasets; the job rewrites their documents.
  // Asked for every time: whether it was a rename is the service's to tell,
  // read under the row's lock, and a job with nothing marked does nothing
  await enqueueSearchDocSync(c.get('queue'), c.get('logger'))
  return c.json(grp)
})

// DELETE /api/v1/groups/:nameOrId - Delete group (sysadmin or group admin)
groupsRouter.delete('/:nameOrId', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const db = c.get('db')
  const nameOrId = c.req.param('nameOrId')
  const service = new GroupService(db)
  const existing = await service.getByNameOrId(nameOrId)
  await checkGroupRole(db, user, existing.id, 'admin')

  const result = await service.delete(existing.id, user)
  // The delete marked the group's datasets; the job drops the group from them
  await enqueueSearchDocSync(c.get('queue'), c.get('logger'))
  return c.json(result)
})

// POST /api/v1/groups/:nameOrId/purge - Permanently delete a soft-deleted group (sysadmin only)
groupsRouter.post('/:nameOrId/purge', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()
  if (!user.sysadmin) throw new SysadminRequiredError('Only sysadmin can purge groups')

  const db = c.get('db')
  const service = new GroupService(db)
  const nameOrId = c.req.param('nameOrId')
  const existing = await service.getByNameOrId(nameOrId, 'deleted')
  assertFoundById('Group', nameOrId, existing)

  const result = await service.purge(existing.id, user)
  // The purge marked the group's datasets; the job drops the name from them
  await enqueueSearchDocSync(c.get('queue'), c.get('logger'))
  return c.json(result)
})

// POST /api/v1/groups/:nameOrId/restore - Restore a soft-deleted group (sysadmin only)
groupsRouter.post('/:nameOrId/restore', async (c) => {
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()
  if (!user.sysadmin) throw new SysadminRequiredError('Only sysadmin can restore groups')

  const db = c.get('db')
  const service = new GroupService(db)
  const nameOrId = c.req.param('nameOrId')
  const existing = await service.getByNameOrId(nameOrId, 'deleted')

  const result = await service.restore(existing.id, user)
  // The restore marked the group's datasets; the job puts the group back on them
  await enqueueSearchDocSync(c.get('queue'), c.get('logger'))
  return c.json(result)
})

// ── Member management ──

// GET /api/v1/groups/:nameOrId/members - List members
groupsRouter.get('/:nameOrId/members', async (c) => {
  const db = c.get('db')
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const service = new GroupService(db)
  const grp = await service.getByNameOrId(c.req.param('nameOrId'))
  await checkGroupRole(db, user, grp.id, ROSTER_ROLE)

  const members = await service.listMembers(grp.id)
  return c.json({ items: members })
})

// POST /api/v1/groups/:nameOrId/members - Add or update member
groupsRouter.post(
  '/:nameOrId/members',
  zValidator(
    'json',
    z.object({
      user_id: z.string().min(1),
      role: z.enum(['admin', 'editor', 'member']).default('member'),
    })
  ),
  async (c) => {
    const db = c.get('db')
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()

    const service = new GroupService(db)
    const grp = await service.getByNameOrId(c.req.param('nameOrId'))
    await checkGroupRole(db, user, grp.id, 'admin')

    const { user_id, role } = c.req.valid('json')
    const result = await service.addMember(grp.id, user_id, role, user)
    return c.json(result, 201)
  }
)

// DELETE /api/v1/groups/:nameOrId/members/:userId - Remove member
groupsRouter.delete('/:nameOrId/members/:userId', async (c) => {
  const db = c.get('db')
  const user = c.get('user')
  if (!user) throw new UnauthorizedError()

  const service = new GroupService(db)
  const grp = await service.getByNameOrId(c.req.param('nameOrId'))
  await checkGroupRole(db, user, grp.id, 'admin')

  const result = await service.removeMember(grp.id, c.req.param('userId'), user)
  return c.json(result)
})
