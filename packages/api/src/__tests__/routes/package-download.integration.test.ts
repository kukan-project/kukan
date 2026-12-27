import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import yauzl from 'yauzl'
import { packageTable, resourcePipeline, resource as resourceTable } from '@kukan/db'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { createTestApp, mockStorage } from '../test-helpers/test-app'
import {
  cleanDatabase,
  closeTestDb,
  ensureOutsiderUser,
  ensureTestUser,
  getTestDb,
  OUTSIDER_USER_ID,
} from '../test-helpers/test-db'
import { createLogger, PACKAGE_DOWNLOAD_MAX_BYTES } from '@kukan/shared'
import { PACKAGE_DOWNLOAD_CALLER_MAX } from '../../config'

const db = getTestDb()
const objects = new Map<string, Buffer>()
const storage: StorageAdapter = {
  ...mockStorage,
  head: async (key) => {
    const body = objects.get(key)
    return body ? { size: body.length } : null
  },
  download: async (key) => Readable.from([objects.get(key)!]),
}
const app = createTestApp(db, { storage })
const anonymous = createTestApp(db, { storage, user: null })
const outsider = createTestApp(db, {
  storage,
  user: { id: OUTSIDER_USER_ID, email: 'o@example.com', name: 'outsider', sysadmin: false },
})

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await ensureOutsiderUser()
  objects.clear()
})

afterAll(async () => {
  await closeTestDb()
})

const send = (method: string, body: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

async function createPackage(fields: Record<string, unknown> = {}) {
  const org = await (
    await app.request('/api/v1/organizations', send('POST', { name: 'org-dl', title: '統計課' }))
  ).json()
  const res = await app.request(
    '/api/v1/packages',
    send('POST', { name: 'monthly', title: '月次報告', ownerOrg: org.id, ...fields })
  )
  expect(res.status).toBe(201)
  return res.json()
}

/** A resource whose uploaded file is `content`; without it, one that never got its upload. */
async function addUpload(
  packageId: string,
  filename: string,
  content: string | null,
  fields: Record<string, unknown> = {}
): Promise<string> {
  const { id } = await (
    await app.request(
      `/api/v1/packages/${packageId}/resources`,
      send('POST', { name: filename, format: 'CSV', ...fields })
    )
  ).json()
  const storageKey = content === null ? null : `resources/${id}`
  if (storageKey) objects.set(storageKey, Buffer.from(content!))
  await db
    .update(resourceTable)
    .set({ url: filename, urlType: 'upload', mimetype: 'text/csv', storageKey })
    .where(eq(resourceTable.id, id))
  return id
}

function watchedLogger() {
  const logger = createLogger({ name: 'test', level: 'silent' })
  vi.spyOn(logger, 'info')
  vi.spyOn(logger, 'error')
  return logger
}

/** Every entry by path, read as an extractor does: from the central directory, checking CRCs' sizes. */
async function unzip(res: Response): Promise<Map<string, string>> {
  const body = Buffer.from(await res.arrayBuffer())
  const zip = await yauzl.fromBufferPromise(body)
  const out = new Map<string, string>()
  for await (const entry of zip.eachEntry()) {
    const chunks: Buffer[] = []
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer)
    // What tells Windows the name is UTF-8 rather than Shift_JIS
    expect(entry.generalPurposeBitFlag & 0x0800).toBe(0x0800)
    out.set(entry.fileName, Buffer.concat(chunks).toString())
  }
  return out
}

