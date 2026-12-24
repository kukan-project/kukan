import { beforeEach, describe, expect, it, vi } from 'vitest'

const { apiFetch } = vi.hoisted(() => ({
  apiFetch: vi.fn(async (_req: Request) => new Response()),
}))
vi.mock('@/lib/hono-app', () => ({ getApp: async () => ({ fetch: apiFetch }) }))

import { GET } from '../route'

describe('the CKAN-compatible download URL', () => {
  beforeEach(() => apiFetch.mockClear())

  // Next answers a HEAD with the GET handler, so the API has to be told which it was
  it.each(['GET', 'HEAD'])('hands a %s on as it came', async (method) => {
    const request = new Request('http://localhost/dataset/d/resource/r1/download/data.csv', {
      method,
      headers: { 'x-from-client': 'yes' },
    })

    await GET(request, { params: Promise.resolve({ resourceId: 'r1' }) })

    const [handed] = apiFetch.mock.calls[0]
    expect(handed.method).toBe(method)
    expect(handed.url).toBe('http://localhost/api/v1/resources/r1/download')
    expect(handed.headers.get('x-from-client')).toBe('yes')
  })

  it('lets the API see the client hang up', async () => {
    const client = new AbortController()
    const request = new Request('http://localhost/dataset/d/resource/r1/download/data.csv', {
      signal: client.signal,
    })

    await GET(request, { params: Promise.resolve({ resourceId: 'r1' }) })
    client.abort()

    expect(apiFetch.mock.calls[0][0].signal.aborted).toBe(true)
  })
})
