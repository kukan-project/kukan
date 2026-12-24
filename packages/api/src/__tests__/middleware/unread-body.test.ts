import { Readable } from 'node:stream'
import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { cacheControl } from '../../middleware/cache-control'
import { releaseUnreadBody } from '../../middleware/unread-body'
import { noSniff } from '../../middleware/no-sniff'

/** The order the real app mounts them in: the ones that set headers come after. */
function createApp(body: ReadableStream | null) {
  const app = new Hono()
  app.use('*', releaseUnreadBody)
  app.use('*', cacheControl)
  app.use('*', noSniff)
  app.get('/file', () => new Response(body, { status: 206, headers: { 'Content-Length': '9' } }))
  return app
}

/** A read that would go on for ever, as one held up by back-pressure does. */
const endless = () =>
  new Readable({
    read() {
      this.push(Buffer.alloc(64 * 1024))
    },
  })

describe('releaseUnreadBody', () => {
  it('closes what feeds the body of a HEAD, and keeps the status and headers', async () => {
    const source = endless()
    const app = createApp(Readable.toWeb(source) as ReadableStream)

    const res = await app.request('/file', { method: 'HEAD' })

    expect(source.destroyed).toBe(true)
    expect(res.status).toBe(206)
    expect(res.body).toBeNull()
    expect(res.headers.get('Content-Length')).toBe('9')
    expect(res.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  it('closes what feeds the body when the client has hung up meanwhile', async () => {
    const source = endless()
    const app = createApp(Readable.toWeb(source) as ReadableStream)
    const client = new AbortController()
    app.get('/slow', () => {
      client.abort()
      return new Response(Readable.toWeb(source) as ReadableStream)
    })

    await app.request('/slow', { signal: client.signal })

    expect(source.destroyed).toBe(true)
  })

  it('leaves the body of a GET alone', async () => {
    const source = Readable.from([Buffer.from('some data')])
    const app = createApp(Readable.toWeb(source) as ReadableStream)

    const res = await app.request('/file')

    expect(await res.text()).toBe('some data')
  })

  it('answers a HEAD whose body had already failed, leaving no rejection behind', async () => {
    // An unhandled rejection fails the run
    const failed = new ReadableStream({ start: (c) => c.error(new Error('storage hung up')) })

    const res = await createApp(failed).request('/file', { method: 'HEAD' })
    await new Promise((resolve) => setImmediate(resolve))

    expect(res.status).toBe(206)
  })

  it('answers a HEAD that has no body', async () => {
    expect((await createApp(null).request('/file', { method: 'HEAD' })).status).toBe(206)
  })
})
