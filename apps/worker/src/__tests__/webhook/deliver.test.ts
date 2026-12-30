import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createLogger, type WebhookEvent } from '@kukan/shared'

const mockSafeFetch = vi.fn()
vi.mock('../../safe-fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args) as Promise<unknown>,
  discardBody: async (res: Response) => res.body?.cancel(),
}))

const { deliverWebhook, signWebhook } = await import('../../webhook/deliver')

const EVENT: WebhookEvent = {
  type: 'dataset.published',
  timestamp: '2027-01-15T01:23:45.000Z',
  data: {
    trigger: 'publish',
    via: 'session',
    dataset: {
      id: '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90',
      name: 'population',
      title: null,
      url: 'https://catalog.example.jp/dataset/3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90',
    },
    organization: null,
  },
}
const TEST: WebhookEvent = { type: 'webhook.test', timestamp: EVENT.timestamp, data: {} }

const ENDPOINT = {
  id: 'endpoint',
  url: 'https://hooks.example.com/path-credential',
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  events: ['dataset.published'],
  enabled: true,
}

const recordResult = vi.fn(async () => {})
const log = createLogger({ name: 'test', level: 'silent' })

function deliver(
  event: WebhookEvent,
  {
    endpoint = ENDPOINT as object | null,
    holds = true,
    httpsOnly = false,
  }: { endpoint?: object | null; holds?: boolean; httpsOnly?: boolean } = {}
) {
  return deliverWebhook(
    'job-1',
    { endpointId: ENDPOINT.id, event },
    {
      webhooks: {
        endpoint: async (id) => (id === ENDPOINT.id ? (endpoint as never) : null),
        stillHolds: async () => holds,
        recordResult,
      },
      httpsOnly,
      log,
    }
  )
}

const answer = (status: number) =>
  mockSafeFetch.mockResolvedValue(new Response(status === 204 ? null : 'body', { status }))

beforeEach(() => {
  mockSafeFetch.mockReset()
  recordResult.mockClear()
})

describe('signWebhook', () => {
  it('gives the signature the Standard Webhooks libraries expect', () => {
    expect(
      signWebhook(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}'
      )
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })
})

describe('deliverWebhook', () => {
  it('posts the event, signed over the bytes it sends', async () => {
    answer(204)
    await deliver(EVENT)

    const [url, init] = mockSafeFetch.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(url).toBe(ENDPOINT.url)
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' })
    expect(JSON.parse(init.body as string)).toEqual(EVENT)
    expect(headers['webhook-id']).toBe('job-1')
    expect(headers['webhook-signature']).toBe(
      signWebhook(
        ENDPOINT.secret,
        'job-1',
        Number(headers['webhook-timestamp']),
        init.body as string
      )
    )
    expect(recordResult).toHaveBeenCalledExactlyOnceWith('endpoint', '204')
  })

  it.each([302, 410, 500])('fails on %i, for the queue to retry', async (status) => {
    answer(status)
    await expect(deliver(EVENT)).rejects.toThrow(`answered ${status} (hooks.example.com)`)
    expect(recordResult).toHaveBeenCalledWith('endpoint', `${status}`)
  })

  it('keeps why there was no response, and the URL, out of the error', async () => {
    mockSafeFetch.mockRejectedValue(new Error('ECONNREFUSED 10.0.0.5:443'))
    await expect(deliver(EVENT)).rejects.toThrow(
      /^No response from the webhook endpoint \(hooks\.example\.com\)$/
    )
    expect(recordResult).toHaveBeenCalledWith('endpoint', 'no-response')
  })

  it.each([
    ['there is no endpoint', { endpoint: null }],
    ['it is off', { endpoint: { ...ENDPOINT, enabled: false } }],
    ['the event is not chosen', { endpoint: { ...ENDPOINT, events: ['dataset.unpublished'] } }],
    ['the event no longer holds', { holds: false }],
  ])('sends nothing where %s', async (_, options) => {
    await deliver(EVENT, options)
    expect(mockSafeFetch).not.toHaveBeenCalled()
    expect(recordResult).not.toHaveBeenCalled()
  })

  it('sends to https alone where private networks are refused', async () => {
    const endpoint = { ...ENDPOINT, url: 'http://hooks.example.com/' }
    await expect(deliver(EVENT, { endpoint, httpsOnly: true })).rejects.toThrow(/https/)
    expect(mockSafeFetch).not.toHaveBeenCalled()
    expect(recordResult).toHaveBeenCalledWith('endpoint', 'https-required')

    answer(200)
    await deliver(EVENT, { endpoint })
    expect(mockSafeFetch).toHaveBeenCalledOnce()
  })

  it('sends a test once, even while the endpoint is off', async () => {
    answer(500)
    await deliver(TEST, { endpoint: { ...ENDPOINT, enabled: false, events: [] }, holds: false })
    expect(mockSafeFetch).toHaveBeenCalledOnce()
    expect(recordResult).toHaveBeenCalledWith('endpoint', '500')
  })
})
