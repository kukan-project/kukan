/**
 * The SQL these endpoints emit, pinned ahead of the queries being rewritten.
 *
 * Moving a query from a raw string to typed references is not a refactor a type
 * check can vouch for, and the failure is silent rather than loud. The sharpest
 * case is the correlated subquery: drizzle drops the table qualifier from a bare
 * column placed directly in a select projection, so `WHERE "package"."owner_org"
 * = "organization"."id"` becomes `WHERE "owner_org" = "id"` — a subquery that
 * compares a row to itself, counts zero, and raises nothing. Row-count
 * assertions pass through it too, whenever the fixture's expected count happens
 * to be zero. A query that merely counts can lose its join or its filter the
 * same way, and return a plausible number.
 *
 * So the shape itself is the thing under test. A rewrite that changes nothing
 * shows an empty diff here; one that drops a qualifier, a join or a condition
 * shows what it dropped, in review.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { packageTable, resource, resourcePipeline, resourceVersion } from '@kukan/db'
import { createTestApp, defaultTestUser, mockTransaction } from '../test-helpers/test-app'
import { PostgresSearchAdapter } from '@kukan/search-adapter'
import { PackageService } from '../../services/package-service'
import { queueStrandedResourcePurges } from '../../services/resource-purge'
import { OrganizationService } from '../../services/organization-service'
import { sweepContentIndexMarks } from '../../services/search/content-index-sweep'
import {
  readBeforeFirstVersion,
  ResourceVersionService,
} from '../../services/resource-version-service'
import {
  getTestDb,
  createQueryRecorder,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  ensureOutsiderUser,
  OUTSIDER_USER_ID,
} from '../test-helpers/test-db'
import { TEST_ACTOR } from '../test-helpers/fixtures'

const db = getTestDb()
const { db: recorder, queries } = createQueryRecorder()

/** The viewer decides which branch of the member-count SQL is emitted. */
const outsider = {
  id: OUTSIDER_USER_ID,
  email: 'outsider@example.com',
  name: 'outsider',
  sysadmin: false,
}

const sysadminApp = createTestApp(recorder)
const memberApp = createTestApp(recorder, { user: outsider })
const anonymousApp = createTestApp(recorder, { user: null })

/** Rows to find, so each request takes the branch that reaches the database
 *  rather than an early return on an empty result. Seeded through the plain
 *  handle, which keeps the fixture's own statements off the recorder. */
beforeAll(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await ensureOutsiderUser()

  const seedApp = createTestApp(db)
  await seedApp.request('/api/v1/organizations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'shape-org', title: 'Shape Org' }),
  })
  await seedApp.request('/api/v1/organizations/shape-org/members', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: OUTSIDER_USER_ID, role: 'member' }),
  })
  await seedApp.request('/api/v1/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'shape-group', title: 'Shape Group' }),
  })
})

beforeEach(() => {
  queries.length = 0
})

afterAll(async () => {
  await closeTestDb()
})

/** The statements the recorder saw, asserted non-empty — a run that queried
 *  nothing would otherwise pin an empty list and pass forever. */
function recorded(): string[] {
  const emitted = queries.map((query) => query.trim())
  expect(emitted.length).toBeGreaterThan(0)
  return emitted
}

/** The statements one request emitted, in order. */
async function sqlFor(app: ReturnType<typeof createTestApp>, path: string): Promise<string[]> {
  const res = await app.request(path)
  expect(res.status).toBe(200)
  return recorded()
}

