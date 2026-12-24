import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { request, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import { createLogger, RequestTimeoutError, type Env } from '@kukan/shared'
import type { AppContext } from '../../context'
import { odataRouter } from '../../routes/odata'
import { OdataService, type OdataFeed, type PageReader } from '../../services/odata/odata-service'

// Through a real server: what matters is what the transfer looks like to the
// client and to a cache in front of it, which a Response in hand does not say.

const ID = '00000000-0000-4000-8000-000000000001'
const ROW = 'x'.repeat(1000)
/** A chunk of rows past the flush size, so its bytes go out before the next is read */
const CHUNK = Array.from({ length: 200 }, () => [ROW])

const feed = {
  ok: true,
  model: {
    columns: [{ name: 'name', type: 'string' }],
    properties: ['name'],
    syntheticKey: 'RowId',
    keyNames: ['RowId'],
    rowCount: 100_000,
  },
  previewKey: 'preview/p.parquet',
  etagSeed: 'seed',
  rowBytes: null,
  rowGroupRows: null,
} as unknown as Extract<OdataFeed, { ok: true }>

const logger = createLogger({ name: 'test', level: 'silent' })
let server: ServerType
let close: ReturnType<typeof vi.fn<() => Promise<void>>>

/** Serve pages read from `chunks` */
function pages(chunks: PageReader['chunks']) {
  close = vi.fn(async () => {})
  vi.spyOn(OdataService.prototype, 'openPage').mockResolvedValue({
    columns: ['name'],
    limit: 10_000,
    chunks,
    close,
  })
}

/** GET a page; `onResponse` sees the response as its headers arrive */
function get(onResponse: (res: IncomingMessage) => void) {
  const { port } = server.address() as AddressInfo
  request({ port, path: `/odata/v1/resources/${ID}/Rows` }, onResponse)
    .on('error', () => {})
    .end()
}

function read(): Promise<{ status?: number; bytes: number; complete: boolean }> {
  return new Promise((resolve) => {
    get((res) => {
      let bytes = 0
      res.on('data', (chunk: Buffer) => (bytes += chunk.length))
      res.on('error', () => {})
      res.on('close', () => resolve({ status: res.statusCode, bytes, complete: res.complete }))
    })
  })
}

beforeEach(() => {
  vi.spyOn(OdataService.prototype, 'resolve').mockResolvedValue(feed)
  vi.spyOn(logger, 'info')
  vi.spyOn(logger, 'error')
  // The Node server prints the transfer it broke off
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const app = new Hono<{ Variables: AppContext }>()
  app.use('*', async (c, next) => {
    c.set('env', {
      BETTER_AUTH_URL: 'http://localhost:3000',
      CLIENT_IP_HEADER: 'x-forwarded-for',
    } as Env)
    c.set('logger', logger)
    await next()
  })
  app.route('/odata/v1/resources', odataRouter)
  server = serve({ fetch: app.fetch, port: 0 })
})

afterEach(async () => {
  await new Promise((done) => server.close(done))
  vi.restoreAllMocks()
})

describe('a page that fails once it is under way', () => {
  it.each([
    ['times out', new RequestTimeoutError('too slow'), 'info'],
    ['cannot be read on', new Error('IO Error: the object went'), 'error'],
  ] as const)('that %s breaks the transfer off', async (_, failure, level) => {
    pages(async function* () {
      yield CHUNK
      yield CHUNK
      // Long enough for what was written to have reached the client
      await new Promise((r) => setTimeout(r, 50))
      throw failure
    })

    const page = await read()

    expect(page.status).toBe(200)
    expect(page.bytes).toBeGreaterThan(0)
    expect(page.complete).toBe(false)
    expect(close).toHaveBeenCalledOnce()
    expect(logger[level]).toHaveBeenCalledWith(
      { component: 'odata', error: failure.message },
      'odata page cut short'
    )
  })

  it('completes when nothing fails', async () => {
    pages(async function* () {
      yield CHUNK
    })

    expect(await read()).toMatchObject({ status: 200, complete: true })
    expect(close).toHaveBeenCalledOnce()
  })
})

it('frees the page of a client that disconnects, without calling it a failure', async () => {
  let chunks = 0
  pages(async function* () {
    // Bounded, so that a page nobody stops fails the test rather than hanging it
    for (; chunks < 5_000; chunks++) {
      yield CHUNK
      await new Promise((r) => setImmediate(r))
    }
  })

  get((res) => res.once('data', () => res.destroy()))

  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 5_000 })
  expect(chunks).toBeLessThan(5_000)
  await new Promise((r) => setTimeout(r, 50))
  expect(logger.error).not.toHaveBeenCalled()
  expect(logger.info).not.toHaveBeenCalled()
  expect(console.error).not.toHaveBeenCalled()
})
