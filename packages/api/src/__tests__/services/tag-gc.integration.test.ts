/**
 * Integration tests for orphaned free-tag garbage collection.
 *
 * Free tags are created on demand when linked to a package; when the last
 * link disappears (package update / purge, org purge) the tag row must be
 * deleted too, or it lingers forever in facets and tag lists.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Client } from 'pg'
import * as schema from '@kukan/db'
import { PackageService } from '../../services/package-service'
import { OrganizationService } from '../../services/organization-service'
import { deleteOrphanFreeTags } from '../../services/tag-service'
import {
  getTestDb,
  getTestDatabaseUrl,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  TEST_USER_ID,
  waitForBlocked,
} from '../test-helpers/test-db'
import { TEST_WEBHOOK } from '../test-helpers/fixtures'
import { mockQueue, mockStorage } from '../test-helpers/test-app'

const db = getTestDb()

let orgId: string

async function tagNames(): Promise<string[]> {
  const result = await db.execute(sql`SELECT name FROM tag ORDER BY name`)
  return result.rows.map((r) => (r as { name: string }).name)
}

function packageInput(name: string, tags: string[]) {
  return {
    name,
    ownerOrg: orgId,
    private: false,
    type: 'dataset',
    extras: {},
    tags: tags.map((t) => ({ name: t })),
    groups: [],
  }
}

function createInput(name: string, tags: string[]) {
  return { ...packageInput(name, tags), resources: [] }
}

const actor = { id: TEST_USER_ID, authMethod: 'session' as const }

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()

  const orgResult = await db.execute(sql`
    INSERT INTO organization (name, state) VALUES ('test-org-tag-gc', 'active') RETURNING id
  `)
  orgId = (orgResult.rows[0] as { id: string }).id
})

afterAll(async () => {
  await closeTestDb()
})

describe('orphan free-tag GC', () => {
  describe('PackageService.update', () => {
    it('deletes tags that lost their last link', async () => {
      const service = new PackageService(db, TEST_WEBHOOK)
      const pkg = await service.create(createInput('pkg-a', ['keep', 'drop']), actor)

      await service.update(pkg.id, packageInput('pkg-a', ['keep']), actor)

      expect(await tagNames()).toEqual(['keep'])
    })

    it('keeps tags still linked to another package', async () => {
      const service = new PackageService(db, TEST_WEBHOOK)
      await service.create(createInput('pkg-a', ['shared']), actor)
      const pkg = await service.create(createInput('pkg-b', ['shared']), actor)

      await service.update(pkg.id, packageInput('pkg-b', []), actor)

      expect(await tagNames()).toEqual(['shared'])
    })

    it('never collects vocabulary tags', async () => {
      const service = new PackageService(db, TEST_WEBHOOK)
      const pkg = await service.create(createInput('pkg-a', []), actor)

      const vocabResult = await db.execute(sql`
        INSERT INTO vocabulary (name) VALUES ('themes') RETURNING id
      `)
      const vocabId = (vocabResult.rows[0] as { id: string }).id
      const vocabTagResult = await db.execute(sql`
        INSERT INTO tag (name, vocabulary_id) VALUES ('vocab-tag', ${vocabId}) RETURNING id
      `)
      const vocabTagId = (vocabTagResult.rows[0] as { id: string }).id
      await db.execute(sql`
        INSERT INTO package_tag (package_id, tag_id) VALUES (${pkg.id}, ${vocabTagId})
      `)

      // Re-linking replaces all links, orphaning the vocabulary tag
      await service.update(pkg.id, packageInput('pkg-a', []), actor)

      expect(await tagNames()).toEqual(['vocab-tag'])
    })
  })

  describe('PackageService.purge', () => {
    it('deletes tags orphaned by the purged package', async () => {
      const service = new PackageService(db, TEST_WEBHOOK)
      await service.create(createInput('pkg-a', ['shared']), actor)
      const pkg = await service.create(createInput('pkg-b', ['shared', 'solo']), actor)

      await service.delete(pkg.id, actor)
      await service.purge(pkg.id, { actor, storage: mockStorage, queue: mockQueue })

      expect(await tagNames()).toEqual(['shared'])
    })
  })

  describe('while another transaction links the same tag', () => {
    async function linkedTags(packageId: string): Promise<string[]> {
      const result = await db.execute(sql`
        SELECT t.name FROM package_tag pt JOIN tag t ON t.id = pt.tag_id
        WHERE pt.package_id = ${packageId}::uuid ORDER BY t.name
      `)
      return result.rows.map((r) => (r as { name: string }).name)
    }

    it('keeps a tag whose new link is not committed yet', async () => {
      const service = new PackageService(db, TEST_WEBHOOK)
      const last = await service.create(createInput('pkg-a', ['shared']), actor)
      const other = await service.create(createInput('pkg-b', []), actor)

      await db.transaction(async (tx) => {
        await tx.execute(sql`
          INSERT INTO package_tag (package_id, tag_id)
          SELECT ${other.id}::uuid, id FROM tag WHERE name = 'shared'
        `)
        // Neither waits for this transaction nor takes the tag from under it
        await service.update(last.id, packageInput('pkg-a', []), actor)
      })

      expect(await linkedTags(other.id)).toEqual(['shared'])
    })

    it('makes the tag anew when the one it found is being deleted', async () => {
      const service = new PackageService(db, TEST_WEBHOOK)
      const last = await service.create(createInput('pkg-a', ['shared']), actor)
      const other = await service.create(createInput('pkg-b', []), actor)

      const blocker = new Client({ connectionString: getTestDatabaseUrl() })
      await blocker.connect()
      try {
        const linking = await drizzle(blocker, { schema }).transaction(async (tx) => {
          await tx.execute(sql`DELETE FROM package_tag WHERE package_id = ${last.id}::uuid`)
          await deleteOrphanFreeTags(tx)
          const linked = service.update(other.id, packageInput('pkg-b', ['shared']), actor)
          linked.catch(() => {})
          await waitForBlocked(blocker, 1)
          return { linked }
        })
        await linking.linked
      } finally {
        await blocker.end()
      }

      expect(await linkedTags(other.id)).toEqual(['shared'])
    })
  })

  describe('OrganizationService.purgeDeletedOrg', () => {
    it('deletes tags orphaned by the purged packages', async () => {
      const pkgService = new PackageService(db, TEST_WEBHOOK)
      await pkgService.create(createInput('pkg-a', ['org-tag-1']), actor)
      await pkgService.create(createInput('pkg-b', ['org-tag-2']), actor)

      const otherOrgResult = await db.execute(sql`
        INSERT INTO organization (name, state) VALUES ('other-org', 'active') RETURNING id
      `)
      const otherOrgId = (otherOrgResult.rows[0] as { id: string }).id
      await pkgService.create(
        { ...createInput('pkg-other', ['other-tag']), ownerOrg: otherOrgId },
        actor
      )

      await db.execute(sql`UPDATE organization SET state = 'deleted' WHERE id = ${orgId}`)

      const orgService = new OrganizationService(db)
      const result = await orgService.purgeDeletedOrg(orgId, { storage: mockStorage })

      expect(result).toEqual({ purged: true, packageCount: 2 })
      expect(await tagNames()).toEqual(['other-tag'])
    })
  })
})