describe('emitted SQL shape', () => {
  describe('GET /api/v1/organizations', () => {
    it('pins the anonymous shape', async () => {
      expect(await sqlFor(anonymousApp, '/api/v1/organizations')).toMatchSnapshot()
    })

    it('pins the member shape', async () => {
      expect(await sqlFor(memberApp, '/api/v1/organizations')).toMatchSnapshot()
    })

    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/organizations')).toMatchSnapshot()
    })

    it('pins the dataset-count ordering shape', async () => {
      expect(
        await sqlFor(anonymousApp, '/api/v1/organizations?orderBy=datasetCount')
      ).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/groups', () => {
    it('pins the anonymous shape', async () => {
      expect(await sqlFor(anonymousApp, '/api/v1/groups')).toMatchSnapshot()
    })

    it('pins the member shape', async () => {
      expect(await sqlFor(memberApp, '/api/v1/groups')).toMatchSnapshot()
    })

    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/groups')).toMatchSnapshot()
    })
  })

  // Driven through the service: the route asks the search adapter first, and
  // the stub answers with no matches, which short-circuits the list before it
  // reaches the database (packages/api/src/services/package-service.ts).
  describe('PackageService.list', () => {
    it('pins the list shape', async () => {
      await new PackageService(recorder).list({ limit: 20, viewer: undefined })
      expect(recorded()).toMatchSnapshot()
    })
  })

  describe('PostgresSearchAdapter.search, by vocabulary (ADR-073)', () => {
    it('pins the shape', async () => {
      await new PostgresSearchAdapter(recorder).search({
        q: '',
        facets: true,
        vocabularyFacets: true,
        filters: { areas: ['130001'], areaPlaces: ['131016'], meanings: ['admin-area'] },
      })
      expect(recorded()).toMatchSnapshot()
    })
  })

  // The sign-in methods are correlated subqueries in the projection, the shape
  // this file exists for
  describe('GET /api/v1/admin/users', () => {
    it('pins the list shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/admin/users')).toMatchSnapshot()
    })

    // Every filter at once: the sign-in and organization ones are subqueries in WHERE
    it('pins the filtered shape', async () => {
      expect(
        await sqlFor(
          sysadminApp,
          '/api/v1/admin/users?q=a&includeDeleted=true&role=sysadmin&organization=org-a&password=true&ssoLinked=true&orderBy=name'
        )
      ).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/admin/audit-log', () => {
    it('pins the filtered shape', async () => {
      expect(
        await sqlFor(
          sysadminApp,
          '/api/v1/admin/audit-log?q=a&user=a&target=a&entityType=package&action=update&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z'
        )
      ).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/admin/sign-in-log', () => {
    it('pins the filtered shape', async () => {
      expect(
        await sqlFor(
          sysadminApp,
          '/api/v1/admin/sign-in-log?q=a&user=a&event=sign-in&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z'
        )
      ).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/users/me/organizations', () => {
    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/users/me/organizations')).toMatchSnapshot()
    })

    it('pins the member shape', async () => {
      expect(await sqlFor(memberApp, '/api/v1/users/me/organizations')).toMatchSnapshot()
    })
  })

  // No endpoint reaches this — the backfill correlates to the row it is
  // reading, from a select the service builds itself, and lost that
  // correlation once.
  describe('readBeforeFirstVersion', () => {
    it('pins the shape', async () => {
      await readBeforeFirstVersion(recorder, '00000000-0000-0000-0000-0000000000ff')
      expect(recorded()).toMatchSnapshot()
    })
  })

  // The count and the scan share `unversionedWhere`, whose NOT EXISTS pair is
  // still written out. They are WHERE fragments, where the qualifier survives —
  // pinned so that stays a fact rather than a memory.
  describe('ResourceVersionService.countUnversioned', () => {
    it('pins the shape', async () => {
      await new ResourceVersionService(recorder).countUnversioned()
      expect(recorded()).toMatchSnapshot()
    })
  })

  // The scan that feeds the backfill. Its correlated EXISTS keeps its qualifier
  // because the FROM has a join in it — an incidental property of a query whose
  // shape nothing else was watching.
  describe('ResourceVersionService.createFirstVersions', () => {
    it('pins the scan shape', async () => {
      await new ResourceVersionService(recorder).createFirstVersions({
        storage: {} as never,
        queue: {
          enqueueMany: async () => [],
          transaction: mockTransaction(),
        } as never,
      })
      expect(recorded()).toMatchSnapshot()
    })
  })

  // The conversion reads the same correlated EXISTS in its projection, and for
  // the same reason keeps its qualifier: the FROM joins the pipeline row. Drop
  // that join and the fragment resolves to the inner scope, answering "the
  // schema describes the live content" for every resource — which is how a
  // stale schema would reach a version (ADR-044 §4).
  describe('ResourceVersionService.convertSetAsideVersions', () => {
    it('pins the shape', async () => {
      const [pkg] = await db
        .insert(packageTable)
        .values({ name: 'shape-pkg-convert', state: 'active' })
        .returning()
      const [r] = await db
        .insert(resource)
        .values({ packageId: pkg.id, name: 'shape-converted', urlType: 'upload' })
        .returning()
      await db.insert(resourceVersion).values({
        resourceId: r.id,
        version: 1,
        storageKey: 'shape/converted/v1',
        size: 1,
        hash: 'sha256:shape',
        origin: 'upload',
        state: 'superseded',
      })
      queries.length = 0

      await new ResourceVersionService(recorder).convertSetAsideVersions({
        storage: {} as never,
        queue: {
          enqueueMany: async () => [],
          transaction: mockTransaction(),
        } as never,
      })
      expect(recorded()).toMatchSnapshot()
    })
  })

  // Settling a key asks whether a run is already on its way, and the
  // `processing` half of that is the claim's own liveness expression — a
  // correlated subquery over the step rows. It sits in the predicate, where the
  // qualifier survives; in the projection it would resolve to the inner scope
  // and answer "alive" for every row, which is a second rebuild never queued.
  describe('ResourceVersionService.setColumnSettings', () => {
    it('pins the pending-run shape', async () => {
      const [pkg] = await db
        .insert(packageTable)
        .values({ name: 'shape-pkg-settings', state: 'active' })
        .returning()
      const [r] = await db
        .insert(resource)
        .values({ packageId: pkg.id, name: 'shape-settings', urlType: 'upload' })
        .returning()
      await db.insert(resourceVersion).values({
        resourceId: r.id,
        version: 1,
        storageKey: 'shape/settings/v1',
        size: 1,
        hash: 'sha256:shape',
        origin: 'upload',
        lakeKeyColumns: ['other'],
      })
      queries.length = 0

      await new ResourceVersionService(recorder).setColumnSettings(
        r.id,
        {},
        {
          queue: {
            enqueue: async () => 'queued',
            transaction: mockTransaction(),
          } as never,
          actor: TEST_ACTOR,
        }
      )
      expect(recorded()).toMatchSnapshot()
    })
  })

  // The pointers come from the one list of them (`pipelineObjectKeys`), each
  // cleared only while it still names the key that was read. A pointer added
  // to the list shows up here, in the read and in the SET alike.
  describe('ResourceVersionService.discardDerivedArtifacts', () => {
    it('pins the shape', async () => {
      const [pkg] = await db
        .insert(packageTable)
        .values({ name: 'shape-pkg-discard', state: 'active' })
        .returning()
      const [r] = await db
        .insert(resource)
        .values({ packageId: pkg.id, name: 'shape-discard', urlType: 'upload' })
        .returning()
      await db.insert(resourcePipeline).values({
        resourceId: r.id,
        previewKey: 'shape/discard.parquet',
        metadata: {
          textHeadKey: 'shape/discard.txt',
          documentTextKey: 'shape/discard.text.ndjson.zst',
        },
        profile: { columns: [], key: 'shape/discard.profile.ndjson.zst' },
      })
      queries.length = 0

      await new ResourceVersionService(recorder)['discardDerivedArtifacts'](r.id, {
        deleteMany: async (keys: string[]) => keys,
      } as never)
      expect(recorded()).toMatchSnapshot()
    })
  })

  describe('latestLiveVersionAgg', () => {
    it("reads the versions of the dataset's resources, not every resource's", async () => {
      const [pkg] = await db
        .insert(packageTable)
        .values({ name: 'shape-version-agg', state: 'active' })
        .returning()
      await new PackageService(recorder).getDetailByNameOrId(pkg.id, undefined)
      const read = recorded().find((q) => q.includes('from "resource"'))
      expect(read).toContain('left join lateral (select')
      expect(read).toContain('"resource_version"."resource_id" = "resource"."id"')
      expect(read).not.toContain('group by')
    })
  })

  // Asserted rather than snapshotted: what has to hold is the one correlation,
  // in the predicate, to the row being read. Lost, the subquery compares a job
  // to itself, finds no job behind any mark, and queues a run beside every one
  // already waiting.
  describe('sweepContentIndexMarks', () => {
    it('correlates the waiting-run check to the marked row', async () => {
      await sweepContentIndexMarks(recorder, {} as never, {} as never, { minAgeMs: 0 })
      const [scan] = recorded()
      expect(scan).toContain(`"job"."payload" ->> 'resourceId' = "resource"."id"::text`)
      expect(scan).toContain('"resource"."content_index_due_at" is not null')
    })
  })

  describe('queueStrandedPurges', () => {
    const queue = {
      transaction: mockTransaction(),
      reviveDead: async () => [],
      enqueueMany: async () => [],
    } as never

    it('correlates the version purge to the version being read', async () => {
      await new ResourceVersionService(recorder).queueStrandedPurges(queue)
      const scan = recorded().find((q) => q.includes('from "resource_version"'))
      expect(scan).toContain(
        `"job"."payload" @> jsonb_build_object('resourceId', "resource_version"."resource_id"::text, 'version', "resource_version"."version")`
      )
      expect(scan).toContain(`"job"."state" = $`)
    })

    it('correlates the resource purge to the resource being read', async () => {
      await queueStrandedResourcePurges(recorder, queue)
      const scan = recorded().find((q) => q.includes('from "resource"'))
      expect(scan).toContain(
        `"job"."payload" @> jsonb_build_object('resourceId', "resource"."id"::text)`
      )
    })

    it('correlates the organization purge to the organization being read', async () => {
      await new OrganizationService(recorder).queueStrandedPurges(queue)
      const scan = recorded().find((q) => q.includes('from "organization"'))
      expect(scan).toContain(
        `"job"."payload" @> jsonb_build_object('organizationId', "organization"."id"::text)`
      )
    })
  })

  describe('GET /api/v1/admin/search/stats', () => {
    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/admin/search/stats')).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/admin/jobs/stats', () => {
    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/admin/jobs/stats')).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/admin/health/stats', () => {
    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/admin/health/stats')).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/admin/users/stats', () => {
    it('pins the sysadmin shape', async () => {
      expect(await sqlFor(sysadminApp, '/api/v1/admin/users/stats')).toMatchSnapshot()
    })

    it('pins the filtered shape', async () => {
      expect(
        await sqlFor(
          sysadminApp,
          '/api/v1/admin/users/stats?q=a&password=false&ssoLinked=false&organization=org-a'
        )
      ).toMatchSnapshot()
    })
  })

  describe('GET /api/v1/admin/users/:userId/memberships', () => {
    it('pins the shape', async () => {
      expect(
        await sqlFor(sysadminApp, `/api/v1/admin/users/${defaultTestUser.id}/memberships`)
      ).toMatchSnapshot()
    })
  })
})
