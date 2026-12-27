import { describe, it, expect, beforeEach } from 'vitest'
import { GroupService } from '../../services/group-service'
import { createMockDb } from '../test-helpers/mock-db'
import { createGroupFixture, TEST_ACTOR } from '../test-helpers/fixtures'

const ACTOR = { id: 'admin-1', authMethod: 'session' as const }

describe('GroupService', () => {
  let service: GroupService
  let mock: ReturnType<typeof createMockDb>

  beforeEach(() => {
    mock = createMockDb()
    service = new GroupService(mock.db)
  })

  describe('list', () => {
    it('should return paginated result', async () => {
      mock.addResult([])

      const result = await service.list({ offset: 0, limit: 20 })
      expect(result.total).toBe(0)
      expect(result.items).toEqual([])
    })
  })

  describe('getByNameOrId', () => {
    it('should return group when found by name', async () => {
      const group = createGroupFixture({ name: 'my-group' })
      mock.addResult([group])

      const result = await service.getByNameOrId('my-group')
      expect(result.name).toBe('my-group')
    })

    it('should return group when found by UUID', async () => {
      const group = createGroupFixture()
      mock.addResult([group])

      const result = await service.getByNameOrId(group.id as string)
      expect(result.id).toBe(group.id)
    })

    it('should throw NotFoundError when not found', async () => {
      mock.addResult([])
      await expect(service.getByNameOrId('nonexistent')).rejects.toThrow(
        'Group not found: nonexistent'
      )
    })
  })

  describe('create', () => {
    it('should throw ValidationError if name already exists', async () => {
      mock.addResult([createGroupFixture()])
      await expect(service.create({ name: 'duplicate', extras: {} }, TEST_ACTOR)).rejects.toThrow(
        'Group name already exists'
      )
    })

    it('should create group successfully', async () => {
      const created = createGroupFixture({ name: 'new-group' })
      mock.addResult([]) // name check
      mock.addResult([created]) // insert returning

      const result = await service.create({ name: 'new-group', extras: {} }, TEST_ACTOR)
      expect(result.name).toBe('new-group')
    })
  })

  describe('update', () => {
    it('should update and return the group', async () => {
      const grp = createGroupFixture()
      mock.addResult([{ name: grp.name }]) // the name, read under the row's lock
      mock.addResult([{ ...grp, title: 'Updated Title' }]) // update returning

      const result = await service.update(
        grp.id,
        {
          name: 'test-group',
          title: 'Updated Title',
          extras: {},
        },
        TEST_ACTOR
      )
      expect(result.title).toBe('Updated Title')
    })
  })

  describe('delete', () => {
    it('should soft delete the group', async () => {
      const group = createGroupFixture()
      // The row's lock, between the two passes that mark its datasets
      for (let i = 0; i < 3; i++) mock.addResult([])
      mock.addResult([{ id: group.id }]) // update returning

      const result = await service.delete(group.id, TEST_ACTOR)
      expect(result).toEqual({ success: true })
    })
  })

  describe('listMembers', () => {
    it('should return members with user info', async () => {
      mock.addResult([
        {
          id: 'mem-1',
          userId: 'user-1',
          role: 'editor',
          created: new Date(),
          userName: 'bob',
          email: 'bob@example.com',
          displayName: 'Bob',
        },
      ])

      const result = await service.listMembers('grp-1')
      expect(result).toHaveLength(1)
      expect(result[0].role).toBe('editor')
      expect(result[0].email).toBe('bob@example.com')
    })

    it('should return empty array when no members', async () => {
      mock.addResult([])
      const result = await service.listMembers('grp-1')
      expect(result).toEqual([])
    })
  })

  describe('addMember', () => {
    it('should create new membership', async () => {
      mock.addResult([{ id: 'user-1' }]) // user exists
      mock.addResult([]) // no existing membership
      mock.addResult([{ id: 'mem-1', userId: 'user-1', groupId: 'grp-1', role: 'member' }])

      const result = await service.addMember('grp-1', 'user-1', 'member', ACTOR)
      expect(result.role).toBe('member')
    })

    it('should update role if already a member', async () => {
      mock.addResult([{ id: 'user-1' }]) // user exists
      mock.addResult([{ id: 'mem-1' }]) // existing membership
      mock.addResult([{ id: 'mem-1', role: 'admin' }]) // update returning

      const result = await service.addMember('grp-1', 'user-1', 'admin', ACTOR)
      expect(result.role).toBe('admin')
    })

    it('should throw NotFoundError if user does not exist', async () => {
      mock.addResult([]) // user not found

      await expect(service.addMember('grp-1', 'no-user', 'member', ACTOR)).rejects.toThrow(
        'User not found: no-user'
      )
    })
  })

  describe('removeMember', () => {
    it('should remove membership and return success', async () => {
      mock.addResult([{ id: 'mem-1' }]) // delete returning

      const result = await service.removeMember('grp-1', 'user-1', ACTOR)
      expect(result).toEqual({ success: true })
    })

    it('should throw NotFoundError when membership does not exist', async () => {
      mock.addResult([]) // delete returns nothing

      await expect(service.removeMember('grp-1', 'no-user', ACTOR)).rejects.toThrow(
        'Membership not found'
      )
    })
  })
})
