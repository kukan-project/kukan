import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'crypto'
import { Readable } from 'stream'
import { rootCauseMessage } from '@kukan/shared'
import { executeFetch } from '../../../pipeline/steps/fetch'
import { FETCH_TURN_SPACING_S, MAX_FETCH_SIZE, MAX_REDIRECT_WAITS } from '../../../config'
import type { ResourceForPipeline } from '../../../pipeline/run/types'
import {
  createPipelineContextMock,
  type PipelineContextMock,
} from '../../test-helpers/pipeline-context'

// The real class, not a copy: `executeFetch` decides on `instanceof`, so a
// second declaration would let the mapping below pass while production's
// refusal fell through as an error.
const { HopRefusedError, NoResponseError } =
  await vi.importActual<typeof import('@/safe-fetch')>('@/safe-fetch')

// Mock safeFetch to use globalThis.fetch directly (SSRF logic tested separately)
const safeFetchImpl = vi.hoisted(() => ({
  run: (...args: unknown[]) => globalThis.fetch(...(args as Parameters<typeof fetch>)),
}))
vi.mock('@/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/safe-fetch')>()),
  safeFetch: (...args: unknown[]) => safeFetchImpl.run(...args),
}))

/** Keys a run mints carry a random token; assertions match on the shape. */
const RUN_KEY = /^resources\/pkg-1\/res-1\.[0-9a-f-]{36}$/

function makeResource(overrides: Partial<ResourceForPipeline>): ResourceForPipeline {
  return {
    id: 'res-1',
    packageId: 'pkg-1',
    name: null,
    description: null,
    url: null,
    urlType: null,
    format: 'CSV',
    hash: null,
    size: null,
    storageKey: null,
    ...overrides,
  }
}

/** Collect all data from a stream into a Buffer */
async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/** The shared mock, with a putObject that consumes the stream as a real write would */
function createMockCtx(): PipelineContextMock {
  const ctx = createPipelineContextMock()
  ctx.putObject.mockImplementation(async (_key: string, body: Buffer | Readable) => {
    if (body instanceof Readable) {
      await streamToBuffer(body)
    }
  })
  return ctx
}

/** What `safeFetch` does unless a case replaces it. */
const passThrough = (...args: unknown[]) => globalThis.fetch(...(args as Parameters<typeof fetch>))

