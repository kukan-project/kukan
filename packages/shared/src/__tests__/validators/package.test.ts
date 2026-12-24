import { describe, it, expect } from 'vitest'
import {
  createPackageSchema,
  updatePackageSchema,
  createDraftPackageSchema,
  DRAFT_NAME_PLACEHOLDER_RE,
  isValidPackageName,
  MAX_RESOURCES_PER_PACKAGE,
  MAX_TAGS_PER_PACKAGE,
  TAG_NAME_MAX_CHARS,
} from '../../validators/package'
import {
  EXTRAS_MAX_CHARS,
  METADATA_LINE_MAX_CHARS,
  METADATA_TEXT_MAX_CHARS,
  METADATA_URL_MAX_CHARS,
  RESOURCE_DESCRIPTION_MAX_CHARS,
  RESOURCE_EXTRAS_MAX_CHARS,
} from '../../validators/metadata-limits'
import { VALIDATION_MESSAGES } from '../../validators/messages'

const TEST_ORG_ID = '550e8400-e29b-41d4-a716-446655440000'

describe('createPackageSchema', () => {
  describe('name', () => {
    it('refuses "..", which a URL resolves away, and takes other names of dots', () => {
      expect(createPackageSchema.safeParse({ name: '..', ownerOrg: TEST_ORG_ID }).success).toBe(
        false
      )
      expect(createPackageSchema.safeParse({ name: '...', ownerOrg: TEST_ORG_ID }).success).toBe(
        true
      )
      expect(createPackageSchema.safeParse({ name: 'a..b', ownerOrg: TEST_ORG_ID }).success).toBe(
        true
      )
      // The predicate the name suggestions are checked with says the same
      expect(isValidPackageName('..')).toBe(false)
      expect(isValidPackageName('...')).toBe(true)
    })

    it('should accept valid lowercase name with hyphens', () => {
      const result = createPackageSchema.safeParse({ name: 'my-dataset', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(true)
    })

    it('should accept name with underscores', () => {
      const result = createPackageSchema.safeParse({ name: 'my_dataset', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(true)
    })

    it('should accept name with numbers', () => {
      const result = createPackageSchema.safeParse({ name: 'dataset-2024', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(true)
    })

    it('should reject name shorter than 2 chars', () => {
      const result = createPackageSchema.safeParse({ name: 'a', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(false)
    })

    it('should reject name longer than 100 chars', () => {
      const result = createPackageSchema.safeParse({
        name: 'a'.repeat(101),
        ownerOrg: TEST_ORG_ID,
      })
      expect(result.success).toBe(false)
    })

    it('should reject name with uppercase letters', () => {
      const result = createPackageSchema.safeParse({ name: 'MyDataset', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(false)
    })

    it('should reject name with spaces', () => {
      const result = createPackageSchema.safeParse({ name: 'my dataset', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(false)
    })

    it('should reject name with special chars', () => {
      const result = createPackageSchema.safeParse({ name: 'my@dataset', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(false)
    })
  })

  describe('minimal input', () => {
    it('should accept name + ownerOrg input with defaults', () => {
      const result = createPackageSchema.safeParse({ name: 'test-pkg', ownerOrg: TEST_ORG_ID })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.private).toBe(false)
        expect(result.data.type).toBe('dataset')
        expect(result.data.extras).toEqual({})
        expect(result.data.tags).toEqual([])
        expect(result.data.resources).toEqual([])
      }
    })

    it('bounds how many resources one create may carry', () => {
      const result = createPackageSchema.safeParse({
        name: 'test-pkg',
        ownerOrg: TEST_ORG_ID,
        resources: Array.from({ length: MAX_RESOURCES_PER_PACKAGE + 1 }, () => ({ name: 'r' })),
      })
      expect(result.success).toBe(false)
    })

    it.each([
      ['title', 'x'.repeat(METADATA_LINE_MAX_CHARS + 1)],
      ['notes', 'x'.repeat(METADATA_TEXT_MAX_CHARS + 1)],
      ['author', 'x'.repeat(METADATA_LINE_MAX_CHARS + 1)],
      ['maintainer', 'x'.repeat(METADATA_LINE_MAX_CHARS + 1)],
      ['url', `https://example.com/${'x'.repeat(METADATA_URL_MAX_CHARS)}`],
      ['extras', { a: 'x'.repeat(EXTRAS_MAX_CHARS) }],
      ['tags', Array.from({ length: MAX_TAGS_PER_PACKAGE + 1 }, (_, i) => ({ name: `t${i}` }))],
      ['tags', [{ name: 'x'.repeat(TAG_NAME_MAX_CHARS + 1) }]],
      ['resources', [{ name: 'x'.repeat(METADATA_LINE_MAX_CHARS + 1) }]],
      ['resources', [{ description: 'x'.repeat(RESOURCE_DESCRIPTION_MAX_CHARS + 1) }]],
      ['resources', [{ extras: { a: 'x'.repeat(RESOURCE_EXTRAS_MAX_CHARS) } }]],
    ])('bounds the size of %s, on a create, an update and a draft', (key, value) => {
      const body = { name: 'test-pkg', ownerOrg: TEST_ORG_ID, [key]: value }
      expect(createPackageSchema.safeParse(body).success).toBe(false)
      expect(createDraftPackageSchema.safeParse(body).success).toBe(false)
      if (key !== 'resources') expect(updatePackageSchema.safeParse(body).success).toBe(false)
    })

    it('takes values at the limits', () => {
      const line = 'あ'.repeat(METADATA_LINE_MAX_CHARS)
      const result = createPackageSchema.safeParse({
        name: 'test-pkg',
        ownerOrg: TEST_ORG_ID,
        title: line,
        author: line,
        notes: 'あ'.repeat(METADATA_TEXT_MAX_CHARS),
        extras: { a: 'x'.repeat(EXTRAS_MAX_CHARS - '{"a":""}'.length) },
        tags: Array.from({ length: MAX_TAGS_PER_PACKAGE }, (_, i) => ({ name: `t${i}` })),
        resources: [{ description: 'あ'.repeat(RESOURCE_DESCRIPTION_MAX_CHARS) }],
      })
      expect(result.success).toBe(true)
    })

    it('lets a draft carry resources as well', () => {
      const result = createDraftPackageSchema.safeParse({
        resources: [{ name: 'to-upload', urlType: 'upload' }],
      })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.resources).toHaveLength(1)
    })

    it('validates each nested resource the way the resource endpoint does', () => {
      // One shape for both routes, so a bulk importer that sends resources
      // with the package gets the same answers it would one at a time.
      const result = createPackageSchema.safeParse({
        name: 'test-pkg',
        ownerOrg: TEST_ORG_ID,
        resources: [
          { url: 'https://example.com/data.csv', name: 'data', format: 'CSV' },
          { url: 'not a url', name: 'broken' },
        ],
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0].path).toEqual(['resources', 1, 'url'])
      }
    })

    it('should reject input without ownerOrg', () => {
      const result = createPackageSchema.safeParse({ name: 'test-pkg' })
      expect(result.success).toBe(false)
    })
  })

  describe('optional fields', () => {
    it('should accept all fields', () => {
      const result = createPackageSchema.safeParse({
        name: 'full-dataset',
        title: 'Full Dataset',
        notes: 'Description here',
        url: 'https://example.com',
        version: '1.0.0',
        licenseId: 'cc-by',
        author: 'Test Author',
        authorEmail: 'test@example.com',
        maintainer: 'Maintainer',
        maintainerEmail: 'maint@example.com',
        ownerOrg: '550e8400-e29b-41d4-a716-446655440000',
        private: true,
        type: 'dataset',
        extras: { key: 'value' },
        tags: [{ name: 'open-data' }],
      })
      expect(result.success).toBe(true)
    })

    it('should reject invalid email', () => {
      const result = createPackageSchema.safeParse({
        name: 'test',
        ownerOrg: TEST_ORG_ID,
        authorEmail: 'not-an-email',
      })
      expect(result.success).toBe(false)
    })

    it('should reject invalid url', () => {
      const result = createPackageSchema.safeParse({
        name: 'test',
        ownerOrg: TEST_ORG_ID,
        url: 'not-a-url',
      })
      expect(result.success).toBe(false)
    })

    it('should reject invalid ownerOrg UUID', () => {
      const result = createPackageSchema.safeParse({
        name: 'test',
        ownerOrg: 'not-a-uuid',
      })
      expect(result.success).toBe(false)
    })
  })

  describe('state field', () => {
    it('should strip state from input', () => {
      const result = createPackageSchema.safeParse({
        name: 'test-pkg',
        ownerOrg: TEST_ORG_ID,
        state: 'deleted',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect('state' in result.data).toBe(false)
      }
    })
  })
})

describe('updatePackageSchema', () => {
  it('spells a known license as the list does, and leaves any other as it came', () => {
    const licenseOf = (licenseId: string | null) =>
      updatePackageSchema.parse({ licenseId }).licenseId
    expect(licenseOf('pdl-1.0')).toBe('PDL-1.0')
    expect(licenseOf('cc-by-4.0')).toBe('CC-BY-4.0')
    expect(licenseOf('My-License')).toBe('My-License')
    expect(licenseOf('')).toBe('')
    expect(licenseOf(null)).toBeNull()
  })

  it('should allow omitted name and ownerOrg (draft update, ADR-039)', () => {
    expect(updatePackageSchema.safeParse({ title: 'WIP' }).success).toBe(true)
  })

  it('should validate name and ownerOrg when provided', () => {
    expect(updatePackageSchema.safeParse({ name: 'A' }).success).toBe(false)
    expect(updatePackageSchema.safeParse({ name: 'A', ownerOrg: 'not-uuid' }).success).toBe(false)
    expect(
      updatePackageSchema.safeParse({
        name: 'test-pkg',
        ownerOrg: 'a0000000-0000-4000-a000-000000000001',
      }).success
    ).toBe(true)
  })

  it('should accept explicit null ownerOrg (draft org clear, ADR-039)', () => {
    const result = updatePackageSchema.safeParse({ ownerOrg: null })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.ownerOrg).toBeNull()
    }
  })

  it('should accept null for nullable fields (PUT with API response)', () => {
    const result = updatePackageSchema.safeParse({
      name: 'test-pkg',
      ownerOrg: 'a0000000-0000-4000-a000-000000000001',
      title: null,
      notes: null,
      licenseId: null,
      author: null,
      authorEmail: null,
    })
    expect(result.success).toBe(true)
  })

  it('should not inject create defaults for omitted keys (draft partial update, ADR-039)', () => {
    const result = updatePackageSchema.safeParse({ title: 'WIP' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.private).toBeUndefined()
      expect(result.data.type).toBeUndefined()
      expect(result.data.extras).toBeUndefined()
      expect(result.data.tags).toBeUndefined()
      expect(result.data.groups).toBeUndefined()
    }
  })
})

describe('createDraftPackageSchema (ADR-039)', () => {
  it('should accept an empty body', () => {
    expect(createDraftPackageSchema.safeParse({}).success).toBe(true)
  })

  it('should validate provided fields', () => {
    expect(createDraftPackageSchema.safeParse({ name: 'MyDataset' }).success).toBe(false)
    expect(createDraftPackageSchema.safeParse({ ownerOrg: 'not-uuid' }).success).toBe(false)
    expect(
      createDraftPackageSchema.safeParse({
        name: 'my-draft',
        ownerOrg: '550e8400-e29b-41d4-a716-446655440000',
      }).success
    ).toBe(true)
  })
})

describe('DRAFT_NAME_PLACEHOLDER_RE', () => {
  it('should match generated placeholder names only', () => {
    expect(DRAFT_NAME_PLACEHOLDER_RE.test('untitled-ab12cd34')).toBe(true)
    expect(DRAFT_NAME_PLACEHOLDER_RE.test('untitled-')).toBe(false)
    expect(DRAFT_NAME_PLACEHOLDER_RE.test('untitled-xyz')).toBe(false)
    expect(DRAFT_NAME_PLACEHOLDER_RE.test('my-untitled-ab12cd34')).toBe(false)
    expect(DRAFT_NAME_PLACEHOLDER_RE.test('untitled-ab12cd34-x')).toBe(false)
  })
})

describe('tag names', () => {
  const base = { name: 'tagged', ownerOrg: TEST_ORG_ID }

  it.each(['', '.', '..'])('should refuse %j, which is no URL path segment', (name) => {
    const tags = [{ name }]
    for (const result of [
      createPackageSchema.safeParse({ ...base, tags }),
      updatePackageSchema.safeParse({ tags }),
      createDraftPackageSchema.safeParse({ tags }),
    ]) {
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].message).toBe(VALIDATION_MESSAGES.tagName)
      expect(result.error?.issues[0].path).toEqual(['tags', 0, 'name'])
    }
  })

  it.each(['a,b', '防災、減災', ','])('should refuse %j, which would come back as two', (name) => {
    const result = createPackageSchema.safeParse({ ...base, tags: [{ name }] })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0].message).toBe(VALIDATION_MESSAGES.tagComma)
  })

  it.each(['...', '.hidden', 'v1.0', 'a/b', '防災', ' . ', '新型コロナウイルス（COVID-19）'])(
    'should accept %j',
    (name) => {
      expect(createPackageSchema.safeParse({ ...base, tags: [{ name }] }).success).toBe(true)
    }
  )
})
