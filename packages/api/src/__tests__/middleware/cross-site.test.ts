import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { SESSION_COOKIE_NAME } from '@kukan/shared'
import { refuseCrossSite } from '../../middleware/cross-site'
import { errorHandler } from '../../middleware/error-handler'

const app = new Hono()
app.onError(errorHandler)
app.use('*', refuseCrossSite(['http://catalog.example', 'https://trusted.example']))
app.all('/', (c) => c.text('ok'))

const session = { Cookie: `__Secure-${SESSION_COOKIE_NAME}=abc` }

async function status(method: string, headers: Record<string, string>) {
  return (await app.request('/', { method, headers })).status
}

describe('refuseCrossSite', () => {
  it.each([
    ['POST', 'same-site'],
    ['POST', 'cross-site'],
    ['DELETE', 'same-site'],
  ])('refuses a %s with the session cookie from a %s page', async (method, site) => {
    expect(await status(method, { ...session, 'Sec-Fetch-Site': site })).toBe(403)
  })

  it.each([
    ['from the same origin', { ...session, 'Sec-Fetch-Site': 'same-origin' }],
    ['typed into the address bar', { ...session, 'Sec-Fetch-Site': 'none' }],
    ['without the session cookie', { 'Sec-Fetch-Site': 'cross-site' }],
    ['from a client that does not say', session],
    [
      'from an origin TRUSTED_ORIGINS lets in',
      { ...session, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://trusted.example' },
    ],
  ])('lets a POST through %s', async (_, headers) => {
    expect(await status('POST', headers)).toBe(200)
  })

  // Over plain HTTP a browser sends no Sec-Fetch-Site
  describe('without Sec-Fetch-Site', () => {
    const from = (Origin: string) => ({ ...session, Origin })

    it.each([
      ['another host', from('http://wiki.example')],
      ['a sibling subdomain', from('http://wiki.catalog.example')],
      ['another port of the host', from('http://catalog.example:8080')],
      ['an opaque origin', from('null')],
    ])('refuses a POST from %s', async (_, headers) => {
      expect(await status('POST', headers)).toBe(403)
    })

    it.each([
      ['the site itself', from('http://catalog.example')],
      ['a trusted origin', from('https://trusted.example')],
      ['another host with an API token alone', { Origin: 'http://wiki.example' }],
    ])('lets a POST through from %s', async (_, headers) => {
      expect(await status('POST', headers)).toBe(200)
    })

    it('lets a GET through from another host', async () => {
      expect(await status('GET', from('http://wiki.example'))).toBe(200)
    })
  })

  it('lets a cross-site GET through', async () => {
    expect(await status('GET', { ...session, 'Sec-Fetch-Site': 'cross-site' })).toBe(200)
  })
})