describe('executeFetch', () => {
  // Restored between cases: a case that swaps the implementation would
  // otherwise leave it swapped for every case after it.
  beforeEach(() => {
    safeFetchImpl.run = passThrough
  })

  it('should throw NotFoundError when resource not found', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(null)

    await expect(executeFetch('nonexistent', ctx)).rejects.toThrow('Resource')
  })

  it('should throw ValidationError when resource has no file or URL', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(makeResource({}))

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('no file or URL')
  })

  it('says only that there is no file, whatever emptied the resource', async () => {
    // Reverting to nothing and purging the last version both leave an
    // upload-type resource with no object — the same shape as an upload that
    // never came. Which of the three it is takes the version history, which the
    // sweep that marks these reads and this does not; claiming the upload never
    // completed would be false of two of them.
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ urlType: 'upload', storageKey: null })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('Resource has no uploaded file')
  })

  it('should compute hash for upload resources when missing', async () => {
    const content = 'name,age\nAlice,30\n'
    const expectedHash = `sha256:${createHash('sha256').update(content).digest('hex')}`
    const ctx = createMockCtx()
    vi.mocked(ctx.storage.download).mockResolvedValue(Readable.from(Buffer.from(content)))
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ urlType: 'upload', storageKey: 'resources/pkg-1/res-1.upload' })
    )

    const result = await executeFetch('res-1', ctx)

    expect(result).toEqual({
      storageKey: 'resources/pkg-1/res-1.upload',
      format: 'CSV',
      packageId: 'pkg-1',
      hash: expectedHash,
      size: content.length,
      arrived: false,
      status: 'fetched',
    })
    expect(ctx.putObject).not.toHaveBeenCalled()
    // Same key in and out: `upload-complete` already moved the pointer here.
    expect(ctx.publishContent).toHaveBeenCalledWith('res-1', {
      key: 'resources/pkg-1/res-1.upload',
      previousKey: 'resources/pkg-1/res-1.upload',
      hash: expectedHash,
      size: content.length,
      previousHash: null,
    })
  })

  it('recomputes the hash of an upload rather than trusting the stored one', async () => {
    // Version create records this value against the bytes it copies (ADR-043),
    // so a stale or client-supplied one would decide what a version claims.
    const content = 'name,age\nAlice,30\n'
    const expectedHash = `sha256:${createHash('sha256').update(content).digest('hex')}`
    const ctx = createMockCtx()
    vi.mocked(ctx.storage.download).mockResolvedValue(Readable.from(Buffer.from(content)))
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({
        urlType: 'upload',
        hash: 'sha256:not-the-real-hash',
        storageKey: 'resources/pkg-1/res-1.upload',
      })
    )

    const result = await executeFetch('res-1', ctx)

    expect(result.status).toBe('fetched')
    expect(ctx.publishContent).toHaveBeenCalledWith(
      'res-1',
      expect.objectContaining({ hash: expectedHash, previousHash: 'sha256:not-the-real-hash' })
    )
  })

  it('refuses an upload over the limit before reading it', async () => {
    // `upload-complete` measured the object once; what storage holds now is
    // what decides, and a hash would be a full pass over it.
    const ctx = createMockCtx()
    vi.mocked(ctx.storage.head).mockResolvedValue({ size: MAX_FETCH_SIZE + 1 })
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ urlType: 'upload', storageKey: 'resources/pkg-1/res-1.upload' })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow(/exceeds/)
    expect(ctx.storage.download).not.toHaveBeenCalled()
    expect(ctx.publishContent).not.toHaveBeenCalled()
  })

  it('says there is no file when storage holds no object behind the key', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.storage.head).mockResolvedValue(null)
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ urlType: 'upload', storageKey: 'resources/pkg-1/res-1.upload' })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('Resource has no uploaded file')
  })

  it('reports superseded when another run moved the pointer first', async () => {
    // The pointer is the resource's identity: a run that lost it must not carry
    // on and attribute a version to bytes that are no longer the content.
    const ctx = createMockCtx()
    ctx.publishContent.mockResolvedValue(false)
    vi.mocked(ctx.storage.download).mockResolvedValue(Readable.from(Buffer.from('data')))
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ urlType: 'upload', storageKey: 'resources/pkg-1/res-1.upload' })
    )

    expect(await executeFetch('res-1', ctx)).toEqual({ status: 'superseded' })
  })

  it('should stream from external URL to Storage and compute hash', async () => {
    const body = 'name,age\nAlice,30\n'
    const expectedHash = `sha256:${createHash('sha256').update(body).digest('hex')}`

    const mockResponse = new Response(body, {
      status: 200,
      headers: { 'content-length': String(body.length) },
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )

    const result = await executeFetch('res-1', ctx)

    expect(result).toMatchObject({
      format: 'CSV',
      packageId: 'pkg-1',
      hash: expectedHash,
      size: body.length,
      status: 'fetched',
    })
    // The bytes go to a key of this run's own, not the shared one.
    const writtenKey = vi.mocked(ctx.putObject).mock.calls[0][0]
    expect(writtenKey).toMatch(RUN_KEY)
    expect((result as { storageKey: string }).storageKey).toBe(writtenKey)

    fetchSpy.mockRestore()
  })

  it.each([
    ['HTML', {}, true],
    ['HTML', { 'x-frame-options': 'SAMEORIGIN' }, false],
    ['CSV', {}, undefined],
  ])('records whether a page may be framed: %s %o', async (format, headers, framable) => {
    const url = 'https://example.com/a.html'
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Object.defineProperty(
          new Response('<p>', { headers: { 'content-type': 'text/html', ...headers } }),
          'url',
          { value: url }
        )
      )
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(makeResource({ url, format }))

    await executeFetch('res-1', ctx)

    expect(ctx.recordFramable.mock.calls).toEqual(
      framable === undefined ? [] : [['res-1', url, framable]]
    )
    fetchSpy.mockRestore()
  })

  it('leaves the previous object in place until the new bytes are complete', async () => {
    // The write targets a fresh key, so a resource that has content keeps
    // serving it whatever happens to this run (ADR-043).
    const body = 'data'
    const hash = `sha256:${createHash('sha256').update(body).digest('hex')}`

    const mockResponse = new Response(body, { status: 200 })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({
        url: 'https://example.com/data.csv',
        hash,
        storageKey: 'resources/pkg-1/res-1.previous',
      })
    )

    await executeFetch('res-1', ctx)

    expect(ctx.putObject).not.toHaveBeenCalledWith(
      'resources/pkg-1/res-1.previous',
      expect.anything()
    )
    expect(ctx.publishContent).toHaveBeenCalledWith('res-1', {
      key: expect.stringMatching(RUN_KEY),
      previousKey: 'resources/pkg-1/res-1.previous',
      hash,
      size: body.length,
      previousHash: hash,
    })

    fetchSpy.mockRestore()
  })

  it('should throw on HTTP error response', async () => {
    const mockResponse = new Response(null, { status: 404 })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/not-found.csv' })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('Failed to fetch')
    expect(ctx.publishContent).not.toHaveBeenCalled()

    fetchSpy.mockRestore()
  })

  it('names the URL in its error without the query or fragment', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 403 }))

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv?X-Amz-Signature=secret#frag' })
    )

    const err = await executeFetch('res-1', ctx).catch((e: unknown) => e)
    expect((err as Error).message).toBe('Failed to fetch https://example.com/data.csv: 403')

    fetchSpy.mockRestore()
  })

  it('keeps why no response came out of the reason the run records', async () => {
    safeFetchImpl.run = () =>
      Promise.reject(
        new NoResponseError(
          new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.3.17:443') })
        )
      )
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )

    const err = await executeFetch('res-1', ctx).catch((e: unknown) => e)

    expect(rootCauseMessage(err)).toBe(new NoResponseError(null).message)
  })

  it('should throw when Content-Length exceeds limit', async () => {
    const mockResponse = new Response('x', {
      status: 200,
      headers: { 'content-length': String(200 * 1024 * 1024) },
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse)

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/big.csv' })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('100MB limit')

    fetchSpy.mockRestore()
  })

  it('refuses a body that streams past the limit, and lets go of the response', async () => {
    // Never closed: the body would go on until the request's own timeout
    const cancel = vi.fn()
    const bigChunk = Buffer.alloc(60 * 1024 * 1024, 'x')
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bigChunk)
        controller.enqueue(bigChunk)
      },
      cancel,
    })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(stream, { status: 200 }))

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/big.csv' })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('100MB limit')
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled())

    fetchSpy.mockRestore()
  })

  it('fails rather than waits when the body is cut off mid-way', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('id,name\n'))
        controller.error(new Error('socket hang up'))
      },
    })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(stream, { status: 200 }))

    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/cut.csv' })
    )

    await expect(executeFetch('res-1', ctx)).rejects.toThrow('socket hang up')

    fetchSpy.mockRestore()
  })

  it('should return correct format and packageId', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.storage.download).mockResolvedValue(Readable.from(Buffer.from('test')))
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({
        packageId: 'pkg-99',
        urlType: 'upload',
        format: 'JSON',
        storageKey: 'resources/pkg-99/res-1.upload',
      })
    )

    const result = await executeFetch('res-1', ctx)

    expect(result.status).toBe('fetched')
    expect(result).toMatchObject({
      format: 'JSON',
      packageId: 'pkg-99',
      storageKey: 'resources/pkg-99/res-1.upload',
    })
  })

  it('comes back when the slot is free, for a run someone waits for', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.acquireFetchSlot).mockResolvedValue(3.5)
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )

    const result = await executeFetch('res-1', ctx, false, 'next-slot')

    // Back once, as a run holding a turn: beaten again, it joins the line
    expect(result).toEqual({ status: 'deferred', inSeconds: 3.5 })
    expect(ctx.acquireFetchSlot).toHaveBeenCalledWith('example.com')
    // Someone waits for this run: it is not put at the end of the line
    expect(ctx.reserveFetchTurn).not.toHaveBeenCalled()
    expect(ctx.putObject).not.toHaveBeenCalled()
  })

  it('queues a bulk run for a turn on a busy host rather than retrying it', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.reserveFetchTurn).mockResolvedValue(42)
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )

    const result = await executeFetch('res-1', ctx, false, 'turn')

    expect(result).toEqual({ status: 'deferred', inSeconds: 42 })
    expect(ctx.reserveFetchTurn).toHaveBeenCalledWith('example.com')
    expect(ctx.acquireFetchSlot).not.toHaveBeenCalled()
    expect(ctx.putObject).not.toHaveBeenCalled()
  })

  it('fetches at once when the turn it queued for is now', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.reserveFetchTurn).mockResolvedValue(0)
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )
    safeFetchImpl.run = () => Promise.resolve(new Response('data'))

    const result = await executeFetch('res-1', ctx, false, 'turn')

    expect(result.status).toBe('fetched')
    // The registered host's slot was taken by the reservation itself
    expect(ctx.acquireFetchSlot).not.toHaveBeenCalledWith('example.com')
  })

  it('takes the slot without queueing again when it comes back to its turn', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )
    safeFetchImpl.run = () => Promise.resolve(new Response('data'))

    const result = await executeFetch('res-1', ctx, false, 'held-turn')

    expect(result.status).toBe('fetched')
    expect(ctx.reserveFetchTurn).not.toHaveBeenCalled()
  })

  it('takes another turn, not a retry, when beaten to the slot at its turn', async () => {
    // Retrying every few seconds is the loop the turns replace: after a stall,
    // every run whose turn passed would be in it at once
    const ctx = createMockCtx()
    vi.mocked(ctx.acquireFetchSlot).mockResolvedValue(2)
    vi.mocked(ctx.reserveFetchTurn).mockResolvedValue(600)
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )

    const result = await executeFetch('res-1', ctx, false, 'held-turn')

    expect(result).toEqual({ status: 'deferred', inSeconds: 600 })
  })

  it('should ask for a slot for every host a redirect reaches', async () => {
    // The registered host's slot is taken above; the chain's own hosts are
    // taken as it goes, or the limit only ever sees the host an attacker is
    // happy for it to see.
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )
    let asked: string[] = []
    safeFetchImpl.run = async (_url, _init, hooks) => {
      await (hooks as { onHost?(h: string): Promise<boolean> })?.onHost?.('cdn.example.net')
      asked = vi.mocked(ctx.acquireFetchSlot).mock.calls.map((c) => c[0])
      return new Response('data')
    }

    await executeFetch('res-1', ctx)

    expect(asked).toEqual(['example.com', 'cdn.example.net'])
  })

  it.each([
    ['an error status', () => new Response('an error page', { status: 404 })],
    [
      'a declared size over the limit',
      () =>
        new Response('too much', {
          status: 200,
          headers: { 'content-length': String(MAX_FETCH_SIZE + 1) },
        }),
    ],
  ])('should release the body when refusing on %s', async (_label, make) => {
    // Neither refusal reads the body, and an unread body holds a connection on
    // the Agent every fetch in the worker shares. The size branch is the one an
    // attacker reaches deliberately: declare a length nobody accepts, and the
    // bytes keep arriving on a socket nothing else can have.
    const ctx = createMockCtx()
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ url: 'https://example.com/data.csv' })
    )
    const response = make()
    safeFetchImpl.run = () => Promise.resolve(response)

    await expect(executeFetch('res-1', ctx)).rejects.toThrow()

    expect(response.bodyUsed).toBe(true)
  })

  describe('when a redirect target is over its own limit', () => {
    /** example.com is free and redirects to `target`, which is busy. */
    function redirectToBusy(target = 'cdn.example.net') {
      const ctx = createMockCtx()
      vi.mocked(ctx.getResource).mockResolvedValue(
        makeResource({ url: 'https://example.com/data.csv' })
      )
      vi.mocked(ctx.acquireFetchSlot).mockImplementation(async (h) => (h === target ? 3 : 0))
      vi.mocked(ctx.reserveFetchTurn).mockImplementation(async (h) => (h === target ? 42 : 0))
      safeFetchImpl.run = async (_url, _init, hooks) => {
        const { onHost } = hooks as { onHost(h: string): Promise<boolean> }
        if (!(await onHost(target))) throw new HopRefusedError(target)
        return new Response('data')
      }
      return ctx
    }

    it.each(['turn', 'held-turn'] as const)('waits a turn there (%s)', async (wait) => {
      const ctx = redirectToBusy()

      const result = await executeFetch('res-1', ctx, false, wait)

      expect(result).toEqual({ status: 'deferred', inSeconds: 42, redirectWaits: 1 })
      expect(ctx.reserveFetchTurn).toHaveBeenCalledWith('cdn.example.net')
      expect(ctx.publishContent).not.toHaveBeenCalled()
    })

    it('does not come back before its registered host is free again', async () => {
      const ctx = redirectToBusy()
      vi.mocked(ctx.reserveFetchTurn).mockResolvedValue(1)

      const result = await executeFetch('res-1', ctx, false, 'held-turn')

      expect(result).toMatchObject({ inSeconds: FETCH_TURN_SPACING_S })
    })

    it('comes back without a turn when someone waits for the run', async () => {
      const ctx = redirectToBusy()

      const result = await executeFetch('res-1', ctx, false, 'next-slot')

      expect(result).toEqual({
        status: 'deferred',
        inSeconds: FETCH_TURN_SPACING_S,
        redirectWaits: 1,
      })
      expect(ctx.reserveFetchTurn).not.toHaveBeenCalled()
    })

    it('goes on when the turn there is now', async () => {
      const ctx = redirectToBusy()
      vi.mocked(ctx.reserveFetchTurn).mockResolvedValue(0)

      expect(await executeFetch('res-1', ctx, false, 'held-turn')).toMatchObject({
        status: 'fetched',
      })
    })

    it('fails once it has come back too often, whichever hosts refused it', async () => {
      // The registered host and the target can go on missing each other, and
      // the server can name another target each time
      let waits = 0
      for (let i = 1; i <= MAX_REDIRECT_WAITS; i++) {
        const result = await executeFetch(
          'res-1',
          redirectToBusy(`cdn${i}.example.net`),
          false,
          'held-turn',
          waits
        )
        expect(result).toMatchObject({ status: 'deferred', redirectWaits: i })
        waits = (result as { redirectWaits: number }).redirectWaits
      }

      const ctx = redirectToBusy()
      await expect(executeFetch('res-1', ctx, false, 'held-turn', waits)).rejects.toThrow(
        'cdn.example.net was busy'
      )
      // Nobody would come back to it
      expect(ctx.reserveFetchTurn).not.toHaveBeenCalled()
    })
  })

  it('should not check rate limit for uploads', async () => {
    const ctx = createMockCtx()
    vi.mocked(ctx.storage.download).mockResolvedValue(Readable.from(Buffer.from('test')))
    vi.mocked(ctx.getResource).mockResolvedValue(
      makeResource({ urlType: 'upload', storageKey: 'resources/pkg-1/res-1.upload' })
    )

    await executeFetch('res-1', ctx)

    expect(ctx.acquireFetchSlot).not.toHaveBeenCalled()
  })
})