describe('GET /api/v1/packages/:nameOrId/download', () => {
  it('packs every uploaded file with a datapackage.json that describes them', async () => {
    const pkg = await createPackage({
      notes: '説明',
      licenseId: 'CC-BY-4.0',
      tags: [{ name: '人口' }],
      extras: { 更新頻度: '月1回' },
    })
    const first = await addUpload(pkg.id, '4月.csv', 'a,b\n1,2\n', { section: '令和8年/春' })
    await addUpload(pkg.id, '4月.csv', 'root')
    await addUpload(pkg.id, 'never.csv', null)
    const linked = await (
      await app.request(
        `/api/v1/packages/${pkg.id}/resources`,
        send('POST', { name: '外部', url: 'https://example.com/x.csv' })
      )
    ).json()

    const res = await anonymous.request('/api/v1/packages/monthly/download')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toContain(encodeURIComponent('月次報告.zip'))

    const files = await unzip(res)
    expect([...files.keys()]).toEqual(['datapackage.json', '令和8年/春/4月.csv', '4月.csv'])
    expect(files.get('令和8年/春/4月.csv')).toBe('a,b\n1,2\n')

    const descriptor = JSON.parse(files.get('datapackage.json')!)
    expect(descriptor).toMatchObject({
      $schema: 'https://datapackage.org/profiles/2.0/datapackage.json',
      name: 'monthly',
      title: '月次報告',
      description: '説明',
      homepage: 'http://localhost:3000/dataset/monthly',
      keywords: ['人口'],
      licenses: [{ name: 'CC-BY-4.0' }],
      'kukan:organization': { name: 'org-dl', title: '統計課' },
      'kukan:extras': { 更新頻度: '月1回' },
    })
    // The upload that never completed is in neither; the link is named by its URL
    expect(descriptor.resources).toHaveLength(3)
    expect(descriptor.resources[0]).toMatchObject({
      name: first,
      title: '4月.csv',
      path: '令和8年/春/4月.csv',
      format: 'csv',
      mediatype: 'text/csv',
      bytes: 8,
      'kukan:section': '令和8年/春',
    })
    expect(descriptor.resources[2]).toMatchObject({
      name: linked.id,
      path: 'https://example.com/x.csv',
    })
    expect(descriptor.resources[2]).not.toHaveProperty('bytes')
    // Nothing that names an object in the bucket
    expect(files.get('datapackage.json')).not.toContain('resources/')
  })

  it("describes a CSV's columns from the reading of the file it holds now", async () => {
    const pkg = await createPackage()
    const id = await addUpload(pkg.id, 'a.csv', 'code,n\n1,2\n')
    await db
      .update(resourceTable)
      .set({ hash: 'live', columnSettings: { primaryKey: ['code'] } })
      .where(eq(resourceTable.id, id))
    const read = (sourceHash: string) => ({
      previewKey: 'previews/a.parquet',
      metadata: {
        sourceHash,
        encoding: 'Shift_JIS',
        schema: {
          rowCount: 1,
          columns: ['code', 'n'].map((name) => ({
            name,
            type: 'integer',
            nullable: false,
            nullCount: 0,
          })),
        },
      },
    })
    await db
      .insert(resourcePipeline)
      .values({ resourceId: id, ...read('live') })
      .onConflictDoUpdate({ target: resourcePipeline.resourceId, set: read('live') })
    const described = async () => {
      const files = await unzip(await anonymous.request('/api/v1/packages/monthly/download'))
      return JSON.parse(files.get('datapackage.json')!).resources[0]
    }
    expect(await described()).toMatchObject({
      type: 'table',
      encoding: 'windows-31j',
      schema: {
        fields: [
          { name: 'code', type: 'integer' },
          { name: 'n', type: 'integer' },
        ],
        primaryKey: ['code'],
      },
    })

    await db
      .update(resourcePipeline)
      .set(read('replaced'))
      .where(eq(resourcePipeline.resourceId, id))
    expect(await described()).not.toHaveProperty('schema')
  })

  it('narrows to sections, those nested under them, and named resources', async () => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'a', { section: '春/4月' })
    await addUpload(pkg.id, 'b.csv', 'b', { section: '春分' })
    const c = await addUpload(pkg.id, 'c.csv', 'c')
    const paths = async (query: string) => {
      const files = await unzip(await app.request(`/api/v1/packages/monthly/download?${query}`))
      expect(JSON.parse(files.get('datapackage.json')!).resources).toHaveLength(files.size - 1)
      return [...files.keys()].slice(1)
    }

    const spring = `section=${encodeURIComponent('春')}`
    expect(await paths(spring)).toEqual(['春/4月/a.csv'])
    expect(await paths(`resource_id=${c}`)).toEqual(['c.csv'])
    expect(await paths(`${spring}&resource_id=${c}`)).toEqual(['春/4月/a.csv', 'c.csv'])
  })

  it('packs the datapackage.json alone for a resource on another site', async () => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'a')
    const linked = await (
      await app.request(
        `/api/v1/packages/${pkg.id}/resources`,
        send('POST', { name: '外部', url: 'https://example.com/x.csv' })
      )
    ).json()
    const res = await anonymous.request(
      `/api/v1/packages/monthly/download?resource_id=${linked.id}`
    )
    expect(res.status).toBe(200)
    const files = await unzip(res)
    expect([...files.keys()]).toEqual(['datapackage.json'])
    expect(JSON.parse(files.get('datapackage.json')!).resources).toMatchObject([
      { name: linked.id, path: 'https://example.com/x.csv' },
    ])
  })

  it('answers 404 where there is nothing to list', async () => {
    const pkg = await createPackage()
    const get = async (query = '') =>
      (await app.request(`/api/v1/packages/monthly/download${query}`)).status
    expect(await get()).toBe(404)
    await addUpload(pkg.id, 'a.csv', 'a')
    expect(await get()).toBe(200)
    expect(await get('?section=none')).toBe(404)
    expect(await get(`?resource_id=${pkg.id}`)).toBe(404)
    expect(await get('?resource_id=x')).toBe(400)
  })

  it('hides private and draft datasets from those who may not see them', async () => {
    const pkg = await createPackage({ private: true })
    await addUpload(pkg.id, 'a.csv', 'a')
    const statuses = async () =>
      Promise.all(
        [anonymous, outsider, app].map(async (as) => {
          const res = await as.request('/api/v1/packages/monthly/download')
          await res.body?.cancel()
          return res.status
        })
      )
    expect(await statuses()).toEqual([404, 404, 200])
    await db
      .update(packageTable)
      .set({ private: false, state: 'draft' })
      .where(eq(packageTable.id, pkg.id))
    expect(await statuses()).toEqual([404, 404, 200])
  })

  it('refuses a total over the limit before reading a file', async () => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'a')
    const download = vi.fn(storage.download)
    const big = createTestApp(db, {
      storage: {
        ...storage,
        download,
        head: async () => ({ size: PACKAGE_DOWNLOAD_MAX_BYTES + 1 }),
      },
    })
    expect((await big.request('/api/v1/packages/monthly/download')).status).toBe(400)
    expect(download).not.toHaveBeenCalled()
  })

  it('answers HEAD without reading a file', async () => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'a')
    const download = vi.fn(storage.download)
    const watched = createTestApp(db, { storage: { ...storage, download } })
    const res = await watched.request('/api/v1/packages/monthly/download', { method: 'HEAD' })
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(download).not.toHaveBeenCalled()
  })

  it('compresses text and stores the rest as it is', async () => {
    const pkg = await createPackage()
    const text = 'a,b\n'.repeat(1000)
    await addUpload(pkg.id, 'a.csv', text)
    await addUpload(pkg.id, 'b.pdf', text, { format: 'PDF' })
    const res = await anonymous.request('/api/v1/packages/monthly/download')
    const body = Buffer.from(await res.clone().arrayBuffer())

    const stored: Record<string, number> = {}
    for await (const entry of (await yauzl.fromBufferPromise(body)).eachEntry()) {
      stored[entry.fileName] = entry.compressedSize
    }
    expect(stored['a.csv']).toBeLessThan(text.length / 10)
    expect(stored['b.pdf']).toBe(text.length)
    const files = await unzip(res)
    expect(files.get('a.csv')).toBe(text)
    expect(files.get('b.pdf')).toBe(text)
  })

  it.each([
    ['fails to open', async () => Promise.reject(new Error('gone'))],
    [
      'fails midway',
      async () =>
        Readable.from(
          (async function* () {
            yield Buffer.from('a')
            throw new Error('cut')
          })()
        ),
    ],
    ['is not the size it was', async () => Readable.from([Buffer.from('longer')])],
  ])('breaks the transfer when a file %s', async (_, download) => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'abc')
    const logger = watchedLogger()
    const failing = createTestApp(db, { storage: { ...storage, download }, logger })
    const res = await failing.request('/api/v1/packages/monthly/download')
    expect(res.status).toBe(200)
    await expect(res.arrayBuffer()).rejects.toThrow()
    expect(logger.error).toHaveBeenCalledWith(
      { err: expect.any(Error), packageId: pkg.id },
      'ZIP download failed'
    )
  })

  it('does not log a download the client gave up as a failure', async () => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'a')
    const logger = watchedLogger()
    const stalled = createTestApp(db, {
      storage: { ...storage, download: async () => new Readable({ read() {} }) },
      logger,
    })
    const client = new AbortController()
    const res = await stalled.request('/api/v1/packages/monthly/download', {
      signal: client.signal,
    })
    // As Next does when the connection closes: the signal, then the body
    client.abort()
    await res.body!.cancel(new Error('ResponseAborted'))
    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith({ packageId: pkg.id }, 'ZIP download cut short')
    )
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('counts a caller until each ZIP is taken or given up, closing the file it was reading', async () => {
    const pkg = await createPackage()
    await addUpload(pkg.id, 'a.csv', 'a')
    const sources: Readable[] = []
    const stalled = createTestApp(db, {
      storage: {
        ...storage,
        download: async () => {
          const source = new Readable({ read() {} })
          sources.push(source)
          return source
        },
      },
    })
    const get = () => stalled.request('/api/v1/packages/monthly/download')
    const held = []
    for (let i = 0; i < PACKAGE_DOWNLOAD_CALLER_MAX; i++) held.push(await get())
    expect(held.map((r) => r.status)).toEqual(held.map(() => 200))
    expect((await get()).status).toBe(429)

    await vi.waitFor(() => expect(sources).toHaveLength(held.length))
    await Promise.all(held.map((r) => r.body!.cancel()))
    await vi.waitFor(() => expect(sources.every((s) => s.destroyed)).toBe(true))
    const again = await get()
    expect(again.status).toBe(200)
    await again.body!.cancel()
  })
})
